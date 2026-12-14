import { timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';

import { convertToTimemark } from '@craig/common';
import { db, getGuildBlessing, getRewardTier } from '@craig/db';
import type { Kitchen, Recording } from '@craig/types';
import type { RecordingInfo, RecordingNote, RecordingUser } from '@craig/types/recording';
import { json } from '@sveltejs/kit';

import { APIErrorCode, type MinimalJobInfo, type MinimalJobUpdate, type MinimalRecordingInfo } from '$lib/types';

import { debug, KITCHEN_URL, REC_DIRECTORY } from './config';
import { logger } from './logger';
import { redis } from './redis';

export function kitchenUrl(p: string) {
  return new URL(p, KITCHEN_URL);
}

const KITCHEN_TIMEOUT = 5000;
/** Timeout for longer running kitchen requests (duration, notes) */
const KITCHEN_SCAN_TIMEOUT = 60_000;

type RequestInitExtra = RequestInit & { query?: Record<string, string>; timeout?: number };

export async function kitchenFetch(path: string, { query, timeout = KITCHEN_TIMEOUT, ...init }: RequestInitExtra = {}) {
  const url = kitchenUrl(path);
  if (query) for (const key in query) url.searchParams.append(key, query[key]);

  const headers = new Headers(init.headers);
  if (!headers.has('Accept')) headers.set('Accept', 'application/json');
  const timeoutSignal = AbortSignal.timeout(timeout);

  const response = await fetch(url, {
    ...init,
    headers,
    signal: init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal
  });

  if (debug) logger.debug(`requested kitchen ${url.toString()} - recieved ${response.status}`);

  return response;
}

export async function pathExists(path: string) {
  try {
    await fs.access(path);
    return true;
  } catch (e) {
    return false;
  }
}

export async function getStatIfExists(path: string) {
  try {
    const stat = await fs.stat(path);
    return stat.isFile() ? stat : null;
  } catch (e) {
    return null;
  }
}

export async function recordingExists(recordingId: string) {
  const recFileBase = join(REC_DIRECTORY, `${recordingId}.ogg`);
  const [infoExists, usersExists, dataStats] = await Promise.all([
    pathExists(`${recFileBase}.info`),
    pathExists(`${recFileBase}.users`),
    getStatIfExists(`${recFileBase}.data`)
  ]);

  return { available: infoExists && usersExists, dataExists: !!dataStats, dataStats };
}

export async function getRecordingInfo(recordingId: string) {
  const recFileBase = join(REC_DIRECTORY, `${recordingId}.ogg`);
  const [info, users] = await Promise.all([
    (async () => {
      const data = await fs.readFile(`${recFileBase}.info`, { encoding: 'utf8' });
      return JSON.parse(data) as Recording.RecordingInfo;
    })(),
    (async () => {
      const data = await fs.readFile(`${recFileBase}.users`, { encoding: 'utf8' });
      const userRecord = JSON.parse(`{${data}}`) as Record<number, Recording.RecordingUser>;
      return Object.entries(userRecord)
        .map(([i, user]) => ({ ...user, track: parseInt(i) }))
        .filter((u) => u.track !== 0);
    })()
  ]);

  const extraFeatures = await getExtraFeatures(info.requesterId, info.guildExtra.id);
  const cleanInfo: MinimalRecordingInfo = {
    id: recordingId,
    redacted: info.redacted === true,
    autorecorded: info.autorecorded,
    startTime: info.startTime,
    expiresAfter: info.expiresAfter,
    guild: info.guildExtra,
    channel: info.channelExtra,
    client: {
      id: info.clientId
    },
    requester: {
      id: info.requesterId,
      ...info.requesterExtra
    },
    features: [
      ...new Set([
        ...(Object.keys(info.features) as (keyof Recording.RecordingInfoV1['features'])[]).filter((f) => info.features[f]),
        ...(extraFeatures as (keyof Recording.RecordingInfoV1['features'])[])
      ])
    ]
  };

  for (const feature of extraFeatures) info.features[feature as keyof (typeof info)['features']] = true;

  return { info, users, cleanInfo };
}

export async function validateKey(recordingId: string, key: string) {
  const recFileBase = join(REC_DIRECTORY, `${recordingId}.ogg`);

  const data = await fs.readFile(`${recFileBase}.info`, { encoding: 'utf8' });
  const info = JSON.parse(data) as Recording.RecordingInfo;

  try {
    return timingSafeEqual(Buffer.from(info.key), Buffer.from(key));
  } catch {
    return false;
  }
}

export function safeKeyCompare(a: string, b: string): boolean {
  try {
    return timingSafeEqual(Buffer.from(a), Buffer.from(b));
  } catch {
    return false;
  }
}

export async function deleteRecording(recordingId: string) {
  logger.info(`Manually deleting recording ${recordingId}`);
  const recFileBase = join(REC_DIRECTORY, `${recordingId}.ogg`);
  await Promise.all([
    ...['data', 'header1', 'header2'].map((ext) => fs.unlink(`${recFileBase}.${ext}`)),
    fs.rm(`${recFileBase}.events`, { force: true })
  ]);
}

export function getEventsStat(recordingId: string) {
  return getStatIfExists(join(REC_DIRECTORY, `${recordingId}.ogg.events`));
}

export async function hasSoundboardEvents(recordingId: string) {
  const events = await fs.readFile(join(REC_DIRECTORY, `${recordingId}.ogg.events`), 'utf8').catch(() => '');
  return events.includes('"type":"soundboard"');
}

export async function markRecordingDeleted(recordingId: string, info: RecordingInfo) {
  const startTimeMs = new Date(info.startTime).getTime();
  const expiryMs = (Number.isFinite(startTimeMs) ? startTimeMs : Date.now()) + info.expiresAfter * 60 * 60 * 1000;
  const ttlSeconds = Math.max(1, Math.ceil((expiryMs - Date.now()) / 1000));
  const deletedAt = Date.now();
  await redis.set(`recording:deleted:${recordingId}`, String(deletedAt), 'EX', ttlSeconds);
  return deletedAt;
}

export async function getRecordingDeletedAt(recordingId: string) {
  const value = await redis.get(`recording:deleted:${recordingId}`);
  if (!value) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function rewardTierToFeatures(rewardTier: number) {
  const features: string[] = [];
  if (rewardTier > 0 || rewardTier === -1) features.push('glowers');
  if (rewardTier >= 30 || rewardTier === -1) features.push('transcription');
  if (rewardTier >= 100 || rewardTier === -1) features.push('mp3');
  return features;
}

async function getFeaturesFromUser(userId: string): Promise<string[]> {
  const cacheKey = `extra_features:user:${userId}`;

  const cached = await redis.get(cacheKey);
  if (cached !== null) return JSON.parse(cached);

  const features: string[] = [];

  try {
    const rewardTier = await getRewardTier(userId);
    features.push(...rewardTierToFeatures(rewardTier));
  } catch (e) {
    logger.error(`Failed to get reward tier for user ${userId}`, e);
  }
  await redis.set(cacheKey, JSON.stringify(features), 'EX', 60);

  return features;
}

async function getFeaturesFromGuild(guildId: string): Promise<string[]> {
  const cacheKey = `extra_features:guild:${guildId}`;

  const cached = await redis.get(cacheKey);
  if (cached !== null) return JSON.parse(cached);

  const features: string[] = [];

  try {
    const blessing = await getGuildBlessing(guildId);

    const rewardTier = blessing?.rewardTier ?? 0;
    features.push(...rewardTierToFeatures(rewardTier));
  } catch (e) {
    logger.error(`Failed to get reward tier for guild ${guildId}`, e);
  }
  await redis.set(cacheKey, JSON.stringify(features), 'EX', 60);

  return features;
}

export async function getExtraFeatures(userId: string, guildId: string) {
  return [...new Set((await Promise.all([getFeaturesFromUser(userId), getFeaturesFromGuild(guildId)])).flat())];
}

export async function isRecordingLive(recordingId: string): Promise<boolean> {
  const cacheKey = `recording:live:${recordingId}`;

  const cached = await redis.get(cacheKey);
  if (cached !== null) return cached === 'true';

  try {
    const recording = await db.selectFrom('Recording').select('endedAt').where('id', '=', recordingId).executeTakeFirst();

    const live = recording !== undefined && recording.endedAt === null;
    await redis.set(cacheKey, String(live), 'EX', 5);

    return live;
  } catch (e) {
    logger.error(`Failed to check if recording ${recordingId} is live`, e);
    return false;
  }
}

export function errorResponse(code?: APIErrorCode, init?: ResponseInit, extra?: object) {
  function result(msg: string) {
    return json({ error: msg, code: code ?? APIErrorCode.UNKNOWN_ERROR, ...extra }, init);
  }

  switch (code) {
    case APIErrorCode.SERVER_ERROR:
      return result('Server error');
    case APIErrorCode.INVALID_BODY:
      return result('Invalid body');
    case APIErrorCode.INVALID_RANGE:
      return result('Range not satisfiable');
    case APIErrorCode.KEY_REQUIRED:
      return result('Key required');
    case APIErrorCode.INVALID_RECORDING:
      return result('Invalid recording ID');
    case APIErrorCode.RECORDING_NOT_FOUND:
      return result('Recording not found');
    case APIErrorCode.INVALID_KEY:
      return result('Invalid key');
    case APIErrorCode.RECORDING_NO_DATA:
      return result('Recording has no data');
    case APIErrorCode.RECORDING_DELETED:
      return result('Recording was manually deleted');
    case APIErrorCode.KITCHEN_UNAVAILABLE:
      return result('Kitchen server unavailable');
    case APIErrorCode.JOB_ALREADY_EXISTS:
      return result('A job already exists for this recording');
    case APIErrorCode.JOB_NOT_FOUND:
      return result('A job does not exist for this recording');
    case APIErrorCode.INVALID_FORMAT:
      return result('Invalid format');
    case APIErrorCode.FEATURE_UNAVAILABLE:
      return result('This feature is unavailable to this recording');
    case APIErrorCode.INVALID_DELETE_KEY:
      return result('Invalid delete key');
    case APIErrorCode.RATE_LIMITED:
      return result('Too many requests');
  }

  return result('Unknown Error');
}

export async function getJob(jobId: string) {
  try {
    const response = await kitchenFetch(`/jobs/${jobId}`);
    if (response.status === 404) return null;
    else if (response.status !== 200) return false;

    const job: Kitchen.JobJSON = await response.json();
    return job;
  } catch (e) {
    logger.error(`Could not contact kitchen for fetching job ${jobId}`, e);
    return false;
  }
}

export async function getLatestJob(recordingId: string) {
  try {
    const response = await kitchenFetch(`/recordings/${recordingId}`);
    if (response.status !== 200) return false;

    const { jobs }: Kitchen.KitchenJobsResponse = await response.json();

    const job = jobs.find((j) => j.from === 'download-page');
    return job ?? null;
  } catch (e) {
    logger.error(`Could not contact kitchen for fetching job recording ${recordingId}`, e);
    return false;
  }
}

export async function getRecordingDuration(recordingId: string) {
  try {
    const response = await kitchenFetch(`/recordings/${recordingId}/duration`, { timeout: KITCHEN_SCAN_TIMEOUT });
    if (response.status !== 200) return false;

    const { duration }: { duration: number } = await response.json();
    return duration;
  } catch (e) {
    logger.error(`Could not contact kitchen for fetching recording duration ${recordingId}`, e);
    return false;
  }
}

export async function getRecordingNotes(recordingId: string) {
  try {
    const response = await kitchenFetch(`/recordings/${recordingId}/notes`, { timeout: KITCHEN_SCAN_TIMEOUT });
    if (response.status !== 200) return false;

    const { notes }: { notes: RecordingNote[] } = await response.json();
    return notes;
  } catch (e) {
    logger.error(`Could not contact kitchen for fetching recording notes ${recordingId}`, e);
    return false;
  }
}

export async function cancelJob(jobId: string) {
  try {
    const response = await kitchenFetch(`/jobs/${jobId}`, { method: 'DELETE' });
    if (response.status !== 200) return false;

    const job: Kitchen.JobJSON = await response.json();
    return job;
  } catch (e) {
    logger.error(`Could not contact kitchen for cancelling job ${jobId}`, e);
    return false;
  }
}

export async function createJob(jobOptions: Kitchen.CreateJobOptions) {
  try {
    const options = { from: 'download-page', ...jobOptions };
    const response = await kitchenFetch('/jobs', {
      method: 'POST',
      body: JSON.stringify(options),
      headers: { 'Content-Type': 'application/json' }
    });
    if (response.status !== 200) return false;

    const job: Kitchen.JobJSON = await response.json();
    return job;
  } catch (e) {
    logger.error(`Could not contact kitchen for creating job recording ${jobOptions.id}`, e);
    return false;
  }
}

export function minimizeJobInfo(job: Kitchen.JobJSON): MinimalJobInfo {
  return {
    id: job.id,
    type: job.type,
    options: {
      format: job.options?.format,
      container: job.options?.container,
      dynaudnorm: job.options?.dynaudnorm,
      parallel: job.options?.parallel,
      ignoredTracks: job.options?.ignoreTracks
    },
    status: job.status,
    state: job.state,
    continued: job.continued,
    startedIn: job.createdAt,
    outputData: job.outputData,
    outputFileName: job.outputFileName,
    outputSize: job.outputSize,
    finishedAt: job.finishedAt
  };
}

export function minimizeJobUpdate(update: Kitchen.JobUpdate): MinimalJobUpdate {
  return {
    started: update.started,
    now: update.now,
    status: update.status,
    state: update.state,
    outputData: update.outputData,
    outputFileName: update.outputFileName,
    outputSize: update.outputSize,
    finishedAt: update.finishedAt
  };
}

export function getInfoText(id: string, info: RecordingInfo, users: RecordingUser[], notes?: RecordingNote[]) {
  let txt =
    'Recording ' +
    id +
    '\r\n' +
    '\r\n' +
    'Guild:\t\t' +
    (info.guildExtra ? `${info.guildExtra.name} (${info.guildExtra.id})` : info.guild) +
    '\r\n' +
    'Channel:\t' +
    (info.channelExtra ? `${info.channelExtra.name} (${info.channelExtra.id})` : info.channel) +
    '\r\n' +
    'Requester:\t' +
    (info.requesterExtra ? `${info.requesterExtra.username}#${info.requesterExtra.discriminator} (${info.requesterId})` : info.requester) +
    '\r\n' +
    'Start time:\t' +
    info.startTime +
    '\r\n' +
    '\r\n' +
    'Tracks:\r\n';

  for (let i = 0; i < users.length; i++) {
    const user = users[i];
    txt += `\t${user.username}#${user.discriminator} (${user.id})\r\n`;
  }

  if (notes && notes.length) {
    txt += '\r\nNotes:\r\n';
    for (let i = 0; i < notes.length; i++) {
      const note = notes[i];
      txt += `\t${convertToTimemark(parseFloat(note.time), { includeHours: true, secondsDecimalPlaces: 2 })}: ${note.note}\r\n`;
    }
  }

  return txt;
}
