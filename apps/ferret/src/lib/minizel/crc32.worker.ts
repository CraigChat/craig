import { crc32 } from './crc32';

export type Crc32WorkerMessage = { type: 'progress'; bytes: number } | { type: 'done'; crcs: number[] } | { type: 'error'; message: string };

/** How much to read between progress updates */
const PROGRESS_INTERVAL = 8 * 1024 * 1024;

self.addEventListener('message', async (ev: MessageEvent<File[]>) => {
  const post = (msg: Crc32WorkerMessage) => self.postMessage(msg);
  try {
    const crcs: number[] = [];
    let pending = 0;
    for (const file of ev.data) {
      const reader = file.stream().getReader();
      let crc = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        crc = crc32(value, crc);
        pending += value.byteLength;
        if (pending >= PROGRESS_INTERVAL) {
          post({ type: 'progress', bytes: pending });
          pending = 0;
        }
      }
      crcs.push(crc);
    }
    post({ type: 'done', crcs });
  } catch (e) {
    post({ type: 'error', message: e instanceof Error ? e.message : String(e) });
  }
});
