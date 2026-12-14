import type { RecordingInfo, RecordingNote } from '@craig/types/recording';
import type { APIApplication } from 'discord-api-types/v10';

import { redis } from './redis';
import { getEventsStat, getRecordingDuration, getRecordingNotes, hasSoundboardEvents } from './util';

export type BotApplication = Pick<APIApplication, 'id' | 'name' | 'icon'>;

export async function getBotApplicationWithCache(clientId: string): Promise<BotApplication | null> {
  const cacheKey = `discord_app:${clientId}`;
  const cached = await redis.get(cacheKey).catch(() => null);
  if (cached !== null) return JSON.parse(cached);

  const response = await fetch(`https://discord.com/api/v10/applications/${clientId}/rpc`, { signal: AbortSignal.timeout(3000) }).catch(() => null);
  const app: APIApplication | null = response?.ok ? await response.json().catch(() => null) : null;
  const botApplication = app ? { id: app.id, name: app.name, icon: app.icon } : null;

  // Allow failures to persist briefly also, to prevent spam n such
  await redis.set(cacheKey, JSON.stringify(botApplication), 'EX', botApplication ? 24 * 60 * 60 : 5 * 60).catch(() => {});
  return botApplication;
}

export async function getRecordingDurationWithCache(id: string, dataSize?: number): Promise<number | false> {
  const cacheKey = dataSize !== undefined ? `rec_duration:${id}:${dataSize}` : undefined;
  let duration: number | false | null = null;

  if (cacheKey) {
    const cached = await redis.get(cacheKey);
    if (cached !== null) duration = Number(cached);
  }

  if (duration === null) {
    duration = await getRecordingDuration(id);
    if (duration === false) return false;
    if (cacheKey) await redis.set(cacheKey, String(duration), 'EX', 24 * 60 * 60);
  }

  return duration;
}

export async function getCachedRecordingDuration(id: string, dataSize?: number): Promise<number | null> {
  const cacheKey = dataSize !== undefined ? `rec_duration:${id}:${dataSize}` : undefined;

  if (cacheKey) {
    const cached = await redis.get(cacheKey);
    if (cached !== null) return Number(cached);
  }

  return null;
}

/**
 * Whether the soundboard was used. Once it was, that's remembered until the recording expires.
 * Until then it's rechecked whenever the events file grows.
 */
export async function getSoundboardUsedWithCache(id: string, info: Pick<RecordingInfo, 'startTime' | 'expiresAfter'>): Promise<boolean> {
  const usedKey = `rec_soundboard:${id}`;
  if ((await redis.get(usedKey)) !== null) return true;

  const eventsStat = await getEventsStat(id);
  if (!eventsStat) return false;
  const unusedKey = `${usedKey}:${eventsStat.size}`;
  if ((await redis.get(unusedKey)) !== null) return false;

  const used = await hasSoundboardEvents(id);
  if (used) {
    const startTimeMs = new Date(info.startTime).getTime();
    const expiryMs = (Number.isFinite(startTimeMs) ? startTimeMs : Date.now()) + (info.expiresAfter || 24) * 60 * 60 * 1000;
    await redis.set(usedKey, '1', 'EX', Math.max(1, Math.ceil((expiryMs - Date.now()) / 1000)));
  } else await redis.set(unusedKey, '0', 'EX', 24 * 60 * 60);
  return used;
}

export async function getRecordingNotesWithCache(id: string, dataSize?: number): Promise<RecordingNote[] | false> {
  const cacheKey = dataSize !== undefined ? `rec_notes:${id}:${dataSize}` : undefined;
  let notes: RecordingNote[] | false | null = null;

  if (cacheKey) {
    const cached = await redis.get(cacheKey);
    if (cached !== null) notes = JSON.parse(cached);
  }

  if (notes === null) {
    notes = await getRecordingNotes(id);
    if (notes === false) return false;
    if (cacheKey) await redis.set(cacheKey, JSON.stringify(notes), 'EX', 24 * 60 * 60);
  }

  return notes;
}
