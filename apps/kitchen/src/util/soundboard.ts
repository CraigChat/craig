import { pipeline } from 'node:stream/promises';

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
const BLOCK_FRAMES = 48000;
const SILENCE = Buffer.alloc(BLOCK_FRAMES * 4);

export interface SoundboardEvent {
  /** 48 kHz frames since the recording origin */
  time: number;
  userId: string;
  username: string | null;
  volume: number;
  /** Interleaved 48 kHz stereo samples */
  clip: Float32Array;
}

async function decodeSound(soundId: string, cancelSignal: AbortSignal) {
  try {
    const response = await fetch(SOUND_URL + soundId, { signal: AbortSignal.any([cancelSignal, AbortSignal.timeout(10000)]) });
    if (!response.ok) throw new Error(`Failed to fetch sound: ${response.status}`);
    const sound = new Uint8Array(await response.arrayBuffer());
    if (sound.length > MAX_SOUND_SIZE) throw new Error('Sound is too large');

    // aresample must come before atrim so that frames are counted at 48 kHz
    const { stdout } = await runCommand(
      `${procOpts()} ffmpeg -i - -af aresample=48000,asetpts=N/SR/TB,atrim=end_sample=${MAX_SOUND_FRAMES} -ac 2 -f f32le -`,
      { input: sound, encoding: 'buffer', cancelSignal, timeout: 30000 }
    );
    return new Float32Array(stdout.slice().buffer);
  } catch (e) {
    logger.warn(`Failed to get soundboard sound ${soundId}`, e);
    return null;
  }
}

export async function getSoundboardEvents(events: RecordingEvent[], cancelSignal: AbortSignal) {
  const soundEvents = events.flatMap((event) => (event.type === 'soundboard' ? [event] : []));
  const clips = new Map<string, Float32Array | null>();
  for (const { soundId } of soundEvents) if (!clips.has(soundId)) clips.set(soundId, await decodeSound(soundId, cancelSignal));

  return soundEvents
    .flatMap(({ time, userId, username, soundId, volume }) => {
      const clip = clips.get(soundId);
      return clip ? [{ time, userId, username, volume, clip } satisfies SoundboardEvent] : [];
    })
    .sort((a, b) => a.time - b.time);
}

export function soundboardEndFrame(events: SoundboardEvent[]) {
  return Math.max(0, ...events.map((event) => event.time + event.clip.length / 2));
}

export function groupSoundboardEvents(events: SoundboardEvent[], split: boolean) {
  if (!split) return new Map(events.length ? [['soundboard', events]] : []);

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

function wavHeader(frames: number) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + frames * 4, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(48000, 24);
  header.writeUInt32LE(48000 * 4, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(frames * 4, 40);
  return header;
}

/** Yields a 16-bit 48 kHz stereo WAV of the events mixed together, `frames` long */
function* soundboardWav(events: SoundboardEvent[], frames: number) {
  yield wavHeader(frames);

  let active: SoundboardEvent[] = [];
  let next = 0;
  for (let start = 0; start < frames; start += BLOCK_FRAMES) {
    const end = Math.min(start + BLOCK_FRAMES, frames);
    while (next < events.length && events[next].time < end) active.push(events[next++]);
    if (!active.length) {
      yield SILENCE.subarray(0, (end - start) * 4);
      continue;
    }

    const mix = new Float32Array((end - start) * 2);
    for (const { time, clip, volume } of active) {
      const from = Math.max(start, time);
      const to = Math.min(end, time + clip.length / 2);
      for (let i = (from - start) * 2, j = (from - time) * 2; i < (to - start) * 2; i++, j++) mix[i] += clip[j] * volume;
    }
    active = active.filter(({ time, clip }) => time + clip.length / 2 > end);

    const pcm = new Int16Array(mix.length);
    for (let i = 0; i < mix.length; i++) pcm[i] = Math.max(-32768, Math.min(32767, Math.round(mix[i] * 32767)));
    yield Buffer.from(pcm.buffer);
  }
}

interface EncodeSoundboardTrackOptions {
  events: SoundboardEvent[];
  frames: number;
  encodeCommand: string;
  audioWritePath: string;
  cancelSignal: AbortSignal;
}

export async function encodeSoundboardTrack({ events, frames, encodeCommand, audioWritePath, cancelSignal }: EncodeSoundboardTrackOptions) {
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
}
