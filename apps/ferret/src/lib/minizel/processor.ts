import { newQueue, type Queue } from '@henrygd/queue';
import { FLACDecoderWebWorker } from '@wasm-audio-decoders/flac';
import {
  AdtsOutputFormat,
  AudioSample,
  AudioSampleSource,
  canEncodeAudio,
  FlacOutputFormat,
  Output,
  QUALITY_HIGH,
  StreamTarget,
  type StreamTargetChunk,
  WavOutputFormat
} from 'mediabunny';
import { OpusDecoderWebWorker } from 'opus-decoder';

import { type CorrectedCraigPacket, type CraigAudioType, CraigOggState, CraigTrackCorrector, normalizeAudioToStereo } from './craig';
import { getPageSize, type OggPageData, readPages, type ReceivedPage, writePage } from './ogg';
import type { WorkerMessage } from './oggParser.worker';
import {
  bytesEqual,
  CHUNK_SIZE,
  concatUint8Arrays,
  HIGH_WATERMARK,
  LOW_WATERMARK,
  MAX_BATCH_PACKETS,
  type MinizelFormat,
  OPUS_TAGS,
  opusTagsAreIncorrect,
  SILENT_FLAC_44K,
  SILENT_FLAC_48K,
  SILENT_OPUS,
  splitChunk
} from './util';

export interface MinizelProcessorOptions {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  directoryHandle: FileSystemDirectoryHandle;
  format: MinizelFormat;
  excludedTracks?: Set<number>;
  onFileName?: (serial: number) => string;
  onTrackDiscovered?: (serial: number, type: 'opus' | 'flac') => void;
  onProgress?: () => void;
}

export interface TrackStats {
  serial: number;
  type: 'opus' | 'flac';
  bytesWritten: number;
  queuedBytes: number;
  queueSize: number;
  position: number; // in samples
  sampleRate: number;
  positionSeconds: number;
}

type WriterCache = { view: DataView<ArrayBuffer>; length: number };

/** Silence when there is no frame */
type PendingPacket = { position: number; frame?: Uint8Array };

type DecodedAudio = { channelData: Float32Array[]; sampleRate: number };

export class MinizelProcessor {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private format: MinizelFormat;
  private excludedTracks: Set<number>;
  private readerPaused = false;
  private readerPausedResolve: (() => void) | null = null;
  private _workerDone: (() => void) | null = null;
  private failure: Error | null = null;
  private running: Promise<void> | null = null;

  // File system
  private directoryHandle: FileSystemDirectoryHandle;
  private createdFiles = new Set<string>();
  private writers = new Map<number, FileSystemWritableFileStream>();
  /** Pages waiting to be written, collected into chunks */
  private writerCache = new Map<number, WriterCache>();

  // Stream state
  private streamTypes = new Map<number, 'opus' | 'flac'>();
  private streamFlacRates = new Map<number, number>();
  private craigState = new CraigOggState();
  private correctors = new Map<number, CraigTrackCorrector>();
  private positions = new Map<number, bigint>();
  private lastSequenceNo = new Map<number, number>();

  // Stats
  outstandingNetworkBytes = 0;
  /** What's left of the last downloaded chunk, waiting to be sent to the parser */
  private unparsedBytes = 0;
  downloadedBytes = 0;
  bytesWritten = new Map<number, number>();
  private queuedBytes = new Map<number, number>();
  /** Sum of queuedBytes, it's read too often to add them up every time */
  private totalQueued = 0;
  /** The part of it in chunks that aren't full yet, which stays until there are more pages */
  private cachedBytes = 0;

  // Decoders
  private opusDecoders = new Map<number, OpusDecoderWebWorker<48000>>();
  private flacDecoders = new Map<number, FLACDecoderWebWorker>();
  private silentAudioBuffer: Float32Array[] | null = null;
  private silentAudioBuffer44k: Float32Array[] | null = null;

  // MediaBunny outputs
  private mbOutputs = new Map<number, Output>();
  private mbSampleSources = new Map<number, AudioSampleSource>();
  private queues = new Map<number, Queue>();
  private pendingPackets = new Map<number, PendingPacket[]>();

  // Callbacks
  onFileName?: (serial: number) => string;
  onTrackDiscovered?: (serial: number, type: 'opus' | 'flac') => void;
  onProgress?: () => void;

  constructor(options: MinizelProcessorOptions) {
    this.reader = options.reader;
    this.directoryHandle = options.directoryHandle;
    this.format = options.format;
    this.excludedTracks = options.excludedTracks ?? new Set();
    this.onFileName = options.onFileName;
    this.onTrackDiscovered = options.onTrackDiscovered;
    this.onProgress = options.onProgress;
  }

  /** Check if a track is excluded */
  isTrackExcluded(serial: number): boolean {
    return this.excludedTracks.has(serial);
  }

  /** Get total bytes queued in memory */
  totalQueuedBytes(): number {
    return this.outstandingNetworkBytes + this.totalQueued;
  }

  /** Bytes that get processed without downloading more. Pausing for the others would wait forever. */
  private drainableBytes(): number {
    return this.totalQueuedBytes() - this.cachedBytes;
  }

  /** Get all bytes held in memory. Unlike totalQueuedBytes, this has the bytes that can't be processed until there's room for them. */
  heldBytes(): number {
    return this.unparsedBytes + this.totalQueuedBytes();
  }

  /** Get stats for all tracks */
  getTrackStats(): TrackStats[] {
    const stats: TrackStats[] = [];
    for (const [serial, type] of this.streamTypes) {
      const sampleRate = type === 'flac' ? (this.streamFlacRates.get(serial) ?? 48_000) : 48_000;
      const position = Number(this.positions.get(serial) ?? 0n);
      stats.push({
        serial,
        type,
        bytesWritten: this.bytesWritten.get(serial) ?? 0,
        queuedBytes: this.queuedBytes.get(serial) ?? 0,
        queueSize: this.pendingPackets.get(serial)?.length ?? 0,
        position,
        sampleRate,
        positionSeconds: position / sampleRate
      });
    }
    return stats.sort((a, b) => a.serial - b.serial);
  }

  /** Abort processing and clean up created files */
  abort(): void {
    this.fail(new DOMException('Processing was cancelled', 'AbortError'));
  }

  /** Wait for processing to stop and remove the files that it created */
  async cleanup(): Promise<void> {
    await this.running?.catch(() => {});

    for (const fileName of this.createdFiles) {
      try {
        await this.directoryHandle.removeEntry(fileName);
      } catch {}
    }
  }

  private getNextSequenceNumber(streamNo: number): number {
    if (!this.lastSequenceNo.has(streamNo)) {
      this.lastSequenceNo.set(streamNo, 0);
      return 0;
    }
    const next = (this.lastSequenceNo.get(streamNo) ?? 0) + 1;
    this.lastSequenceNo.set(streamNo, next);
    return next;
  }

  private checkResume(): void {
    if (this.readerPaused && this.drainableBytes() <= LOW_WATERMARK) {
      this.readerPaused = false;
      if (this.readerPausedResolve) {
        const r = this.readerPausedResolve;
        this.readerPausedResolve = null;
        r();
      }
    }
  }

  private async fileHandleToStreamTarget(handle: FileSystemFileHandle, onWrite?: (pos: number, dataLength: number) => void): Promise<StreamTarget> {
    const writer = await handle.createWritable();
    const writable = new WritableStream({
      async write(chunk: StreamTargetChunk) {
        await writer.write({ type: 'write', position: chunk.position, data: chunk.data as BufferSource });
        onWrite?.(chunk.position, chunk.data.byteLength);
      },
      // Mediabunny also closes the stream when cancelling, which would save the partial file
      close: async () => {
        await (this.failure ? writer.abort() : writer.close());
      },
      async abort() {
        await writer.abort();
      }
    });
    return new StreamTarget(writable, { chunked: true, chunkSize: CHUNK_SIZE });
  }

  /** Get a function that decodes the next frame of a track. Frames are decoded in the order of the calls, without having to wait for each one. */
  private async getDecoder(serial: number, type: CraigAudioType): Promise<(frame: Uint8Array) => Promise<DecodedAudio>> {
    if (type === 'opus') {
      let decoder = this.opusDecoders.get(serial);
      if (!decoder) {
        decoder = new OpusDecoderWebWorker({ forceStereo: true, sampleRate: 48_000 });
        this.opusDecoders.set(serial, decoder);
        await decoder.ready;
      }
      return (frame) => decoder.decodeFrame(frame);
    }

    let decoder = this.flacDecoders.get(serial);
    if (!decoder) {
      decoder = new FLACDecoderWebWorker();
      this.flacDecoders.set(serial, decoder);
      await decoder.ready;
    }
    // decode() would hold back every frame until the next one
    return (frame) => decoder.decodeFrames([frame]);
  }

  /** Queue a write, failing the whole process if it errors (i.e. when running out of space) */
  private enqueue(queue: Queue, task: () => Promise<void>): void {
    queue
      .add(async () => {
        if (!this.failure) await task();
      })
      .catch((e) => this.fail(e));
  }

  private writePacket(serial: number, position: bigint, frame?: Uint8Array): void {
    if (frame) this.addQueuedBytes(serial, frame.byteLength);

    const packet = { position: Number(position), frame };
    const pending = this.pendingPackets.get(serial);
    if (pending) {
      pending.push(packet);
      return;
    }

    // Packets that come in before this gets to run are processed along with it
    this.pendingPackets.set(serial, [packet]);
    let queue = this.queues.get(serial);
    if (!queue) this.queues.set(serial, (queue = newQueue(1)));
    this.enqueue(queue, async () => {
      const packets = this.pendingPackets.get(serial)!;
      this.pendingPackets.delete(serial);
      await this.ensureWriter(serial);
      for (let i = 0; i < packets.length && !this.failure; i += MAX_BATCH_PACKETS) {
        const batch = packets.slice(i, i + MAX_BATCH_PACKETS);
        try {
          await this.encodePackets(serial, batch);
        } finally {
          this.addQueuedBytes(serial, -batch.reduce((bytes, { frame }) => bytes + (frame?.byteLength ?? 0), 0));
          this.checkResume();
          this.onProgress?.();
        }
      }
    });
  }

  private async encodePackets(serial: number, packets: PendingPacket[]): Promise<void> {
    const decode = packets.some(({ frame }) => frame) ? await this.getDecoder(serial, this.streamTypes.get(serial)!) : null;
    const flacRate = this.streamFlacRates.get(serial) ?? 48_000;
    const silence = { channelData: flacRate === 44_100 ? this.silentAudioBuffer44k! : this.silentAudioBuffer!, sampleRate: flacRate };
    const decoded = await Promise.all(
      packets.map(({ frame }) =>
        frame
          ? decode!(frame).catch((e) => {
              console.warn(`[Minizel] Skipping undecodable packet in track ${serial}`, e);
              return null;
            })
          : silence
      )
    );

    let run: { position: number; length: number; sampleRate: number; parts: Float32Array[][] } | null = null;
    for (const [i, audio] of decoded.entries()) {
      const length = audio?.channelData[0]?.length;
      if (!audio || !length) continue;

      // Mediabunny fills gaps between samples with silence, so only merge audio without any (i.e. from a packet that couldn't be decoded).
      // Native AAC encoders may depend on how the audio is split.
      const { position } = packets[i]!;
      const continues = run && run.position + run.length === position && run.sampleRate === audio.sampleRate;
      if (!run || !continues || this.format === 'aac') {
        if (run) await this.encodeAudio(serial, run);
        run = { position, length: 0, sampleRate: audio.sampleRate, parts: [] };
      }
      run.parts.push(normalizeAudioToStereo(audio.channelData));
      run.length += length;
    }
    if (run) await this.encodeAudio(serial, run);
  }

  private async encodeAudio(serial: number, audio: { position: number; length: number; sampleRate: number; parts: Float32Array[][] }): Promise<void> {
    const { position, length, sampleRate, parts } = audio;
    const data = new Float32Array(length * 2);
    let offset = 0;
    for (const [left, right] of parts) {
      data.set(left!, offset);
      data.set(right!, length + offset);
      offset += left!.length;
    }

    const sample = new AudioSample({ data, format: 'f32-planar', numberOfChannels: 2, sampleRate, timestamp: position / sampleRate });
    try {
      await this.mbSampleSources.get(serial)!.add(sample);
    } finally {
      // CRITICAL: Always close sample to free memory
      sample.close();
    }
  }

  private addQueuedBytes(serial: number, bytes: number): void {
    this.queuedBytes.set(serial, (this.queuedBytes.get(serial) ?? 0) + bytes);
    this.totalQueued += bytes;
  }

  private writePage(serial: number, page: OggPageData): void {
    let queue = this.queues.get(serial);
    if (!queue) {
      queue = newQueue(1);
      this.queues.set(serial, queue);
      this.enqueue(queue, () => this.ensureWriter(serial));
    }

    const size = getPageSize(page.payload.length);
    const full = this.writerCache.get(serial);
    if (full && full.length + size > full.view.byteLength) {
      this.writerCache.delete(serial);
      this.cachedBytes -= full.length;
      this.enqueue(queue, () => this.writeCache(serial, full));
    }

    let cache = this.writerCache.get(serial);
    if (!cache) {
      cache = { view: new DataView(new ArrayBuffer(Math.max(CHUNK_SIZE, size))), length: 0 };
      this.writerCache.set(serial, cache);
    }
    writePage(cache.view, cache.length, page);
    cache.length += size;
    this.cachedBytes += size;
    this.addQueuedBytes(serial, size);
  }

  private async writeCache(serial: number, cache: WriterCache): Promise<void> {
    try {
      await this.writers.get(serial)!.write(new Uint8Array(cache.view.buffer, 0, cache.length));
      this.bytesWritten.set(serial, (this.bytesWritten.get(serial) ?? 0) + cache.length);
    } finally {
      this.addQueuedBytes(serial, -cache.length);
      this.checkResume();
      this.onProgress?.();
    }
  }

  private async ensureWriter(serial: number): Promise<void> {
    // Fast path if already created
    if (this.writers.has(serial) || this.mbSampleSources.has(serial)) return;

    const fname = this.onFileName?.(serial) ?? `track-${serial}.${this.format}`;
    // Keep track of new files, so that cleaning up doesn't remove files from a previous download
    const exists = await this.directoryHandle.getFileHandle(fname).then(
      () => true,
      () => false
    );
    const fileHandle = await this.directoryHandle.getFileHandle(fname, { create: true });
    if (!exists) this.createdFiles.add(fname);

    if (this.format === 'ogg') {
      const ws = await fileHandle.createWritable();
      this.writers.set(serial, ws);
      if (!this.lastSequenceNo.has(serial)) this.lastSequenceNo.set(serial, 0);
    } else {
      const output = new Output({
        format:
          this.format === 'aac' ? new AdtsOutputFormat() : this.format === 'flac' ? new FlacOutputFormat() : new WavOutputFormat({ large: true }),
        target: await this.fileHandleToStreamTarget(fileHandle, (pos, len) =>
          this.bytesWritten.set(serial, Math.max(this.bytesWritten.get(serial) ?? 0, pos + len))
        )
      });
      const audioSource = new AudioSampleSource({
        codec: this.format === 'wav' ? 'pcm-f32' : this.format,
        bitrate: QUALITY_HIGH
      });
      output.addAudioTrack(audioSource);
      this.mbOutputs.set(serial, output);
      this.mbSampleSources.set(serial, audioSource);
      await output.start();
    }
  }

  private writeCorrectedPackets(serial: number, type: CraigAudioType, flacRate: number, outputs: CorrectedCraigPacket[]): void {
    for (const output of outputs) {
      const payload =
        output.kind === 'silence' ? (type === 'opus' ? SILENT_OPUS : flacRate === 44_100 ? SILENT_FLAC_44K : SILENT_FLAC_48K) : output.payload;

      if (this.format === 'ogg') {
        this.writePage(serial, {
          version: 0,
          headerType: 0,
          granulePosition: output.granulePosition,
          bitstreamSerialNumber: serial,
          pageSequenceNumber: this.getNextSequenceNumber(serial),
          payload
        });
      } else {
        this.writePacket(serial, output.granulePosition, output.kind === 'silence' ? undefined : payload);
      }
    }
  }

  /** Stop everything with an error, only the first one is kept */
  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    this._workerDone?.();
    this.reader.cancel(error).catch(() => {});
    this.readerPausedResolve?.();
    this.readerPausedResolve = null;
  }

  private throwIfFailed(): void {
    if (this.failure) throw this.failure;
  }

  private failWorker(message: string): void {
    this.fail(new Error(`Ogg parser worker failed: ${message}`));
  }

  private async finalizeOutputs(): Promise<void> {
    await Promise.all(
      Array.from(this.queues.entries()).map(async ([serial, queue]) => {
        await queue.done();
        this.throwIfFailed();
        if (this.format === 'ogg') {
          const cache = this.writerCache.get(serial);
          if (cache) await this.writeCache(serial, cache);
          await this.writers.get(serial)?.close();
          return;
        }

        this.mbSampleSources.get(serial)?.close();
        await this.mbOutputs.get(serial)?.finalize();
      })
    );
  }

  private onWorkerMessage(msg: WorkerMessage): void {
    if (this.failure) return;
    try {
      this.handleWorkerMessage(msg);
    } catch (e) {
      // Nothing else would notice errors from an event listener, and the output would be missing data
      this.fail(e as Error);
    }
  }

  private handleWorkerMessage(msg: WorkerMessage): void {
    if (msg.type === 'pages') {
      for (const page of readPages(msg.buffer, msg.pages)) {
        if (this.failure) return;
        this.acceptPage(page);
      }
      this.checkResume();
      this.onProgress?.();
    } else if (msg.type === 'consumed') {
      this.outstandingNetworkBytes = Math.max(0, this.outstandingNetworkBytes - (msg.consumed ?? 0));
      this.checkResume();
    } else if (msg.type === 'error') this.failWorker(msg.message);
    else if (msg.type === 'done') this._workerDone?.();
  }

  private acceptPage(page: ReceivedPage): void {
    const serial = page.serial;
    const event = this.craigState.acceptPage(page);
    if (!event) return;

    if (event.kind === 'meta' || event.kind === 'note') return;

    if (event.kind === 'audio-header') {
      const wasKnown = this.streamTypes.has(serial);
      this.streamTypes.set(serial, event.type);
      if (event.flacRate) this.streamFlacRates.set(serial, event.flacRate);
      if (!wasKnown) this.onTrackDiscovered?.(serial, event.type);

      if (!this.isTrackExcluded(serial)) {
        if (!this.correctors.has(serial)) {
          this.correctors.set(serial, new CraigTrackCorrector({ type: event.type, flacRate: event.flacRate }));
        }
      }

      if (this.format === 'ogg' && !this.isTrackExcluded(serial)) {
        const outPayload =
          event.type === 'opus' && bytesEqual(event.payload.subarray(0, 8), OPUS_TAGS) && opusTagsAreIncorrect(event.payload)
            ? concatUint8Arrays(event.payload, new Uint8Array([0, 0, 0, 0]))
            : event.payload;
        this.writePage(serial, {
          version: 0,
          headerType: event.headerType,
          granulePosition: 0n,
          bitstreamSerialNumber: serial,
          pageSequenceNumber: event.pageSequenceNumber,
          payload: outPayload
        });
        this.lastSequenceNo.set(serial, event.pageSequenceNumber);
      }
      return;
    }

    if (this.isTrackExcluded(serial)) return;

    const corrector = this.correctors.get(serial) ?? new CraigTrackCorrector({ type: event.type, flacRate: event.flacRate });
    this.correctors.set(serial, corrector);

    const outputs = corrector.acceptPacket({
      granulePosition: event.inputGranulePosition,
      payload: event.payload,
      framesInPacket: event.framesInPacket,
      frameSize: event.frameSize
    });
    this.writeCorrectedPackets(serial, event.type, event.flacRate, outputs);

    this.positions.set(serial, corrector.outputPosition);
  }

  start(): Promise<void> {
    this.running = this.run();
    return this.running;
  }

  private async run(): Promise<void> {
    if (this.format !== 'ogg') {
      const silenceOpusDecoder = new OpusDecoderWebWorker({ forceStereo: true, sampleRate: 48_000 });
      const silenceFlacDecoder = new FLACDecoderWebWorker();
      await Promise.all([silenceOpusDecoder.ready, silenceFlacDecoder.ready]);

      if (!this.silentAudioBuffer) {
        this.silentAudioBuffer = (await silenceOpusDecoder.decodeFrame(SILENT_OPUS)).channelData;
      }
      if (!this.silentAudioBuffer44k) {
        this.silentAudioBuffer44k = (await silenceFlacDecoder.decode(SILENT_FLAC_44K)).channelData;
      }
      await Promise.all([silenceOpusDecoder.free(), silenceFlacDecoder.free()]);

      const canDo = await canEncodeAudio(this.format === 'wav' ? 'pcm-f32' : this.format, {
        numberOfChannels: 2,
        sampleRate: 48_000
      });
      if (!canDo) throw new Error(`Browser cannot encode ${this.format} audio`);
    }

    const worker = new Worker(new URL('./oggParser.worker.ts', import.meta.url), {
      type: 'module',
      name: 'ogg-parser'
    });
    const waitForWorker = new Promise<void>((resolve) => (this._workerDone = resolve));
    worker.addEventListener('message', (ev: MessageEvent) => this.onWorkerMessage(ev.data));

    try {
      try {
        while (!this.failure) {
          const { done, value } = await this.reader.read();
          if (done) {
            this.throwIfFailed();
            worker.postMessage({ type: 'end' });
            break;
          }
          if (!value) continue;

          this.downloadedBytes += value.byteLength;
          this.unparsedBytes = value.byteLength;
          for (const chunk of splitChunk(value)) {
            this.unparsedBytes -= chunk.byteLength;
            this.outstandingNetworkBytes += chunk.byteLength;
            worker.postMessage({ type: 'chunk', chunk: chunk.buffer }, [chunk.buffer]);
            this.onProgress?.();

            // Backpressure
            if (this.drainableBytes() > HIGH_WATERMARK) {
              this.readerPaused = true;
              await new Promise<void>((resolve) => (this.readerPausedResolve = resolve));
            }
            if (this.failure) break;
          }
        }
      } finally {
        try {
          this.reader.releaseLock();
        } catch {}
      }

      this.throwIfFailed();
      await waitForWorker;
      this.throwIfFailed();
      worker.terminate();

      console.debug(`[Minizel] Worker done. Streams discovered: ${this.streamTypes.size}, Downloaded: ${this.downloadedBytes} bytes`);

      for (const [serial, corrector] of this.correctors) {
        const type = this.streamTypes.get(serial)!;
        const flacRate = this.streamFlacRates.get(serial) ?? 48_000;
        this.writeCorrectedPackets(serial, type, flacRate, corrector.finish());
        this.positions.set(serial, corrector.outputPosition);
      }

      await this.finalizeOutputs();

      console.debug(
        `[Minizel] Finalized. Tracks: ${this.streamTypes.size}, Total bytes written: ${Array.from(this.bytesWritten.values()).reduce((a, b) => a + b, 0)}`
      );

      // Check for empty output
      const totalWritten = Array.from(this.bytesWritten.values()).reduce((a, b) => a + b, 0);
      if (totalWritten === 0 && this.streamTypes.size === 0) {
        throw new Error('No audio tracks were found in the recording');
      }
    } catch (err) {
      const e = this.failure ?? (err as Error);
      this.fail(e);
      if (e.name !== 'AbortError') console.error('Processor error!', e);
      worker.terminate();
      await Promise.all(
        Array.from(this.queues.entries()).map(async ([serial, q]) => {
          q.clear();
          // An active task may still be creating the output
          await q.done();
          try {
            await this.mbOutputs.get(serial)?.cancel();
          } catch {}
        })
      );
      await Promise.all(
        Array.from(this.writers.values()).map(async (writer) => {
          try {
            await writer.abort();
          } catch {}
        })
      );
      throw e;
    } finally {
      await Promise.all([...this.opusDecoders.values()].map((decoder) => decoder.free()));
      this.opusDecoders.clear();
      await Promise.all([...this.flacDecoders.values()].map((decoder) => decoder.free()));
      this.flacDecoders.clear();
    }
  }
}
