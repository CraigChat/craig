import type { Crc32WorkerMessage } from './crc32.worker';

export interface ZipEntry {
  name: string;
  data: Blob;
  crc: number;
}

const MAX_U16 = 0xffff;
const MAX_U32 = 0xffffffff;
const FLAG_UTF8 = 0x0800;
const VERSION_DEFAULT = 20;
const VERSION_ZIP64 = 45;

/** Little-endian record builder */
class RecordWriter {
  private bytes: number[] = [];

  u16(...values: number[]): this {
    for (const v of values) this.bytes.push(v & 0xff, (v >>> 8) & 0xff);
    return this;
  }

  u32(...values: number[]): this {
    for (const v of values) this.u16(v & 0xffff, v >>> 16);
    return this;
  }

  u64(...values: number[]): this {
    for (const v of values) this.u32(v % 0x100000000, Math.floor(v / 0x100000000));
    return this;
  }

  raw(data: Uint8Array): this {
    for (const b of data) this.bytes.push(b);
    return this;
  }

  get length(): number {
    return this.bytes.length;
  }

  build(): Uint8Array<ArrayBuffer> {
    return new Uint8Array(this.bytes);
  }
}

function toDosDateTime(date: Date): [time: number, date: number] {
  return [
    (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  ];
}

/**
 * Build an uncompressed ZIP. The entry data is only referenced as blob parts, so nothing but the headers is held in memory.
 */
export function createZip(entries: ZipEntry[], modified = new Date()): Blob {
  const [dosTime, dosDate] = toDosDateTime(modified);
  const parts: BlobPart[] = [];
  const central = new RecordWriter();
  let offset = 0;

  for (const { name, data, crc } of entries) {
    const nameBytes = new TextEncoder().encode(name);
    const size = data.size;
    const largeSize = size >= MAX_U32;
    const largeOffset = offset >= MAX_U32;
    const size32 = largeSize ? MAX_U32 : size;

    const localExtra = new RecordWriter();
    if (largeSize) localExtra.u16(0x0001, 16).u64(size, size);

    const local = new RecordWriter()
      .u32(0x04034b50)
      .u16(largeSize ? VERSION_ZIP64 : VERSION_DEFAULT, FLAG_UTF8, 0, dosTime, dosDate)
      .u32(crc, size32, size32)
      .u16(nameBytes.length, localExtra.length)
      .raw(nameBytes)
      .raw(localExtra.build());
    parts.push(local.build(), data);

    // Only the fields that overflowed are allowed in the ZIP64 extra, in this order
    const centralExtra = new RecordWriter();
    if (largeSize || largeOffset) {
      centralExtra.u16(0x0001, (largeSize ? 16 : 0) + (largeOffset ? 8 : 0));
      if (largeSize) centralExtra.u64(size, size);
      if (largeOffset) centralExtra.u64(offset);
    }

    const version = largeSize || largeOffset ? VERSION_ZIP64 : VERSION_DEFAULT;
    central
      .u32(0x02014b50)
      .u16(version, version, FLAG_UTF8, 0, dosTime, dosDate)
      .u32(crc, size32, size32)
      .u16(nameBytes.length, centralExtra.length, 0, 0, 0)
      .u32(0, largeOffset ? MAX_U32 : offset)
      .raw(nameBytes)
      .raw(centralExtra.build());

    offset += local.length + size;
  }

  const centralOffset = offset;
  const centralSize = central.length;
  const end = new RecordWriter();

  if (centralOffset >= MAX_U32 || centralSize >= MAX_U32 || entries.length >= MAX_U16) {
    end
      .u32(0x06064b50)
      .u64(44)
      .u16(VERSION_ZIP64, VERSION_ZIP64)
      .u32(0, 0)
      .u64(entries.length, entries.length, centralSize, centralOffset)
      // Locator
      .u32(0x07064b50, 0)
      .u64(centralOffset + centralSize)
      .u32(1);
  }

  const count16 = Math.min(entries.length, MAX_U16);
  end.u32(0x06054b50).u16(0, 0, count16, count16).u32(Math.min(centralSize, MAX_U32), Math.min(centralOffset, MAX_U32)).u16(0);

  parts.push(central.build(), end.build());
  return new Blob(parts, { type: 'application/zip' });
}

/** Checksum files in a worker. ZIP requires a CRC-32 for each entry, even when they're uncompressed. */
export function checksumFiles(files: File[], options: { signal?: AbortSignal; onProgress?: (bytes: number) => void } = {}): Promise<number[]> {
  const { signal, onProgress } = options;
  return new Promise<number[]>((resolve, reject) => {
    signal?.throwIfAborted();
    const worker = new Worker(new URL('./crc32.worker.ts', import.meta.url), { type: 'module', name: 'crc32' });
    const settle = (fn: () => void) => {
      worker.terminate();
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => settle(() => reject(signal!.reason));
    signal?.addEventListener('abort', onAbort);

    let bytes = 0;
    worker.addEventListener('message', (ev: MessageEvent<Crc32WorkerMessage>) => {
      const msg = ev.data;
      if (msg.type === 'progress') onProgress?.((bytes += msg.bytes));
      else if (msg.type === 'done') settle(() => resolve(msg.crcs));
      else settle(() => reject(new Error(`Failed to checksum files: ${msg.message}`)));
    });
    worker.addEventListener('error', (ev) => settle(() => reject(new Error(`Checksum worker failed: ${ev.message}`))));
    worker.postMessage(files);
  });
}
