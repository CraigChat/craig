import assert from 'node:assert/strict';
import { test } from 'node:test';

import { OpusDecoderWebWorker } from 'opus-decoder';

import { CraigOggState, CraigTrackCorrector, FLAC_TAGS_MAGIC, normalizeAudioToStereo, parseCraigPayload, stripVadPacket } from './craig';
import { crc32 } from './crc32';
import { MixedProcessor } from './mixed-processor';
import { createPage, OggPageParser } from './ogg';
import { getFramesInPacket, getFrameSize } from './opus';
import { MinizelProcessor } from './processor';
import { FLAC, HIGH_WATERMARK, OPUS, SILENT_OPUS } from './util';
import { createZip } from './zip';

const text = new TextEncoder();
const VAD_HEADER = new Uint8Array([0x45, 0x43, 0x56, 0x41, 0x44, 0x44, 0x03, 0x00, 0x00, 0x03, 0x01]);

function withVad(payload: Uint8Array) {
  const out = new Uint8Array(VAD_HEADER.length + payload.length);
  out.set(VAD_HEADER);
  out.set(payload, VAD_HEADER.length);
  return out;
}

function opusHeader(channels = 2) {
  const out = new Uint8Array([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64, 1, channels, 0, 0, 0x80, 0xbb, 0, 0, 0, 0, 0]);
  return out;
}

function flacHeader(sampleRate = 48_000) {
  const out = new Uint8Array(52);
  out.set(FLAC);
  out[5] = 1;
  out[8] = 3;
  out[9] = 0x66;
  out[10] = 0x4c;
  out[11] = 0x61;
  out[12] = 0x43;
  out[16] = 34;
  out[18] = 0x03;
  out[19] = sampleRate === 44_100 ? 0x72 : 0xc0;
  out[20] = sampleRate === 44_100 ? 0x03 : 0x03;
  out[21] = sampleRate === 44_100 ? 0x72 : 0xc0;
  out[27] = (sampleRate >> 12) & 0xff;
  out[28] = (sampleRate >> 4) & 0xff;
  out[29] = (sampleRate & 0x0f) << 4;
  return out;
}

function crc(data: number[], bits: 8 | 16, polynomial: number) {
  let value = 0;
  for (const byte of data) {
    value ^= byte << (bits - 8);
    for (let i = 0; i < 8; i++) value = value & (1 << (bits - 1)) ? (value << 1) ^ polynomial : value << 1;
    value &= (1 << bits) - 1;
  }
  return value;
}

/** A 20 ms FLAC frame where every sample is the same, negated in the right channel */
function flacFrame(index: number, sample: number, sampleRate: number) {
  const lastSample = sampleRate / 50 - 1;
  const frame = [0xff, 0xf8, sampleRate === 44_100 ? 0x79 : 0x7a, 0x18, index, lastSample >> 8, lastSample & 0xff];
  frame.push(crc(frame, 8, 0x07));
  for (const value of [sample, -sample]) frame.push(0, (value >> 8) & 0xff, value & 0xff);
  const checksum = crc(frame, 16, 0x8005);
  return new Uint8Array([...frame, checksum >> 8, checksum & 0xff]);
}

type TestPage = { serial: number; granulePosition: bigint; payload: Uint8Array };

function buildPages(pages: TestPage[], firstSequence = 0) {
  return pages.map(({ serial, granulePosition, payload }, i) =>
    createPage({ version: 0, headerType: 0, granulePosition, bitstreamSerialNumber: serial, pageSequenceNumber: firstSequence + i, payload })
  );
}

function pagesMessage(...pages: TestPage[]) {
  const built = buildPages(pages);
  let offset = 0;
  const ranges = built.flatMap((page) => [(offset += page.length) - page.length, page.length]);
  return { type: 'pages', buffer: new Uint8Array(Buffer.concat(built)).buffer, pages: new Uint32Array(ranges) };
}

let parserWorkers = 0;

/** Runs the parser worker in this thread, since browser workers don't exist here */
class ParserWorker extends EventTarget {
  static active = 0;
  private listener = this.load();

  private async load() {
    ParserWorker.active++;
    let listener!: (event: { data: unknown }) => void;
    (globalThis as any).self = {
      addEventListener: (_type: string, added: typeof listener) => (listener = added),
      postMessage: (message: unknown, options?: StructuredSerializeOptions) => {
        const data = structuredClone(message, options);
        setImmediate(() => this.dispatchEvent(Object.assign(new Event('message'), { data })));
      }
    };
    await import(`./oggParser.worker.ts?${parserWorkers++}`);
    return listener;
  }

  postMessage(message: unknown, transfer?: Transferable[]) {
    const data = structuredClone(message, { transfer });
    void this.listener.then((listener) => listener({ data }));
  }

  terminate() {
    ParserWorker.active--;
  }
}

/** A directory that keeps files in memory once they're closed */
function memoryDirectory(options: { write?: () => Promise<void> } = {}) {
  const files = new Map<string, Uint8Array>();
  let open = 0;
  const directory = {
    getFileHandle: async (name: string, { create = false } = {}) => {
      if (!files.has(name) && !create) throw new DOMException('Not found', 'NotFoundError');
      if (!files.has(name)) files.set(name, new Uint8Array(0));
      return {
        createWritable: async () => {
          open++;
          let position = 0;
          const writes: [number, Buffer][] = [];
          return {
            write: async (chunk: Uint8Array | { position: number; data: Uint8Array }) => {
              await options.write?.();
              if (!(chunk instanceof Uint8Array)) position = chunk.position;
              const data = Buffer.from(chunk instanceof Uint8Array ? chunk : chunk.data);
              writes.push([position, data]);
              position += data.length;
            },
            close: async () => {
              open--;
              const out = new Uint8Array(Math.max(0, ...writes.map(([at, data]) => at + data.length)));
              for (const [at, data] of writes) out.set(data, at);
              files.set(name, out);
            },
            abort: async () => void open--
          };
        }
      };
    },
    removeEntry: async (name: string) => void files.delete(name)
  };
  return { files, directory: directory as unknown as FileSystemDirectoryHandle, openFiles: () => open };
}

async function exportTracks(
  data: Uint8Array,
  format: 'ogg' | 'wav' | 'flac',
  options: { chunkSize?: number; storage?: ReturnType<typeof memoryDirectory>; onProgress?: (processor: MinizelProcessor) => void } = {}
) {
  const { chunkSize = 100_000, storage = memoryDirectory(), onProgress } = options;
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (offset >= data.length) return controller.close();
        controller.enqueue(data.slice(offset, (offset += chunkSize)));
      }
    },
    { highWaterMark: 0 }
  );
  const processor: MinizelProcessor = new MinizelProcessor({
    reader: stream.getReader(),
    directoryHandle: storage.directory,
    format,
    onFileName: (serial) => `${serial}`,
    onProgress: () => onProgress?.(processor)
  });
  (globalThis as any).Worker = ParserWorker;
  await processor.start();
  return { processor, files: storage.files };
}

/** Mix tracks and get the samples of the left channel */
async function mixTracks(pages: TestPage[], excludedTracks?: Set<number>, onProgress?: (processor: MixedProcessor) => void) {
  const storage = memoryDirectory();
  const processor: MixedProcessor = new MixedProcessor({
    reader: new Blob([Buffer.concat(buildPages(pages))]).stream().getReader(),
    fileHandle: await storage.directory.getFileHandle('mix', { create: true }),
    format: 'wav',
    excludedTracks,
    onProgress: () => onProgress?.(processor)
  });
  (globalThis as any).Worker = ParserWorker;
  await processor.start();
  const file = Buffer.from(storage.files.get('mix')!);
  const samples = new Float32Array(new Uint8Array(file.subarray(file.indexOf('data') + 8)).buffer);
  return samples.filter((_, i) => i % 2 === 0);
}

/** Opus packets with a sound, the one for each seed is different */
const voicePacket = (seed: 73 | 101 = 73) => Uint8Array.from({ length: 60 }, (_, i) => (i === 0 ? 0xf8 : (i * seed) & 0xff));

test('parseCraigPayload strips VAD header and detects Opus headers', () => {
  const parsed = parseCraigPayload(withVad(opusHeader(1)), undefined);

  assert.equal(parsed.kind, 'audio-header');
  assert.equal(parsed.type, 'opus');
  assert.equal(parsed.vadWrapped, true);
  assert.deepEqual([...parsed.payload.subarray(0, 8)], [...OPUS, 0x48, 0x65, 0x61, 0x64]);
});

test('parseCraigPayload detects FLAC sample rate behind VAD headers and FLAC tag pages', () => {
  const header = parseCraigPayload(withVad(flacHeader(44_100)), undefined);
  assert.equal(header.kind, 'audio-header');
  assert.equal(header.type, 'flac');
  assert.equal(header.flacRate, 44_100);

  const tags = parseCraigPayload(new Uint8Array([...FLAC_TAGS_MAGIC, ...text.encode('ennuicastr')]), 'flac');
  assert.equal(tags.kind, 'audio-header');
  assert.equal(tags.type, 'flac');
  assert.deepEqual([...tags.payload.subarray(0, 4)], [...FLAC_TAGS_MAGIC]);
});

test('VAD-wrapped data strips its transport byte without interpreting its value', () => {
  const packet = new Uint8Array([0, 0xfc, 0xff, 0xfe]);

  assert.deepEqual([...stripVadPacket(packet, true)], [0xfc, 0xff, 0xfe]);
});

test('CraigOggState applies pause/resume metadata to later packet positions', () => {
  const state = new CraigOggState();

  state.acceptPage({ serial: 9, granulePosition: 0n, headerType: 2, pageSequenceNumber: 0, payload: text.encode('ECMETAxx') });
  state.acceptPage({ serial: 1, granulePosition: 0n, headerType: 2, pageSequenceNumber: 0, payload: opusHeader() });
  state.acceptPage({ serial: 1, granulePosition: 4_800n, headerType: 0, pageSequenceNumber: 2, payload: new Uint8Array([0xf8, 0xff, 0xfe]) });
  state.acceptPage({ serial: 9, granulePosition: 9_600n, headerType: 0, pageSequenceNumber: 1, payload: text.encode('{"c":"pause"}') });
  state.acceptPage({ serial: 9, granulePosition: 19_200n, headerType: 0, pageSequenceNumber: 2, payload: text.encode('{"c":"resume"}') });
  const event = state.acceptPage({
    serial: 1,
    granulePosition: 24_000n,
    headerType: 0,
    pageSequenceNumber: 3,
    payload: new Uint8Array([0xf8, 0xff, 0xfe])
  });

  assert.equal(event?.kind, 'audio-packet');
  assert.equal(event.inputGranulePosition, 9_600n);
});

test('CraigOggState skips malformed packets', () => {
  const state = new CraigOggState();
  const accept = (granulePosition: bigint, payload: Uint8Array) =>
    state.acceptPage({ serial: 1, granulePosition, headerType: 0, pageSequenceNumber: 0, payload });

  accept(0n, opusHeader());
  // Has multiple frames, but not how many
  assert.equal(accept(960n, new Uint8Array([0xfb])), undefined);
  assert.equal(accept(1_920n, SILENT_OPUS)?.kind, 'audio-packet');
});

test('CraigTrackCorrector inserts silence for true gaps and drops late packets', () => {
  const corrector = new CraigTrackCorrector({ type: 'opus', flacRate: 48_000 });
  const first = corrector.acceptPacket({ granulePosition: 0n, payload: SILENT_OPUS, framesInPacket: 1, frameSize: 960 });
  const gap = corrector.acceptPacket({ granulePosition: 30_720n, payload: new Uint8Array([0xfc, 0xff, 0xfe]), framesInPacket: 1, frameSize: 960 });
  const late = corrector.acceptPacket({ granulePosition: 960n, payload: new Uint8Array([0xfc, 0xff, 0xfe]), framesInPacket: 1, frameSize: 960 });
  const end = corrector.finish();

  assert.equal(first.length, 0);
  assert.deepEqual(
    gap.map((p) => p.kind),
    ['packet']
  );
  assert.equal(late.length, 0);
  assert.equal(end.filter((p) => p.kind === 'silence').length, 31);
  assert.equal(end.at(-1)?.kind, 'packet');
});

test('CraigTrackCorrector fills hours of silence', () => {
  const corrector = new CraigTrackCorrector({ type: 'opus' });
  const packets = 4 * 60 * 60 * 50;
  corrector.acceptPacket({ granulePosition: 0n, payload: SILENT_OPUS, framesInPacket: 1, frameSize: 960 });
  corrector.acceptPacket({ granulePosition: BigInt(packets) * 960n, payload: SILENT_OPUS, framesInPacket: 1, frameSize: 960 });
  const outputs = corrector.finish();

  assert.equal(outputs.length, packets);
  assert.ok(outputs.every((output, i) => output.granulePosition === BigInt(i + 1) * 960n));
  assert.equal(outputs.at(-1)!.kind, 'packet');
});

test('CraigTrackCorrector preserves leading silence before a late first voice packet', () => {
  const corrector = new CraigTrackCorrector({ type: 'opus', flacRate: 48_000 });
  const initial = corrector.acceptPacket({ granulePosition: 2_880n, payload: new Uint8Array([0xfc, 0xff, 0xfe]), framesInPacket: 1, frameSize: 960 });
  const packets = corrector.finish();

  assert.deepEqual(initial, []);
  assert.deepEqual(
    packets.map((p) => p.kind),
    ['silence', 'silence', 'silence', 'packet']
  );
  assert.deepEqual(
    packets.map((p) => p.granulePosition),
    [0n, 960n, 1_920n, 2_880n]
  );
});

test('CraigTrackCorrector converts 44.1k FLAC output granules', () => {
  const corrector = new CraigTrackCorrector({ type: 'flac', flacRate: 44_100 });
  corrector.acceptPacket({ granulePosition: 960n, payload: new Uint8Array([1, 2, 3]), framesInPacket: 1, frameSize: 960 });
  const packets = corrector.finish();

  assert.deepEqual(
    packets.map((p) => p.granulePosition),
    [0n, 882n]
  );
});

test('CraigTrackCorrector reorders packets within its streaming correction horizon', () => {
  const corrector = new CraigTrackCorrector({ type: 'opus' });
  const later = new Uint8Array([0xfc, 0xff, 0xfe, 2]);
  const earlier = new Uint8Array([0xfc, 0xff, 0xfe, 1]);

  assert.deepEqual(corrector.acceptPacket({ granulePosition: 1_920n, payload: later, framesInPacket: 1, frameSize: 960 }), []);
  assert.deepEqual(corrector.acceptPacket({ granulePosition: 960n, payload: earlier, framesInPacket: 1, frameSize: 960 }), []);
  const packets = corrector.finish();

  assert.deepEqual(
    packets.filter((packet) => packet.kind === 'packet').map((packet) => [...packet.payload]),
    [[...earlier], [...later]]
  );
});

test('CraigTrackCorrector emits a playable silence packet for header-only tracks', () => {
  const outputs = new CraigTrackCorrector({ type: 'opus' }).finish();

  assert.equal(outputs.length, 1);
  assert.equal(outputs[0]?.kind, 'silence');
  assert.equal(outputs[0]?.granulePosition, 0n);
});

test('normalizeAudioToStereo duplicates mono and truncates extra channels', () => {
  const mono = normalizeAudioToStereo([new Float32Array([0.5, 0.25])]);
  assert.equal(mono.length, 2);
  assert.deepEqual([...mono[0]!], [0.5, 0.25]);
  assert.deepEqual([...mono[1]!], [0.5, 0.25]);

  const surround = normalizeAudioToStereo([new Float32Array([1]), new Float32Array([2]), new Float32Array([3])]);
  assert.deepEqual(
    surround.map((c) => c[0]),
    [1, 2]
  );
});

test('Opus packet helpers preserve kitchen frame sizing assumptions', () => {
  assert.equal(getFramesInPacket(new Uint8Array([0xf8, 0xff, 0xfe])), 1);
  assert.equal(getFrameSize(new Uint8Array([0xf8, 0xff, 0xfe])), 960);
  assert.equal(getFrameSize(new Uint8Array([0x88])), 240);
});

test('createPage preserves FLAC tag page payloads after normalization', () => {
  const payload = new Uint8Array([...FLAC_TAGS_MAGIC, ...text.encode('tag')]);
  const page = createPage({
    version: 0,
    headerType: 0,
    granulePosition: 0n,
    bitstreamSerialNumber: 2,
    pageSequenceNumber: 1,
    payload
  });

  const headerTotalLen = 27 + page[26]!;
  assert.deepEqual([...page.subarray(headerTotalLen)], [...payload]);
});

test('createPage terminates the packet with a segment shorter than 255 bytes', () => {
  for (const [length, segments] of [
    [0, [0]],
    [1, [1]],
    [254, [254]],
    [255, [255, 0]],
    [600, [255, 255, 90]]
  ] as const) {
    const [page] = buildPages([{ serial: 1, granulePosition: 0n, payload: new Uint8Array(length) }]);
    assert.deepEqual([...page!.subarray(27, 27 + page![26]!)], segments);
    assert.equal(page!.length, 27 + segments.length + length);
  }
});

test('MixedProcessor finalizes only real cached timeline content', async () => {
  const processor = new MixedProcessor({ reader: null!, fileHandle: null!, format: 'wav' }) as any;
  const blocks: number[] = [];
  processor.enqueueSample = async (_left: Float32Array, _right: Float32Array, start: number) => blocks.push(start);
  processor.mixCache = [{ left: new Float32Array(960).fill(0.25), right: new Float32Array(960).fill(0.25), length: 960, granulePosition: 0 }];

  await processor.processMix(true);

  assert.deepEqual(blocks, [0]);
});

test('MixedProcessor normalizes simultaneous inputs like FFmpeg amix defaults', async () => {
  const processor = new MixedProcessor({ reader: null!, fileHandle: null!, format: 'wav' }) as any;
  let left: Float32Array | undefined;
  processor.enqueueSample = async (outputLeft: Float32Array) => {
    left = outputLeft;
  };
  processor.mixCache = [
    { left: new Float32Array(960).fill(0.8), right: new Float32Array(960).fill(0.8), length: 960, granulePosition: 0 },
    { left: new Float32Array(960).fill(0.8), right: new Float32Array(960).fill(0.8), length: 960, granulePosition: 0 }
  ];

  await processor.processMix(true);

  assert.ok(Math.abs(left![0]! - 0.8) < 1e-6);
});

test('MixedProcessor normalizes against silent active timeline input', async () => {
  const processor = new MixedProcessor({ reader: null!, fileHandle: null!, format: 'wav' }) as any;
  let left: Float32Array | undefined;
  processor.enqueueSample = async (outputLeft: Float32Array) => {
    left = outputLeft;
  };
  processor.mixCache = [
    { left: new Float32Array(960).fill(0.8), right: new Float32Array(960).fill(0.8), length: 960, granulePosition: 0 },
    { left: new Float32Array(960), right: new Float32Array(960), length: 960, granulePosition: 0 }
  ];

  await processor.processMix(true);

  assert.ok(Math.abs(left![0]! - 0.4) < 1e-6);
});

test('MixedProcessor retains inserted silence packets as active mix timeline', async () => {
  const processor = new MixedProcessor({ reader: null!, fileHandle: null!, format: 'wav' }) as any;
  let task: Promise<void> | undefined;
  processor.decodingQueue = { add: (run: () => Promise<void>) => (task = run()) };
  processor.processMix = async () => {};

  processor.enqueueCorrectedPackets(1, 'opus', [
    { kind: 'silence', payload: new Uint8Array(0), logicalGranulePosition: 0n, granulePosition: 0n, durationSamples: 960n }
  ]);
  await task;

  assert.equal(processor.mixCache.length, 1);
  assert.equal(processor.mixCache[0]!.granulePosition, 0);
  assert.equal(processor.mixCache[0]!.length, 960);
});

test('MixedProcessor preserves audio beginning inside a final mix block', async () => {
  const processor = new MixedProcessor({ reader: null!, fileHandle: null!, format: 'wav' }) as any;
  const blocks: Float32Array[] = [];
  processor.enqueueSample = async (left: Float32Array) => blocks.push(left);
  processor.mixCache = [{ left: new Float32Array(960).fill(0.5), right: new Float32Array(960).fill(0.5), length: 960, granulePosition: 1_440 }];

  await processor.processMix(true);

  assert.equal(blocks[1]?.[480], 0.5);
  assert.equal(blocks[2]?.[0], 0.5);
});

test('processors retain parser worker errors, wake processing, and cancel input', async () => {
  for (const processor of [
    new MinizelProcessor({ reader: null!, directoryHandle: null!, format: 'ogg' }),
    new MixedProcessor({ reader: null!, fileHandle: null!, format: 'wav' })
  ] as any[]) {
    let cancelledWith: Error | undefined;
    let workerWoken = false;
    processor.reader = {
      cancel: async (reason: Error) => {
        cancelledWith = reason;
      }
    };
    processor._workerDone = () => (workerWoken = true);

    processor.failWorker('bad page');
    await Promise.resolve();

    assert.match(processor.failure.message, /bad page/);
    assert.equal(cancelledWith, processor.failure);
    assert.equal(workerWoken, true);
  }
});

test('processors fail when handling a worker message errors', () => {
  const error = new Error('bad correction');
  for (const processor of [
    new MinizelProcessor({ reader: { cancel: async () => {} } as any, directoryHandle: null!, format: 'ogg' }),
    new MixedProcessor({ reader: { cancel: async () => {} } as any, fileHandle: null!, format: 'wav' })
  ] as any[]) {
    processor.craigState.acceptPage = () => {
      throw error;
    };
    processor.onWorkerMessage(pagesMessage({ serial: 1, granulePosition: 0n, payload: SILENT_OPUS }));
    assert.equal(processor.failure, error);
  }
});

test('MinizelProcessor finalizes outputs created while queued writes drain', async () => {
  const processor = new MinizelProcessor({ reader: null!, directoryHandle: null!, format: 'ogg' }) as any;
  let closed = false;
  processor.queues.set(4, {
    done: async () => {
      processor.writers.set(4, { close: async () => (closed = true) });
    }
  });

  await processor.finalizeOutputs();

  assert.equal(closed, true);
});

test('processors fail and stop reading when a queued write errors', async () => {
  const quotaError = new DOMException('Out of space', 'QuotaExceededError');
  const processor = new MinizelProcessor({ reader: null!, directoryHandle: null!, format: 'ogg' }) as any;
  let cancelledWith: Error | undefined;
  let woken = false;
  processor.reader = { cancel: async (reason: Error) => (cancelledWith = reason) };
  processor.readerPausedResolve = () => (woken = true);
  processor.ensureWriter = async () => {
    throw quotaError;
  };

  processor.writePage(1, { version: 0, headerType: 0, granulePosition: 0n, bitstreamSerialNumber: 1, pageSequenceNumber: 0, payload: SILENT_OPUS });

  await assert.rejects(processor.finalizeOutputs(), quotaError);
  assert.equal(cancelledWith, quotaError);
  assert.equal(woken, true);
});

test('crc32 matches known values and can be continued', () => {
  const data = text.encode('123456789');
  assert.equal(crc32(data), 0xcbf43926);
  assert.equal(crc32(new Uint8Array(0)), 0);
  assert.equal(crc32(data.subarray(3), crc32(data.subarray(0, 3))), 0xcbf43926);
});

test('createZip stores entries uncompressed with their offsets', async () => {
  const files = ['first', 'second file'].map((content, i) => ({ name: `${i + 1}.txt`, data: new Blob([content]), crc: crc32(text.encode(content)) }));
  const bytes = new Uint8Array(await createZip(files).arrayBuffer());
  const view = new DataView(bytes.buffer);

  const end = bytes.length - 22;
  assert.equal(view.getUint32(end, true), 0x06054b50);
  assert.equal(view.getUint16(end + 10, true), 2);

  let central = view.getUint32(end + 16, true);
  for (const file of files) {
    assert.equal(view.getUint32(central, true), 0x02014b50);
    assert.equal(view.getUint32(central + 16, true), file.crc);
    const local = view.getUint32(central + 42, true);
    assert.equal(view.getUint32(local, true), 0x04034b50);
    const dataStart = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    assert.deepEqual(bytes.slice(dataStart, dataStart + file.data.size), new Uint8Array(await file.data.arrayBuffer()));
    central += 46 + view.getUint16(central + 28, true) + view.getUint16(central + 30, true);
  }
  assert.equal(central, end);
});

test('OggPageParser finds the same pages however the data is chunked', () => {
  const pages = Array.from({ length: 20 }, (_, i) =>
    createPage({
      version: 0,
      headerType: 0,
      granulePosition: BigInt(i * 960),
      bitstreamSerialNumber: 1,
      pageSequenceNumber: i,
      payload: new Uint8Array(i * 30).fill(i)
    })
  );
  const junk = text.encode('Ogjunk');
  const data = new Uint8Array(Buffer.concat([junk, ...pages.slice(0, 10), junk, ...pages.slice(10)]));

  for (const size of [1, 3, 7, 100, 1000, data.length]) {
    const parser = new OggPageParser();
    const found: Uint8Array[] = [];
    let consumed = 0;
    for (let i = 0; i < data.length; i += size) consumed += parser.push(data.subarray(i, i + size), (page) => found.push(page));
    assert.deepEqual(
      found.map((p) => [...p]),
      pages.map((p) => [...p]),
      `chunk size ${size}`
    );
    assert.equal(consumed, data.length);
  }
});

test('OggPageParser handles large chunks in linear time', () => {
  const page = createPage({
    version: 0,
    headerType: 0,
    granulePosition: 0n,
    bitstreamSerialNumber: 1,
    pageSequenceNumber: 0,
    payload: new Uint8Array(200)
  });
  const count = 200_000;
  const data = new Uint8Array(page.length * count);
  for (let i = 0; i < count; i++) data.set(page, i * page.length);

  let found = 0;
  const start = performance.now();
  new OggPageParser().push(data, () => found++);
  assert.equal(found, count);
  // Takes well under a second, but many minutes if the buffer is copied for every page
  assert.ok(performance.now() - start < 10_000);
});

test('MixedProcessor counts audio waiting to be encoded and resumes once it drains', async () => {
  const processor = new MixedProcessor({ reader: null!, fileHandle: null!, format: 'wav' }) as any;
  let finishEncode = () => {};
  processor.mbSampleSource = { add: () => new Promise<void>((resolve) => (finishEncode = resolve)) };
  let resumed = false;
  processor.readerPaused = true;
  processor.readerPausedResolve = () => (resumed = true);
  processor.unparsedBytes = 1_000;

  processor.enqueueSample(new Float32Array(960), new Float32Array(960), 0);
  assert.equal(processor.estimatedQueuedBytes(), 960 * 2 * 4);
  assert.equal(processor.heldBytes(), 960 * 2 * 4 + 1_000);
  assert.equal(resumed, false);

  finishEncode();
  await new Promise((resolve) => setTimeout(resolve));
  assert.equal(processor.estimatedQueuedBytes(), 0);
  assert.equal(processor.heldBytes(), 1_000);
  assert.equal(resumed, true);
});

test('processors discard partial files when their output is closed after failing', async () => {
  for (const failed of [false, true]) {
    const calls: string[] = [];
    const writer = { write: async () => {}, close: async () => calls.push('close'), abort: async () => calls.push('abort') };
    const multi = new MinizelProcessor({ reader: { cancel: async () => {} } as any, directoryHandle: null!, format: 'wav' }) as any;
    const mixed = new MixedProcessor({ reader: { cancel: async () => {} } as any, fileHandle: null!, format: 'wav' }) as any;
    const targets = [await multi.fileHandleToStreamTarget({ createWritable: async () => writer }), await mixed.createStreamTarget(writer)];
    if (failed) for (const processor of [multi, mixed]) processor.abort();
    for (const target of targets) await target._writable.close();
    assert.deepEqual(calls, failed ? ['abort', 'abort'] : ['close', 'close']);
  }
});

test('MinizelProcessor writes every corrected page of interleaved tracks', async () => {
  const tracks = [1, 2, 3];
  const input: TestPage[] = tracks.map((serial) => ({ serial, granulePosition: 0n, payload: opusHeader() }));
  // The first track is large enough for multiple writes, and the last has a gap
  for (let i = 0; i < 6_000; i++) {
    for (const serial of tracks) {
      if (serial === 3 && i > 10 && i < 5_000) continue;
      const payload = new Uint8Array(serial === 1 ? 255 : 1 + (i % 40)).fill(i);
      payload[0] = 0xf8;
      input.push({ serial, granulePosition: BigInt(i + 1) * 960n, payload });
    }
  }

  // Slow writes, so that pages come in while others are still waiting
  const storage = memoryDirectory({ write: () => new Promise((resolve) => setTimeout(resolve, 5)) });
  const { processor, files } = await exportTracks(new Uint8Array(Buffer.concat(buildPages(input))), 'ogg', { storage });

  for (const serial of tracks) {
    const corrector = new CraigTrackCorrector({ type: 'opus' });
    const packets = input.filter((page) => page.serial === serial && page.granulePosition > 0n);
    const corrected = packets.flatMap(({ granulePosition, payload }) =>
      corrector.acceptPacket({ granulePosition: granulePosition - 960n, payload, framesInPacket: 1, frameSize: 960 })
    );
    const expected = buildPages(
      [
        { serial, granulePosition: 0n, payload: opusHeader() },
        ...[...corrected, ...corrector.finish()].map(({ kind, granulePosition, payload }) => ({
          serial,
          granulePosition,
          payload: kind === 'silence' ? SILENT_OPUS : payload
        }))
      ],
      // Continues from the sequence number of the header
      serial - 1
    );
    assert.equal(Buffer.compare(files.get(`${serial}`)!, Buffer.concat(expected)), 0, `track ${serial}`);
    assert.equal(processor.bytesWritten.get(serial), files.get(`${serial}`)!.length);
  }
  assert.equal(processor.totalQueuedBytes(), 0);
  assert.ok(processor.getTrackStats().every((track) => track.queuedBytes === 0));
});

test('MinizelProcessor pauses downloading while writes are slow and leaves nothing behind when cancelled', async () => {
  const input: TestPage[] = [{ serial: 1, granulePosition: 0n, payload: opusHeader() }];
  for (let i = 0; i < 1_000; i++) input.push({ serial: 1, granulePosition: BigInt(i + 1) * 960n, payload: new Uint8Array(50_000).fill(0xf8) });
  const data = new Uint8Array(Buffer.concat(buildPages(input)));

  let releaseWrites = () => {};
  const blocked = new Promise<void>((resolve) => (releaseWrites = resolve));
  const storage = memoryDirectory({ write: () => blocked });
  let downloaded = 0;
  let processor: MinizelProcessor | undefined;
  const running = exportTracks(data, 'ogg', {
    chunkSize: 1_000_000,
    storage,
    onProgress: (current) => {
      processor = current;
      downloaded = current.downloadedBytes;
    }
  });
  const cancelled = assert.rejects(running, { name: 'AbortError' });

  // Wait for it to stop downloading
  for (let previous = -1; downloaded === 0 || downloaded !== previous;) {
    previous = downloaded;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(downloaded > HIGH_WATERMARK && downloaded < HIGH_WATERMARK + 3_000_000, `downloaded ${downloaded}`);
  assert.equal(storage.openFiles(), 1);

  processor!.abort();
  releaseWrites();
  await cancelled;
  await processor!.cleanup();
  assert.equal(storage.files.size, 0);
  assert.equal(storage.openFiles(), 0);
  assert.equal(ParserWorker.active, 0);
});

test('MixedProcessor mixes long silences without holding them in memory', { timeout: 20_000 }, async () => {
  const minutes = 3;
  const pages: TestPage[] = [{ serial: 1, granulePosition: 0n, payload: opusHeader() }];
  for (const start of [1, minutes * 60 * 50]) {
    for (let i = 0; i < 50; i++) pages.push({ serial: 1, granulePosition: BigInt(start + i) * 960n, payload: voicePacket() });
  }

  let held = 0;
  const mix = await mixTracks(pages, undefined, (processor) => (held = Math.max(held, processor.heldBytes())));

  assert.equal(mix.length, (minutes * 60 * 50 + 49) * 960);
  assert.ok(mix.subarray(-50 * 960).some((sample) => Math.abs(sample) > 0.01));
  assert.ok(held < HIGH_WATERMARK, `held ${held}`);
});

test('MinizelProcessor keeps downloading when many tracks have partly filled chunks', { timeout: 20_000 }, async () => {
  // Together these are over the low watermark, but none of them are enough for a write
  const input: TestPage[] = [];
  for (let serial = 1; serial <= 160; serial++) input.push({ serial, granulePosition: 0n, payload: opusHeader() });
  for (let i = 1; i <= 300; i++) {
    for (let serial = 1; serial <= 160; serial++) {
      input.push({ serial, granulePosition: BigInt(i) * 960n, payload: new Uint8Array(1_000).fill(0xf8) });
    }
  }
  const { processor, files } = await exportTracks(new Uint8Array(Buffer.concat(buildPages(input))), 'ogg', { chunkSize: 32_000_000 });

  assert.equal(files.size, 160);
  assert.ok([...files.values()].every((file) => file.length > 300_000));
  assert.equal(processor.totalQueuedBytes(), 0);
});

test('MixedProcessor keeps the end of what a track says before others talk', async () => {
  const pages: TestPage[] = [1, 2].map((serial) => ({ serial, granulePosition: 0n, payload: opusHeader() }));
  for (let i = 1; i <= 1_000; i++) {
    // Taking turns, 5 seconds each
    const serial = Math.floor((i - 1) / 250) % 2 === 0 ? 1 : 2;
    pages.push({ serial, granulePosition: BigInt(i) * 960n, payload: voicePacket() });
  }

  const mix = await mixTracks(pages);

  assert.equal(mix.length, 1_000 * 960);
  for (let i = 0; i < 1_000; i++) {
    const packet = mix.subarray(i * 960, (i + 1) * 960);
    assert.ok(
      packet.some((sample) => Math.abs(sample) > 0.01),
      `packet ${i} is silent`
    );
  }
});

test('MixedProcessor decodes simultaneous tracks separately', async () => {
  const pages: TestPage[] = [1, 2].map((serial) => ({ serial, granulePosition: 0n, payload: opusHeader() }));
  for (let i = 1; i <= 100; i++) {
    pages.push({ serial: 1, granulePosition: BigInt(i) * 960n, payload: voicePacket(73) });
    pages.push({ serial: 2, granulePosition: BigInt(i) * 960n, payload: voicePacket(101) });
  }

  const mix = await mixTracks(pages);
  const first = await mixTracks(pages, new Set([2]));
  const second = await mixTracks(pages, new Set([1]));

  assert.ok(first.some((sample) => Math.abs(sample) > 0.01) && second.some((sample) => Math.abs(sample) > 0.01));
  const error = mix.reduce((max, sample, i) => Math.max(max, Math.abs(sample - (first[i]! + second[i]!) / 2)), 0);
  assert.ok(error < 1e-6, `differs by ${error}`);
  assert.equal(ParserWorker.active, 0);
});

test('MinizelProcessor leaves a gap of silence for packets that cannot be decoded', async () => {
  // The corrupt packet has 2 frames of the same size, but an odd amount of bytes for them
  const voice = voicePacket(73);
  const corrupt = new Uint8Array([0xf9, 1, 2, 3]);
  const frames = [voice, voice, corrupt, voice, SILENT_OPUS, corrupt, corrupt, voice];

  const decoder = new OpusDecoderWebWorker({ forceStereo: true, sampleRate: 48_000 });
  await decoder.ready;
  const expected: number[] = [];
  for (const frame of frames) {
    const { channelData, samplesDecoded } = await decoder.decodeFrame(frame);
    const length = frame === corrupt ? 1_920 : 960;
    assert.equal(samplesDecoded, frame === corrupt ? 0 : 960);
    for (let i = 0; i < length; i++) expected.push(channelData[0]![i] ?? 0, channelData[1]![i] ?? 0);
  }
  await decoder.free();
  assert.ok(expected.some((sample) => Math.abs(sample) > 0.01));

  let position = 960n;
  const pages: TestPage[] = [{ serial: 1, granulePosition: 0n, payload: opusHeader() }];
  for (const payload of frames) {
    pages.push({ serial: 1, granulePosition: position, payload });
    position += payload === corrupt ? 1_920n : 960n;
  }
  const { files } = await exportTracks(new Uint8Array(Buffer.concat(buildPages(pages))), 'wav');

  const wav = files.get('1')!;
  const bytes = expected.length * 4;
  assert.equal(Buffer.compare(wav.subarray(wav.length - bytes), new Uint8Array(new Float32Array(expected).buffer)), 0);
});

for (const sampleRate of [48_000, 44_100]) {
  test(`processors keep every ${sampleRate} Hz FLAC frame in place`, async () => {
    // Every frame has its own volume, with a second of silence halfway
    const samples = Array.from({ length: 80 }, (_, i) => (i < 15 ? i + 1 : i < 65 ? 0 : i - 49) * 512);
    const pages: TestPage[] = [flacHeader(sampleRate), new Uint8Array([...FLAC_TAGS_MAGIC, ...text.encode('ennuicastr')])].map((payload) => ({
      serial: 1,
      granulePosition: 0n,
      payload
    }));
    for (const [i, sample] of samples.entries()) {
      if (sample) pages.push({ serial: 1, granulePosition: BigInt(i + 1) * 960n, payload: flacFrame(pages.length - 2, sample, sampleRate) });
    }

    const { files } = await exportTracks(new Uint8Array(Buffer.concat(buildPages(pages))), 'wav');
    const wav = Buffer.from(files.get('1')!);
    const track = new Float32Array(new Uint8Array(wav.subarray(wav.indexOf('data') + 8)).buffer);
    const outputs = [
      { name: 'left', audio: track.filter((_, i) => i % 2 === 0), length: sampleRate / 50, sign: 1 },
      { name: 'right', audio: track.filter((_, i) => i % 2 === 1), length: sampleRate / 50, sign: -1 },
      // Mixes are always 48 kHz
      { name: 'mix', audio: await mixTracks(pages), length: 960, sign: 1 }
    ];
    for (const { name, audio, length, sign } of outputs) {
      assert.equal(audio.length, samples.length * length, name);
      for (const [i, sample] of samples.entries()) {
        const frame = audio.subarray(i * length, (i + 1) * length);
        assert.ok(
          frame.every((value) => Math.abs(value - (sign * sample) / 32_768) < 1e-4),
          `${name}: frame ${i} is ${frame[0]! * 32_768} instead of ${sign * sample}`
        );
      }
    }
  });
}
