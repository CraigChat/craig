import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';

import { db, decryptTokens, encryptTokens } from '@craig/db';
import { RecordingInfo } from '@craig/types/recording';
import { Dropbox, DropboxAuth, DropboxResponse, DropboxResponseError, files } from 'dropbox';

import { DROPBOX_CLIENT_ID, DROPBOX_CLIENT_SECRET, DROPBOX_FOLDER_NAME } from '../../util/config.js';
import logger from '../../util/logger.js';
import { Job } from '../job.js';

const DROPBOX_UPLOAD_FILE_SIZE_LIMIT = 150 * 1024 * 1024;
// Every chunk is one round trip, sent in order. Dropbox accepts up to 150 MiB and suggests multiples of 4 MiB.
// A few chunks per running upload are held in memory, so keep this modest.
const DROPBOX_UPLOAD_CHUNK_SIZE = 8 * 1024 * 1024;

export async function dropboxPreflight(userId: string) {
  if (!DROPBOX_CLIENT_ID || !DROPBOX_CLIENT_SECRET || !DROPBOX_FOLDER_NAME) return false;

  const row = await db.selectFrom('DropboxUser').select(['token', 'refreshToken']).where('id', '=', userId).executeTakeFirst();
  if (!row) return false;
  const driveUser = decryptTokens('DropboxUser', userId, row);

  const auth = new DropboxAuth({
    clientId: DROPBOX_CLIENT_ID,
    clientSecret: DROPBOX_CLIENT_SECRET,
    accessToken: driveUser.token,
    refreshToken: driveUser.refreshToken
  });

  const dbx = new Dropbox({ auth });

  try {
    await dbx.usersGetCurrentAccount();
  } catch (e) {
    logger.warn(`Error in dropbox preflight for user ${userId}`, e);
    if (e instanceof DropboxResponseError && (e.status === 401 || e.status === 403))
      await db.deleteFrom('DropboxUser').where('id', '=', userId).execute();
    return false;
  }

  // Persist any tokens refreshed by the SDK during the API call
  const accessToken = auth.getAccessToken();
  const refreshToken = auth.getRefreshToken();
  if (accessToken !== driveUser.token || refreshToken !== driveUser.refreshToken)
    await db
      .updateTable('DropboxUser')
      .set(encryptTokens('DropboxUser', userId, { refreshToken, token: accessToken }))
      .where('id', '=', userId)
      .execute();

  return true;
}

async function uploadInChunks(dbx: Dropbox, filePath: string, fileSize: number, commit: files.CommitInfo, signal: AbortSignal) {
  let sessionId = '';
  let offset = 0;

  // Leaving the loop early (return or throw) also closes the file
  for await (const chunk of createReadStream(filePath, { highWaterMark: DROPBOX_UPLOAD_CHUNK_SIZE }) as AsyncIterable<Buffer>) {
    const cursor = { session_id: sessionId, offset };
    offset += chunk.length;

    if (!sessionId) {
      const response = await dbx.filesUploadSessionStart({ close: false, contents: chunk }, { signal });
      sessionId = response.result.session_id;
    } else if (offset < fileSize) {
      await dbx.filesUploadSessionAppendV2({ cursor, close: false, contents: chunk }, { signal });
    } else {
      return await dbx.filesUploadSessionFinish({ cursor, commit, contents: chunk }, { signal });
    }
  }

  throw new Error(`Output file ended at ${offset} of ${fileSize} bytes`);
}

export async function dropboxUpload(job: Job, info: RecordingInfo, fileName: string) {
  if (!DROPBOX_CLIENT_ID || !DROPBOX_CLIENT_SECRET || !DROPBOX_FOLDER_NAME) return;

  const userId = job.postTaskOptions!.userId!;
  const row = await db.selectFrom('DropboxUser').select(['token', 'refreshToken']).where('id', '=', userId).executeTakeFirst();
  if (!row) return;
  const driveUser = decryptTokens('DropboxUser', userId, row);

  const auth = new DropboxAuth({
    clientId: DROPBOX_CLIENT_ID,
    clientSecret: DROPBOX_CLIENT_SECRET,
    accessToken: driveUser.token,
    refreshToken: driveUser.refreshToken
  });

  const dbx = new Dropbox({ auth });

  const { signal } = job.abortController;
  const ext = job.getExtension();
  const fileSize = (await stat(job.outputFile)).size;
  const commit: files.CommitInfo = { path: `/${fileName}.${ext}`, autorename: true };
  let file: DropboxResponse<files.FileMetadata>;
  if (fileSize < DROPBOX_UPLOAD_FILE_SIZE_LIMIT) {
    file = await dbx.filesUpload({ ...commit, contents: createReadStream(job.outputFile) }, { signal });
  } else {
    try {
      file = await uploadInChunks(dbx, job.outputFile, fileSize, commit, signal);
    } catch (e) {
      logger.error(`Error in dropbox upload for recording ${job.recordingId} for user ${userId}`, e);
      throw e;
    }
  }

  const accessToken = auth.getAccessToken();
  const refreshToken = auth.getRefreshToken();
  if (accessToken !== driveUser.token || refreshToken !== driveUser.refreshToken)
    await db
      .updateTable('DropboxUser')
      .set(encryptTokens('DropboxUser', userId, { refreshToken, token: accessToken }))
      .where('id', '=', userId)
      .execute();

  job.outputData.uploadFileId = file.result.id;
  job.outputData.uploadFileURL = `https://www.dropbox.com/home/Apps/${encodeURIComponent(DROPBOX_FOLDER_NAME)}?preview=${encodeURIComponent(
    file.result.name
  )}`;
}
