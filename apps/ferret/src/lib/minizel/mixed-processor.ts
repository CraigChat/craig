import { newQueue } from '@henrygd/queue';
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
import { readPages, type ReceivedPage } from './ogg';
import type { WorkerMessage } from './oggParser.worker';
import { CHUNK_SIZE, HIGH_WATERMARK, LOW_WATERMARK, type MinizelFormat, MIX_BUFFER_SECONDS, MIX_STEP, SAMPLE_RATE, splitChunk } from './util';

type MixFormat = Exclude<MinizelFormat, 'ogg'>;

type MixPacket = {
  left?: Float32Array;
  right?: Float32Array;
  length: number;
  granulePosition: number;
};

export interface MixedProcessorOptions {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  fileHandle: FileSystemFileHandle;
  format: MixFormat;
  excludedTracks?: Set<number>;
  onProgress?: () => void;
}

/**
 * Resample audio buffer from one sample rate to another using linear interpolation
 */
function resampleAudioBuffer(channelData: Float32Array[], fromRate: number, toRate: number): Float32Array[] {
  if (fromRate === toRate) return channelData;
  if (channelData.length === 0 || channelData[0]!.length === 0) return channelData;
  const ratio = toRate / fromRate;
  const newLength = Math.round(channelData[0]!.length * ratio);
  return channelData.map((channel) => {
    const newChannel = new Float32Array(newLength);
    for (let i = 0; i < newLength; i++) {
      const srcIdx = i / ratio;
      const srcIdxInt = Math.floor(srcIdx);
      const frac = srcIdx - srcIdxInt;
      if (srcIdxInt + 1 < channel.length) {
        newChannel[i] = (1 - frac) * channel[srcIdxInt]! + frac * channel[srcIdxInt + 1]!;
      } else {
        newChannel[i] = channel[srcIdxInt]!;
      }
    }
    return newChannel;
  });
}

export class MixedProcessor {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private format: MixFormat;
  private fileHandle: FileSystemFileHandle;
  private excludedTracks: Set<number>;
  private readerPaused = false;
  private readerPausedResolve: (() => void) | null = null;
  private _workerDone: (() => void) | null = null;
  private failure: Error | null = null;
  private running: Promise<void> | null = null;

  // Stream state
  private streamTypes = new Map<number, 'opus' | 'flac'>();
  private streamFlacRates = new Map<number, number>();
  private craigState = new CraigOggState();
  private correctors = new Map<number, CraigTrackCorrector>();
  private streamPositions = new Map<number, bigint>();
  /** Position of the newest packet out of all tracks */
  private newestPosition = 0n;

  // Stats
  outstandingNetworkBytes = 0;
  /** What's left of the last downloaded chunk, waiting to be sent to the parser */
  private unparsedBytes = 0;
  private undecodedBytes = 0;
  private unencodedBytes = 0;
  downloadedBytes = 0;
  bytesWritten = 0;
  currentMixPosition = 0;
  samplesWritten = 0;
  packetsDecoded = 0;
  pagesReceived = 0;

  // Decoders, one per track since packets depend on the ones decoded before them
  private opusDecoders = new Map<number, OpusDecoderWebWorker<48000>>();
  private flacDecoders = new Map<number, FLACDecoderWebWorker>();

  // MediaBunny output
  private mbOutput: Output | null = null;
  private mbSampleSource: AudioSampleSource | null = null;
  private queue = newQueue(1);
  private decodingQueue = newQueue(1);

  // Mix buffer
  private mixCache: MixPacket[] = [];

  // Callbacks
  onProgress?: () => void;
  onFinish?: () => void;

  constructor(options: MixedProcessorOptions) {
    this.reader = options.reader;
    this.fileHandle = options.fileHandle;
    this.format = options.format;
    this.excludedTracks = options.excludedTracks ?? new Set();
    this.onProgress = options.onProgress;
  }

  /** Check if a track is excluded */
  isTrackExcluded(serial: number): boolean {
    return this.excludedTracks.has(serial);
  }

  /** Estimate queued bytes for backpressure (includes network buffer + packets waiting to be decoded + decoded mix cache + mixed audio waiting to be encoded) */
  estimatedQueuedBytes(): number {
    // Calculate approximate size of mix cache (Float32Array = 4 bytes per sample, 2 channels)
    const mixCacheBytes = this.mixCache.reduce((sum, packet) => {
      return sum + (packet.left?.length ?? 0) * 4 + (packet.right?.length ?? 0) * 4;
    }, 0);
    return this.outstandingNetworkBytes + this.undecodedBytes + mixCacheBytes + this.unencodedBytes;
  }

  /** Get all bytes held in memory. Unlike estimatedQueuedBytes, this has the bytes that can't be processed until there's room for them. */
  heldBytes(): number {
    return this.unparsedBytes + this.estimatedQueuedBytes();
  }

  /** Abort processing */
  abort(): void {
    this.fail(new DOMException('Processing was cancelled', 'AbortError'));
  }

  /** Wait for processing to stop and empty the file */
  async cleanup(): Promise<void> {
    await this.running?.catch(() => {});

    try {
      const writable = await this.fileHandle.createWritable();
      await writable.truncate(0);
      await writable.close();
    } catch {}
  }

  private checkResume(): void {
    if (this.readerPaused && this.estimatedQueuedBytes() <= LOW_WATERMARK) {
      this.readerPaused = false;
      if (this.readerPausedResolve) {
        const r = this.readerPausedResolve;
        this.readerPausedResolve = null;
        r();
      }
    }
  }

  private async ensureOutput(): Promise<void> {
    if (this.mbSampleSource) return;

    const output = new Output({
      format: this.format === 'aac' ? new AdtsOutputFormat() : this.format === 'flac' ? new FlacOutputFormat() : new WavOutputFormat({ large: true }),
      target: await this.createStreamTarget(await this.fileHandle.createWritable(), (pos, len) => {
        this.bytesWritten = Math.max(this.bytesWritten, pos + len);
      })
    });

    const audioSource = new AudioSampleSource({
      codec: this.format === 'wav' ? 'pcm-f32' : this.format,
      bitrate: QUALITY_HIGH
    });
    output.addAudioTrack(audioSource);
    await output.start();
    this.mbOutput = output;
    this.mbSampleSource = audioSource;
  }

  private async createStreamTarget(writer: FileSystemWritableFileStream, onWrite?: (pos: number, dataLength: number) => void): Promise<StreamTarget> {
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

  private async enqueueSample(left: Float32Array, right: Float32Array, startPosition: number): Promise<void> {
    // Long silences are mixed a lot faster than they're encoded
    if (this.unencodedBytes > LOW_WATERMARK) await this.queue.done();

    const blockLength = left.length;
    this.samplesWritten++;
    const bytes = left.byteLength + right.byteLength;
    this.unencodedBytes += bytes;

    const task = async () => {
      if (this.failure) return;
      const planar = new Float32Array(blockLength * 2);
      planar.set(left, 0);
      planar.set(right, blockLength);

      const sample = new AudioSample({
        data: planar,
        format: 'f32-planar',
        numberOfChannels: 2,
        sampleRate: SAMPLE_RATE,
        timestamp: startPosition / SAMPLE_RATE
      });

      try {
        await this.mbSampleSource!.add(sample);
      } finally {
        sample.close();
      }
    };
    this.queue
      .add(task)
      .catch((e) => this.fail(e))
      .finally(() => {
        this.unencodedBytes -= bytes;
        this.checkResume();
        this.onProgress?.();
      });
  }

  private pruneMixCache(): void {
    this.mixCache = this.mixCache.filter((packet) => packet.granulePosition + packet.length > this.currentMixPosition);
  }

  private async processMix(finalize = false): Promise<void> {
    while (!this.failure) {
      if (this.mixCache.length === 0) break;

      // Prune old packets
      this.pruneMixCache();
      if (this.mixCache.length === 0) break;

      const ordered = [...this.mixCache].sort((a, b) => a.granulePosition - b.granulePosition);
      const minStart = Math.max(ordered[0]!.granulePosition, this.currentMixPosition);
      const maxStart = ordered[ordered.length - 1]!.granulePosition;
      const range = maxStart - minStart;

      const blockStart = this.currentMixPosition;
      const blockEnd = blockStart + MIX_STEP;

      // Calculate the latest end position of any packet
      const latestEnd = this.mixCache.reduce((max, packet) => {
        const packetEnd = packet.granulePosition + packet.length;
        return packetEnd > max ? packetEnd : max;
      }, 0);

      // Wait for more data if the mix cache is not full
      const shouldMix = range > SAMPLE_RATE * MIX_BUFFER_SECONDS;
      if (!finalize && !shouldMix) {
        const bufferAhead = latestEnd - blockStart;
        const minBufferSamples = SAMPLE_RATE * 0.5;
        if (bufferAhead < minBufferSamples) break;
      }

      // If data is ahead, fill with silence
      if (minStart >= blockEnd) {
        const gap = minStart - blockStart;
        const blocksToFill = Math.floor(gap / MIX_STEP);
        if (!finalize && blocksToFill === 0) break;

        for (let i = 0; i < blocksToFill && !this.failure; i++) {
          const zeroLeft = new Float32Array(MIX_STEP);
          const zeroRight = new Float32Array(MIX_STEP);
          await this.enqueueSample(zeroLeft, zeroRight, this.currentMixPosition);
          this.currentMixPosition += MIX_STEP;
        }
        continue;
      }

      // Mix all overlapping packets into this block
      const blockLeft = new Float32Array(MIX_STEP);
      const blockRight = new Float32Array(MIX_STEP);
      const activeInputs = new Uint16Array(MIX_STEP);
      let audioAdded = false;

      for (const packet of this.mixCache) {
        const packetStart = packet.granulePosition;
        const packetEnd = packetStart + packet.length;

        if (packetEnd <= blockStart || packetStart >= blockEnd) continue;

        const overlapStart = Math.max(blockStart, packetStart);
        const overlapEnd = Math.min(blockEnd, packetEnd);
        const srcOffset = overlapStart - packetStart;
        const destOffset = overlapStart - blockStart;
        const overlapLength = overlapEnd - overlapStart;

        for (let i = 0; i < overlapLength; i++) {
          activeInputs[destOffset + i]!++;
          if (packet.left && packet.right) {
            audioAdded = true;
            blockLeft[destOffset + i]! += packet.left[srcOffset + i]!;
            blockRight[destOffset + i]! += packet.right[srcOffset + i]!;
          }
        }
      }

      // Approximate FFmpeg amix=normalize=1 with unit weights for active timeline inputs.
      for (let i = 0; i < MIX_STEP; i++) {
        const scale = activeInputs[i] || 1;
        blockLeft[i] = Math.max(-1, Math.min(1, blockLeft[i]! / scale));
        blockRight[i] = Math.max(-1, Math.min(1, blockRight[i]! / scale));
      }

      // wait for more data if nothing mixed and we are fine
      if (!audioAdded && !finalize && !shouldMix) break;

      await this.enqueueSample(blockLeft, blockRight, blockStart);
      this.currentMixPosition += MIX_STEP;
      this.pruneMixCache();
      this.onProgress?.();
    }
  }

  private async getDecoder(serial: number, type: CraigAudioType): Promise<OpusDecoderWebWorker<48000> | FLACDecoderWebWorker> {
    let decoder = (type === 'opus' ? this.opusDecoders : this.flacDecoders).get(serial);
    if (!decoder) {
      if (type === 'opus') this.opusDecoders.set(serial, (decoder = new OpusDecoderWebWorker({ forceStereo: true, sampleRate: 48_000 })));
      else this.flacDecoders.set(serial, (decoder = new FLACDecoderWebWorker()));
      await decoder.ready;
    }
    return decoder;
  }

  private async freeDecoders(): Promise<void> {
    const decoders = [...this.opusDecoders.values(), ...this.flacDecoders.values()];
    this.opusDecoders.clear();
    this.flacDecoders.clear();
    await Promise.all(decoders.map((decoder) => decoder.free()));
  }

  private enqueueCorrectedPackets(serial: number, type: CraigAudioType, outputs: CorrectedCraigPacket[], mix = true): void {
    const bytes = outputs.reduce((sum, output) => sum + output.payload.byteLength, 0);
    this.undecodedBytes += bytes;

    const task = async () => {
      this.undecodedBytes -= bytes;
      if (this.failure) return;

      for (const output of outputs) {
        if (output.kind === 'silence') {
          const length = Number(output.durationSamples);
          const granulePosition = Number(output.logicalGranulePosition);
          const last = this.mixCache[this.mixCache.length - 1];
          // Hours of silence have too many packets to go through for every block
          if (last && !last.left && last.granulePosition + last.length === granulePosition) last.length += length;
          else this.mixCache.push({ length, granulePosition });
          continue;
        }

        this.packetsDecoded++;
        const decoder = await this.getDecoder(serial, type);
        const decoded = await ('decodeFrame' in decoder ? decoder.decodeFrame(output.payload) : decoder.decodeFrames([output.payload])).catch((e) => {
          console.warn('[Minizel] Skipping undecodable packet', e);
          return null;
        });
        if (!decoded?.channelData[0]?.length) continue;
        let channelData = normalizeAudioToStereo(decoded.channelData);

        if (decoded.sampleRate !== SAMPLE_RATE) channelData = resampleAudioBuffer(channelData, decoded.sampleRate, SAMPLE_RATE);

        this.mixCache.push({
          left: channelData[0]!,
          right: channelData[1]!,
          length: channelData[0]!.length,
          granulePosition: Number(output.logicalGranulePosition)
        });
      }

      if (mix) await this.processMix();
      this.onProgress?.();
      this.checkResume();
    };
    this.decodingQueue.add(task).catch((e) => this.fail(e));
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
    } else if (msg.type === 'consumed') {
      this.outstandingNetworkBytes = Math.max(0, this.outstandingNetworkBytes - (msg.consumed ?? 0));
      this.checkResume();
    } else if (msg.type === 'error') {
      this.failWorker(msg.message);
    } else if (msg.type === 'done') {
      this._workerDone?.();
    }
  }

  private acceptPage(page: ReceivedPage): void {
    this.pagesReceived++;
    const serial = page.serial;
    const event = this.craigState.acceptPage(page);
    if (!event) return;

    if (event.kind === 'meta' || event.kind === 'note') return;

    if (event.kind === 'audio-header') {
      this.streamTypes.set(serial, event.type);
      if (event.flacRate) this.streamFlacRates.set(serial, event.flacRate);
      if (!this.isTrackExcluded(serial) && !this.correctors.has(serial)) {
        this.correctors.set(serial, new CraigTrackCorrector({ type: event.type, flacRate: event.flacRate }));
      }
      return;
    }

    if (this.isTrackExcluded(serial)) return;

    this.releasePackets(event.inputGranulePosition);

    const corrector = this.correctors.get(serial) ?? new CraigTrackCorrector({ type: event.type, flacRate: event.flacRate });
    this.correctors.set(serial, corrector);

    const outputs = corrector.acceptPacket({
      granulePosition: event.inputGranulePosition,
      payload: event.payload,
      framesInPacket: event.framesInPacket,
      frameSize: event.frameSize
    });
    this.streamPositions.set(serial, corrector.position);

    this.enqueueCorrectedPackets(serial, event.type, outputs);
  }

  /** Get the last packets of tracks that stopped talking, before the mix moves past them */
  private releasePackets(position: bigint): void {
    if (position <= this.newestPosition) return;
    this.newestPosition = position;
    for (const [serial, corrector] of this.correctors) {
      const outputs = corrector.release(position);
      if (outputs.length === 0) continue;
      this.streamPositions.set(serial, corrector.position);
      // Mixing has to wait for the other tracks
      this.enqueueCorrectedPackets(serial, this.streamTypes.get(serial)!, outputs, false);
    }
  }

  start(): Promise<void> {
    this.running = this.run();
    return this.running;
  }

  private async run(): Promise<void> {
    const canDo = await canEncodeAudio(this.format === 'wav' ? 'pcm-f32' : this.format, {
      numberOfChannels: 2,
      sampleRate: 48_000
    });
    if (!canDo) throw new Error(`Browser cannot encode ${this.format} audio`);

    await this.ensureOutput();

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
            if (this.estimatedQueuedBytes() > HIGH_WATERMARK) {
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

      console.debug(`[Minizel] Worker done. Pages: ${this.pagesReceived}, Streams: ${this.streamTypes.size}`);

      for (const [serial, corrector] of this.correctors) {
        this.enqueueCorrectedPackets(serial, this.streamTypes.get(serial)!, corrector.finish(), false);
        this.streamPositions.set(serial, corrector.position);
      }

      // Wait for decoding to finish
      await this.decodingQueue.done();
      this.throwIfFailed();

      console.debug(`[Minizel] Decoding done. Packets decoded: ${this.packetsDecoded}, Mix cache size: ${this.mixCache.length}`);

      await this.freeDecoders();

      // Process remaining packets
      const cacheBeforeFinalize = this.mixCache.length;
      await this.processMix(true);

      if (this.samplesWritten === 0 && this.correctors.size > 0) {
        await this.enqueueSample(new Float32Array(MIX_STEP), new Float32Array(MIX_STEP), 0);
        this.currentMixPosition = MIX_STEP;
      }

      console.debug(
        `[Minizel] Final mix done. Cache before: ${cacheBeforeFinalize}, Samples written: ${this.samplesWritten}, Position: ${this.currentMixPosition}`
      );

      // Finalize output
      await this.queue.done();
      this.throwIfFailed();
      this.mbSampleSource?.close();
      await this.mbOutput!.finalize();

      console.debug(`[Minizel] Output finalized. Bytes written: ${this.bytesWritten}`);

      // Final progress update
      this.onProgress?.();
      this.onFinish?.();
    } catch (err) {
      const e = this.failure ?? (err as Error);
      this.fail(e);
      if (e.name !== 'AbortError') console.error('Mixed processor error!', e);
      worker.terminate();
      this.queue.clear();
      this.decodingQueue.clear();
      await Promise.all([this.queue.done(), this.decodingQueue.done()]);
      try {
        await this.mbOutput?.cancel();
      } catch {}
      await this.freeDecoders();
      throw e;
    }
  }
}
