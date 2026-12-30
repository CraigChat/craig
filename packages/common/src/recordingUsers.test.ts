import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { readRecordingUsers } from './recordingUsers.js';

const READ_SIZE = 256 * 1024;
const MARKER = ',"avatar":"';

let directory: string;
let file: string;
test.before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'craig-users-'));
  file = join(directory, 'test.ogg.users');
});
test.after(() => rm(directory, { recursive: true }));

/** Parses the entire file, which is what the reader has to match */
async function readWhole(withAvatars: boolean) {
  const users = JSON.parse(`{${await readFile(file, 'utf8')}}`) as Record<string, { avatar?: unknown }>;
  return Object.entries(users)
    .map(([track, user]) => {
      const result = { ...user, track: parseInt(track) };
      if (!withAvatars) delete result.avatar;
      return result;
    })
    .filter((user) => user.track !== 0);
}

/** Resolves to JSON, so that key order is compared too */
const outcome = (users: Promise<unknown>) =>
  users.then(
    (value) => JSON.stringify(value),
    (error: Error) => `${error.name}: ${error.message}`
  );

async function assertSame(content: string | Buffer, message?: string) {
  await writeFile(file, content);
  for (const withAvatars of [false, true])
    assert.equal(await outcome(readRecordingUsers(file, { withAvatars })), await outcome(readWhole(withAvatars)), message);
}

const line = (track: number, user: unknown) => `,"${track}":${JSON.stringify(user)}\n`;
const user = (extra: object = {}) => ({ id: '1', username: 'user', discriminator: '0', unknown: false, ...extra });
const avatar = (length: number) => `data:image/png;base64,${'A'.repeat(length)}`;

test('only loads avatars when asked to', async () => {
  await writeFile(file, `"0":{}\n${line(1, user({ avatar: avatar(READ_SIZE * 2), avatarUrl: 'https://a.b/c.png' }))}${line(2, user())}`);
  assert.deepEqual(await readRecordingUsers(file), [user({ avatarUrl: 'https://a.b/c.png', track: 1 }), user({ track: 2 })]);
  assert.equal((await readRecordingUsers(file, { withAvatars: true }))[0]!.avatar, avatar(READ_SIZE * 2));
});

test('matches a full parse on odd values', async () => {
  const names = [
    MARKER,
    `${MARKER}data:`,
    `x${MARKER}data:image/png;base64,AAAA"}`,
    '\\',
    '\\"',
    '\\\\",',
    '","',
    '日本語🎙️',
    '\u0000\n',
    '"avatar":'
  ];
  const avatars = [undefined, null, '', 5, {}, 'https://a.b/c.png', avatar(10), 'data:"quoted"\\', 'data:\n', `data:${MARKER}`, 'data:é🎙️'];
  let content = '"0":{}\n';
  let track = 1;
  for (const username of names)
    for (const value of avatars) {
      content += line(track++, user({ username, avatar: value, globalName: username }));
      content += line(track++, { avatar: value, username });
    }
  await assertSame(content);
  await assertSame('"0":{}\n,"1":null\n,"2":"text"\n,"1":{"username":"again"}\n');
  await assertSame(`"0":{},"1":{"id" : "1" , "avatar" : "${avatar(10)}" }`);
  await assertSame(`"0":{},"1":{"id":"1","avatar":"${avatar(10)}","avatar":null}`);
});

test('matches a full parse on empty and malformed files', async () => {
  for (const content of ['', '\n', '"0":{}\n', '{}', '\ufeff"0":{}', `"0":{}\n,"1":{"id":"1","avatar":"${avatar(10)}\u0000"}`])
    await assertSame(content, JSON.stringify(content));
  await assertSame(Buffer.concat([Buffer.from('"0":{}\n,"1":{"username":"'), Buffer.from([0xff, 0xe6]), Buffer.from('"}')]));
  await assert.rejects(readRecordingUsers(join(directory, 'missing')), { code: 'ENOENT' });
});

test('matches a full parse when truncated at any byte', async () => {
  const content = Buffer.from(
    `"0":{}\n${line(1, user({ username: 'é"🎙️', avatar: avatar(10), avatarUrl: 'x' }))}${line(2, user({ avatar: avatar(4) }))}`
  );
  for (let length = 0; length <= content.length; length++) await assertSame(content.subarray(0, length), `${length} bytes`);
});

test('matches a full parse with every alignment to a read boundary', async () => {
  const entry = line(2, user({ username: '🎙️"\\', avatar: avatar(20), avatarUrl: 'x' }));
  for (let offset = 0; offset <= Buffer.byteLength(entry); offset++) {
    const empty = Buffer.byteLength(`"0":{}\n${line(1, { username: '' })}`);
    await assertSame(`"0":{}\n${line(1, { username: 'a'.repeat(READ_SIZE - empty - offset) })}${entry}`, `offset ${offset}`);
  }
});

test('matches a full parse on random files', async () => {
  let seed = 1;
  const random = (max: number) => (seed = (seed * 48271) % 0x7fffffff) % max;
  const pieces = [MARKER, '"', '\\', ',', 'avatar', 'data:', '{', '}', ':', 'é', '🎙️', '\n', 'a', '\ud800', '"avatar":'];
  const text = () => Array.from({ length: random(8) }, () => pieces[random(pieces.length)]).join('');

  for (let run = 0; run < 1000; run++) {
    let content = '"0":{}\n';
    for (let track = 1; track <= random(6); track++) {
      const value = [undefined, null, text(), avatar(random(50)), avatar(run % 20 === 0 ? random(READ_SIZE * 3) : 3)][random(5)];
      const fields = [
        ['id', text()],
        ['username', text()],
        ['avatar', value],
        ['avatarUrl', text()]
      ].sort(() => random(3) - 1);
      content += line(track, Object.fromEntries(fields));
    }

    let bytes = Buffer.from(content);
    if (run % 3 === 1) bytes = bytes.subarray(0, random(bytes.length));
    if (run % 3 === 2) bytes.write(pieces[random(pieces.length)]!, random(bytes.length));
    await assertSame(bytes, `run ${run}`);
  }
});
