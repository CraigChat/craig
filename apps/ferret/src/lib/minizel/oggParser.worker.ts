import { OggPageParser } from './ogg';

type InMsg = { type: 'chunk'; chunk: ArrayBuffer } | { type: 'end' };

export type PageMeta = {
  serial: number;
  granulePosition: string; // bigint serialized as string
  pageSequenceNumber: number;
  headerType: number;
  payloadLength: number;
};

export type WorkerMessage =
  | { type: 'page'; page: ArrayBuffer; meta: PageMeta }
  | { type: 'consumed'; consumed: number }
  | { type: 'error'; message: string }
  | { type: 'done' };

const parser = new OggPageParser();

/** Post every full page back to the main thread, transferring its buffer to avoid copies */
function processChunk(chunk: Uint8Array): void {
  const consumed = parser.push(chunk, (page) => {
    const view = new DataView(page.buffer, page.byteOffset, page.byteLength);
    const meta: PageMeta = {
      serial: view.getUint32(14, true),
      granulePosition: view.getBigUint64(6, true).toString(),
      pageSequenceNumber: view.getUint32(18, true),
      headerType: page[5]!,
      payloadLength: page.length - 27 - page[26]!
    };
    self.postMessage({ type: 'page', page: page.buffer, meta }, { transfer: [page.buffer] });
  });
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
