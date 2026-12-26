import { OggPageParser } from './ogg';

type InMsg = { type: 'chunk'; chunk: ArrayBuffer } | { type: 'end' };

export type WorkerMessage =
  /** Every page of a chunk, as pairs of an offset and length in the buffer */
  | { type: 'pages'; buffer: ArrayBuffer; pages: Uint32Array }
  | { type: 'consumed'; consumed: number }
  | { type: 'error'; message: string }
  | { type: 'done' };

const parser = new OggPageParser();

/** Post the full pages back to the main thread at once, a message per page takes longer than parsing it */
function processChunk(chunk: Uint8Array): void {
  let buffer: ArrayBufferLike | undefined;
  const ranges: number[] = [];
  const consumed = parser.push(chunk, (page) => {
    buffer = page.buffer;
    ranges.push(page.byteOffset, page.byteLength);
  });
  if (buffer) {
    const pages = new Uint32Array(ranges);
    self.postMessage({ type: 'pages', buffer, pages }, { transfer: [buffer as ArrayBuffer, pages.buffer] });
  }
  if (consumed > 0) self.postMessage({ type: 'consumed', consumed });
}

self.addEventListener('message', (ev: MessageEvent<InMsg>) => {
  const msg = ev.data;
  if (msg.type === 'chunk') {
    try {
      processChunk(new Uint8Array(msg.chunk));
    } catch (err) {
      self.postMessage({ type: 'error', message: String(err) });
    }
  } else if (msg.type === 'end') self.postMessage({ type: 'done' });
});
