import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';

import type { RecordingEvent } from '@craig/types/recording';

import { ROOT_DIR } from './index.js';
import logger from './logger.js';
import { DEF_TIMEOUT } from './process.js';
import { procOpts } from './processOptions.js';
import { runCommand } from './subprocess.js';

const SOUND_URL = 'https://cdn.discordapp.com/soundboard-sounds/';
const MAX_SOUND_SIZE = 1024 * 1024;
// Guild sounds are at most 5.2 seconds
const MAX_SOUND_FRAMES = 249600;
/** Covers the request and the body download of one sound */
const SOUND_FETCH_TIMEOUT = 10000;
const SOUND_DECODE_TIMEOUT = 10000;
/** Budget for getting every sound of a recording, sounds past it are left out */
const SOUNDS_TIMEOUT = 120000;
const SOUND_CONCURRENCY = 8;
const BLOCK_FRAMES = 48000;
/** Bytes per frame of a decoded clip (stereo float32) */
const CLIP_FRAME_BYTES = 8;
const SILENCE = Buffer.alloc(BLOCK_FRAMES * 4);

/** A decoded sound on disk, as interleaved 48 kHz stereo float32 samples */
interface SoundClip {
  file: string;
  frames: number;
}

export interface SoundboardEvent {
  /** 48 kHz frames since the recording origin */
  time: number;
  userId: string;
  username: string | null;
  volume: number;
  clip: SoundClip;
}

async function downloadSound(soundId: string, file: string, signal: AbortSignal) {
  const response = await fetch(SOUND_URL + soundId, { signal });
  if (!response.ok || !response.body) throw new Error(`Failed to fetch sound: ${response.status}`);
  if (Number(response.headers.get('content-length')) > MAX_SOUND_SIZE) throw new Error('Sound is too large');

  let size = 0;
  await pipeline(
    Readable.fromWeb(response.body as ReadableStream),
    async function* (source: AsyncIterable<Buffer>) {
      for await (const chunk of source) {
        size += chunk.length;
        if (size > MAX_SOUND_SIZE) throw new Error('Sound is too large');
        yield chunk;
      }
    },
    createWriteStream(file),
    { signal }
  );
}

/** Downloads a sound and decodes it into a file in `dir`, null if it can't be used */
async function decodeSound(soundId: string, dir: string, cancelSignal: AbortSignal, deadline: AbortSignal): Promise<SoundClip | null> {
  const source = path.join(dir, `${soundId}.src`);
  const file = path.join(dir, `${soundId}.f32`);
  try {
    if (!/^\d+$/.test(soundId)) throw new Error('Invalid sound ID');
    const signal = AbortSignal.any([cancelSignal, deadline]);
    await downloadSound(soundId, source, AbortSignal.any([signal, AbortSignal.timeout(SOUND_FETCH_TIMEOUT)]));

    // aresample must come before atrim so that frames are counted at 48 kHz
    await runCommand(
      `${procOpts()} ffmpeg -v error -y -i ${source} -af aresample=48000,asetpts=N/SR/TB,atrim=end_sample=${MAX_SOUND_FRAMES} -ac 2 -f f32le ${file}`,
      { cancelSignal: signal, timeout: SOUND_DECODE_TIMEOUT, stdin: 'ignore', stdout: 'ignore' }
    );
    const frames = Math.floor((await fs.stat(file)).size / CLIP_FRAME_BYTES);
    return frames ? { file, frames } : null;
  } catch (e) {
    cancelSignal.throwIfAborted();
    logger.warn(`Failed to get soundboard sound ${soundId}`, e);
    return null;
  } finally {
    await fs.rm(source, { force: true });
  }
}

/** Gets the playable soundboard events, with their sounds decoded into `dir` */
export async function getSoundboardEvents(events: RecordingEvent[], dir: string, cancelSignal: AbortSignal) {
  const soundEvents = events.flatMap((event) => (event.type === 'soundboard' ? [event] : []));
  const soundIds = [...new Set(soundEvents.map(({ soundId }) => soundId))];
  const clips = new Map<string, SoundClip | null>();
  if (soundIds.length) {
    await fs.mkdir(dir, { recursive: true });
    const deadline = AbortSignal.timeout(SOUNDS_TIMEOUT);
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(SOUND_CONCURRENCY, soundIds.length) }, async () => {
        while (next < soundIds.length) {
          const soundId = soundIds[next++];
          cancelSignal.throwIfAborted();
          clips.set(soundId, deadline.aborted ? null : await decodeSound(soundId, dir, cancelSignal, deadline));
        }
      })
    );
    const missing = soundIds.filter((soundId) => !clips.get(soundId)).length;
    if (missing) logger.warn(`Left out ${missing} of ${soundIds.length} soundboard sounds`);
  }

  return soundEvents
    .flatMap(({ time, userId, username, soundId, volume }) => {
      const clip = clips.get(soundId);
      return clip ? [{ time, userId, username, volume, clip } satisfies SoundboardEvent] : [];
    })
    .sort((a, b) => a.time - b.time);
}

export function soundboardEndFrame(events: SoundboardEvent[]) {
  return Math.max(0, ...events.map((event) => event.time + event.clip.frames));
}

export function groupSoundboardEvents(events: SoundboardEvent[]) {
  const groups = new Map<string, SoundboardEvent[]>();
  const userGroups = new Map<string, SoundboardEvent[]>();
  for (const event of events) {
    let group = userGroups.get(event.userId);
    if (!group) {
      let name = `soundboard-${(event.username ?? event.userId).replace(/[^a-zA-Z0-9]/g, '_')}`;
      if (groups.has(name)) name += `-${event.userId.slice(-4)}`;
      group = [];
      groups.set(name, group);
      userGroups.set(event.userId, group);
    }
    group.push(event);
  }
  return groups;
}

/** 16-bit 48 kHz stereo WAV header, as RF64 once the data is too big for RIFF (like cook/wavduration) */
function wavHeader(frames: number) {
  const bytes = frames * 4;
  const rf64 = bytes >= 2 ** 32 - 36;
  const fmt = Buffer.alloc(24);
  fmt.write('fmt ', 0);
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(1, 8);
  fmt.writeUInt16LE(2, 10);
  fmt.writeUInt32LE(48000, 12);
  fmt.writeUInt32LE(48000 * 4, 16);
  fmt.writeUInt16LE(4, 20);
  fmt.writeUInt16LE(16, 22);
  const data = Buffer.alloc(8);
  data.write('data', 0);
  data.writeUInt32LE(rf64 ? 0xffffffff : bytes, 4);

  const riff = Buffer.alloc(12);
  riff.write(rf64 ? 'RF64' : 'RIFF', 0);
  riff.writeUInt32LE(rf64 ? 0xffffffff : bytes + 36, 4);
  riff.write('WAVE', 8);
  if (!rf64) return Buffer.concat([riff, fmt, data]);

  const ds64 = Buffer.alloc(36);
  ds64.write('ds64', 0);
  ds64.writeUInt32LE(28, 4);
  ds64.writeBigUInt64LE(BigInt(bytes + 72), 8);
  ds64.writeBigUInt64LE(BigInt(bytes), 16);
  ds64.writeBigUInt64LE(BigInt(frames), 24);
  return Buffer.concat([riff, ds64, fmt, data]);
}

/** Yields a 16-bit 48 kHz stereo WAV of the events mixed together, `frames` long */
async function* soundboardWav(events: SoundboardEvent[], frames: number) {
  yield wavHeader(frames);

  // Clips are read from disk a block at a time, only while they are playing
  let active: { event: SoundboardEvent; handle: fs.FileHandle }[] = [];
  const samples = new Float32Array(BLOCK_FRAMES * 2);
  const bytes = Buffer.from(samples.buffer);
  let next = 0;
  try {
    for (let start = 0; start < frames; start += BLOCK_FRAMES) {
      const end = Math.min(start + BLOCK_FRAMES, frames);
      while (next < events.length && events[next].time < end) {
        const event = events[next++];
        active.push({ event, handle: await fs.open(event.clip.file, 'r') });
      }
      if (!active.length) {
        yield SILENCE.subarray(0, (end - start) * 4);
        continue;
      }

      const mix = new Float32Array((end - start) * 2);
      const playing: typeof active = [];
      for (const entry of active) {
        const { time, clip, volume } = entry.event;
        const from = Math.max(start, time);
        const to = Math.min(end, time + clip.frames);
        const { bytesRead } = await entry.handle.read(bytes, 0, Math.max(0, to - from) * CLIP_FRAME_BYTES, (from - time) * CLIP_FRAME_BYTES);
        const read = Math.floor(bytesRead / 4);
        for (let i = (from - start) * 2, j = 0; j < read; i++, j++) mix[i] += samples[j] * volume;

        if (time + clip.frames > end) playing.push(entry);
        else await entry.handle.close();
      }
      active = playing;

      const pcm = new Int16Array(mix.length);
      for (let i = 0; i < mix.length; i++) pcm[i] = Math.max(-32768, Math.min(32767, Math.round(mix[i] * 32767)));
      yield Buffer.from(pcm.buffer);
    }
  } finally {
    await Promise.all(active.map(({ handle }) => handle.close().catch(() => {})));
  }
}

interface EncodeSoundboardTrackOptions {
  events: SoundboardEvent[];
  encodeCommand: string;
  audioWritePath: string;
  cancelSignal: AbortSignal;
}

/** Encodes a track of the events that starts at the recording origin and ends with its last sound, returning its frame count */
export async function encodeSoundboardTrack({ events, encodeCommand, audioWritePath, cancelSignal }: EncodeSoundboardTrackOptions) {
  const frames = soundboardEndFrame(events);
  const directOutput = encodeCommand.includes('$OUTPUT');
  const subprocess = runCommand(`${procOpts()} ${encodeCommand}`, {
    cancelSignal,
    buffer: false,
    shell: true,
    timeout: DEF_TIMEOUT,
    cwd: ROOT_DIR,
    env: directOutput ? { OUTPUT: audioWritePath } : undefined,
    stdout: directOutput ? 'ignore' : { file: audioWritePath }
  });
  await Promise.all([pipeline(soundboardWav(events, frames), subprocess.stdin), subprocess]);
  return frames;
}
