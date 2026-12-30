import { open, readFile } from 'node:fs/promises';

import type { RecordingUser } from '@craig/types/recording';

const READ_SIZE = 256 * 1024;
// Quotes inside of JSON strings are escaped, so in valid JSON this can only be an actual key and never text (i.e. a username)
const AVATAR_START = Buffer.from(',"avatar":"');
const QUOTE = 0x22;
// Backslash, newline and NUL. Avatars are data URLs, so finding one of these means that this isn't a value that can be blindly skipped
const UNEXPECTED_BYTES = [0x5c, 0x0a, 0x00];

/** Reads a .users file with avatars emptied as they are read, or returns null if it has something unexpected in an avatar. */
async function readWithoutAvatars(path: string) {
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.allocUnsafe(AVATAR_START.length + READ_SIZE);
    const kept: Buffer[] = [];
    let carried = 0;
    let inAvatar = false;

    for (;;) {
      const { bytesRead } = await file.read(buffer, carried, READ_SIZE);
      if (bytesRead === 0) break;
      const chunk = buffer.subarray(0, carried + bytesRead);
      carried = 0;

      let pos = 0;
      while (pos < chunk.length) {
        if (inAvatar) {
          const quote = chunk.indexOf(QUOTE, pos);
          const skipped = chunk.subarray(pos, quote === -1 ? chunk.length : quote);
          if (UNEXPECTED_BYTES.some((byte) => skipped.includes(byte))) return null;
          if (quote === -1) break;
          pos = quote;
          inAvatar = false;
        }

        const start = chunk.indexOf(AVATAR_START, pos);
        if (start === -1) {
          // The start of an avatar could be split between reads
          carried = Math.min(chunk.length - pos, AVATAR_START.length - 1);
          kept.push(Buffer.from(chunk.subarray(pos, chunk.length - carried)));
          chunk.copyWithin(0, chunk.length - carried);
          break;
        }

        const valueStart = start + AVATAR_START.length;
        kept.push(Buffer.from(chunk.subarray(pos, valueStart)));
        pos = valueStart;
        inAvatar = true;
      }
    }

    kept.push(buffer.subarray(0, carried));
    return Buffer.concat(kept).toString('utf8');
  } finally {
    await file.close();
  }
}

function parseUsers(data: string, withAvatars: boolean): RecordingUser[] {
  const users = JSON.parse(`{${data}}`) as Record<string, RecordingUser>;
  return Object.entries(users)
    .map(([track, user]) => {
      const recordingUser = { ...user, track: parseInt(track) };
      if (!withAvatars) delete recordingUser.avatar;
      return recordingUser;
    })
    .filter((user) => user.track !== 0);
}

/**
 * Reads the users of a recording from its .users file.
 * Avatars are embedded as data URLs that can be megabytes each, so they are only loaded when asked for.
 */
export async function readRecordingUsers(path: string, { withAvatars = false } = {}): Promise<RecordingUser[]> {
  if (!withAvatars) {
    const data = await readWithoutAvatars(path);
    try {
      if (data !== null) return parseUsers(data, false);
    } catch {
      // Let the untouched file decide if it is actually malformed
    }
  }

  return parseUsers(await readFile(path, { encoding: 'utf8' }), withAvatars);
}
