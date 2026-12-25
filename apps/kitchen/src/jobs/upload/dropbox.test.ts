import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, open, readdir, readlink, rm, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

process.env.DROPBOX_CLIENT_ID = 'id';
process.env.DROPBOX_CLIENT_SECRET = 'secret';
process.env.DROPBOX_FOLDER_NAME = 'Craig';
process.env.TOKEN_ENCRYPTION_KEYS = `1:${Buffer.alloc(32, 1).toString('base64')}`;

const { db, encryptTokens } = await import('@craig/db');
const { dropboxUpload } = await import('./dropbox.js');

const MiB = 1024 * 1024;
const LIMIT = 150 * MiB;
const CHUNK = 8 * MiB;

interface UploadRequest {
  route: string;
  arg: any;
  size: number;
}

let dir: string;
let requests: UploadRequest[];
let hash: ReturnType<typeof createHash>;
let onRequest: (index: number) => Response | void | Promise<Response | void>;

test.before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'craig-dropbox-'));
});
test.after(() => rm(dir, { recursive: true, force: true }));

test.beforeEach((context) => {
  const t = context as test.TestContext;
  requests = [];
  hash = createHash('sha256');
  onRequest = () => {};
  let received = 0;

  const row = encryptTokens('DropboxUser', '1', { token: 'token', refreshToken: 'refresh' });
  const query = { select: () => query, where: () => query, executeTakeFirst: async () => row };
  t.mock.method(db, 'selectFrom', () => query as any);

  // Stands in for Dropbox and enforces its rules: 150 MiB per request, offsets in order
  t.mock.method(globalThis, 'fetch', async (url: string, init: any) => {
    // The SDK refreshes the token before its first request
    if (url.includes('/oauth2/token')) return Response.json({ access_token: 'token', expires_in: 14400 });

    const route = url.split('/2/files/')[1];
    init.signal?.throwIfAborted();
    const arg = JSON.parse(init.headers['Dropbox-API-Arg']);
    const override = await onRequest(requests.length);
    let size = 0;
    for await (const data of Buffer.isBuffer(init.body) ? [init.body] : init.body) {
      hash.update(data);
      size += data.length;
    }
    requests.push({ route, arg, size });
    if (override) return override;

    assert.ok(size <= LIMIT);
    if (arg.cursor) assert.deepEqual(arg.cursor, { session_id: 'session', offset: received });
    received += size;
    return Response.json(route === 'upload_session/start' ? { session_id: 'session' } : { id: 'id:1', name: 'file.zip' });
  });
});

// Mostly sparse, with data around the places where chunks meet
async function createFile(size: number) {
  const filePath = path.join(dir, `${size}.zip`);
  const file = await open(filePath, 'w');
  for (let offset = 0; offset < size; offset += CHUNK) await file.write(`chunk at ${offset}`, Math.max(0, offset - 5));
  await file.truncate(size);
  await file.write('end', size - 3);
  await file.close();
  return filePath;
}

async function sha256(filePath: string) {
  const fileHash = createHash('sha256');
  const file = await open(filePath);
  for await (const data of file.createReadStream()) fileHash.update(data);
  return fileHash.digest('hex');
}

function createJob(outputFile: string): any {
  return {
    recordingId: 'rec',
    postTaskOptions: { userId: '1' },
    outputFile,
    outputData: {},
    abortController: new AbortController(),
    getExtension: () => 'zip'
  };
}

async function isOpen(filePath: string) {
  await new Promise((resolve) => setTimeout(resolve, 50));
  const fds = await readdir('/proc/self/fd').catch(() => []);
  const targets = await Promise.all(fds.map((fd) => readlink(`/proc/self/fd/${fd}`).catch(() => '')));
  return targets.includes(filePath);
}

test('sends files under the limit in one request', async () => {
  const filePath = await createFile(LIMIT - 1);
  const job = createJob(filePath);
  await dropboxUpload(job, {} as any, 'name');

  assert.deepEqual(
    requests.map((r) => [r.route, r.size]),
    [['upload', LIMIT - 1]]
  );
  assert.equal(requests[0].arg.path, '/name.zip');
  assert.equal(requests[0].arg.autorename, true);
  assert.equal(hash.digest('hex'), await sha256(filePath));
  assert.equal(job.outputData.uploadFileId, 'id:1');
});

for (const [name, size, last] of [
  ['exactly at the limit', LIMIT, 6 * MiB],
  ['a whole number of chunks', 20 * CHUNK, CHUNK],
  ['one byte more than a whole number of chunks', 20 * CHUNK + 1, 1]
] as const)
  test(`sends a file ${name} in chunks`, async () => {
    const filePath = await createFile(size);
    const job = createJob(filePath);
    await dropboxUpload(job, {} as any, 'name');

    const count = Math.ceil(size / CHUNK);
    assert.deepEqual(
      requests.map((r) => [r.route, r.size]),
      Array.from({ length: count }, (_, i) => [
        `upload_session/${i === 0 ? 'start' : i === count - 1 ? 'finish' : 'append_v2'}`,
        i === count - 1 ? last : CHUNK
      ])
    );
    assert.deepEqual(requests.at(-1)!.arg.commit, { path: '/name.zip', autorename: true });
    assert.equal(hash.digest('hex'), await sha256(filePath));
    assert.equal(job.outputData.uploadFileId, 'id:1');
    assert.equal(await isOpen(filePath), false);
  });

test('stops and closes the file when a request fails', async () => {
  const filePath = await createFile(LIMIT);
  onRequest = (index) => {
    if (index === 2) return Response.json({ error_summary: 'too_many_requests/' }, { status: 429, headers: { 'Retry-After': '1' } });
  };
  await assert.rejects(dropboxUpload(createJob(filePath), {} as any, 'name'), { name: 'DropboxResponseError', status: 429 });
  assert.equal(requests.length, 3);
  assert.equal(await isOpen(filePath), false);
});

test('stops without committing when the job is cancelled', async () => {
  const filePath = await createFile(LIMIT);
  const job = createJob(filePath);
  onRequest = (index) => {
    if (index === 2) job.abortController.abort('CANCELLED');
  };
  await assert.rejects(dropboxUpload(job, {} as any, 'name'), (e) => e === 'CANCELLED');
  assert.equal(requests.length, 3);
  assert.equal(await isOpen(filePath), false);
});

test('fails instead of committing when the file turns out shorter', async () => {
  const filePath = await createFile(LIMIT);
  onRequest = async (index) => {
    if (index === 1) await truncate(filePath, 4 * CHUNK);
  };
  await assert.rejects(dropboxUpload(createJob(filePath), {} as any, 'name'), /ended at/);
  assert.ok(!requests.some((r) => r.route === 'upload_session/finish'));
});
