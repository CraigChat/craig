import { createReadStream } from 'node:fs';

import { db, decryptTokens, encryptTokens, type GoogleDriveUser } from '@craig/db';
import { RecordingInfo } from '@craig/types/recording';
import { auth, drive as createDrive, type drive_v3 } from '@googleapis/drive';

import { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET } from '../../util/config.js';
import { getRecordingDescription, UploadError } from '../../util/index.js';
import logger from '../../util/logger.js';
import { Job } from '../job.js';

async function findCraigDirectoryInGoogleDrive(drive: drive_v3.Drive, userId: string) {
  try {
    const list = await drive.files.list({
      q: "name = 'Craig' and mimeType = 'application/vnd.google-apps.folder'"
    });

    if (list.data.files && list.data.files.length > 0) return list.data.files[0].id;

    const folder = await drive.files.create({
      requestBody: {
        name: 'Craig',
        mimeType: 'application/vnd.google-apps.folder',
        folderColorRgb: '#00aaaa'
      }
    });

    return folder.data.id;
  } catch (e) {
    logger.warn(`Failed to get Craig directory for user ${userId}`, e);
    return null;
  }
}

function createOAuthClient({ id, token, refreshToken }: GoogleDriveUser) {
  const driveUser = decryptTokens('GoogleDriveUser', id, { token, refreshToken });
  const oAuth2Client = new auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET);

  oAuth2Client.setCredentials({
    access_token: driveUser.token,
    refresh_token: driveUser.refreshToken
  });

  oAuth2Client.on('tokens', async (tokens) => {
    if (!tokens.access_token && !tokens.refresh_token) return;
    await db
      .updateTable('GoogleDriveUser')
      .set(
        encryptTokens('GoogleDriveUser', id, {
          ...(tokens.access_token && { token: tokens.access_token }),
          ...(tokens.refresh_token && { refreshToken: tokens.refresh_token })
        })
      )
      .where('id', '=', id)
      .execute();
  });

  return oAuth2Client;
}

export async function googlePreflight(userId: string) {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return false;

  const driveUser = await db.selectFrom('GoogleDriveUser').selectAll().where('id', '=', userId).executeTakeFirst();
  if (!driveUser) return false;
  const oAuth2Client = createOAuthClient(driveUser);
  const drive = createDrive({ version: 'v3', auth: oAuth2Client });

  const folderId = await findCraigDirectoryInGoogleDrive(drive, userId);
  if (!folderId) return false;
  return { folderId };
}

export async function googleUpload(job: Job, info: RecordingInfo, fileName: string) {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return;
  const userId = job.postTaskOptions!.userId!;
  const driveUser = await db.selectFrom('GoogleDriveUser').selectAll().where('id', '=', userId).executeTakeFirst();
  if (!driveUser) return;
  const oAuth2Client = createOAuthClient(driveUser);
  const drive = createDrive({ version: 'v3', auth: oAuth2Client });

  const folderId =
    job.postTaskOptions?.uploadFolderId || job.postTaskOptions?.googleFolderId || (await findCraigDirectoryInGoogleDrive(drive, userId));
  if (!folderId) throw new UploadError('Your Google authentication was invalidated, please re-authenticate.');
  const mimeType = job.getMimeType();

  const file = await drive.files.create({
    quotaUser: userId,
    requestBody: {
      name: `${fileName}.${job.getExtension()}`,
      mimeType,
      parents: [folderId],
      createdTime: info.startTime,
      description: getRecordingDescription(job.recordingId, info),
      properties: {
        'craig-recording-id': job.recordingId,
        'craig-requester-id': info.requesterId,
        'craig-guild-id': info.guildExtra.id,
        'craig-channel-id': info.channelExtra.id
      },
      contentHints: {
        indexableText: `${info.channel} - ${info.guild} - Craig recording ${job.recordingId} - https://craig.chat/`
      }
    },
    media: {
      mimeType,
      body: createReadStream(job.outputFile)
    }
  });

  job.outputData.uploadFileId = file.data.id!;
  job.outputData.uploadFileURL = `https://drive.google.com/open?id=${file.data.id}`;
}
