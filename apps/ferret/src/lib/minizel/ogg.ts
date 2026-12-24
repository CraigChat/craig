import { crc32 } from '@craig/common';

import { concatUint8Arrays } from './util';

/** OGG capture pattern 'OggS' as little-endian uint32 */
export const OGGS = 0x5367674f;

export const MIN_PAGE_HEADER_SIZE = 27;
export const MAX_PAGE_HEADER_SIZE = 27 + 255;
export const MAX_PAGE_SIZE = MAX_PAGE_HEADER_SIZE + 255 * 255;

/** Compute CRC32 checksum for an OGG page */
export function computeOggPageCrc(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);

  const originalChecksum = view.getUint32(22, true);
  view.setUint32(22, 0, true); // Zero out checksum field

  const crc = crc32(bytes);

  view.setUint32(22, originalChecksum, true); // Restore checksum field
  return crc;
}

export interface OggPageData {
  version: number;
  headerType: number;
  granulePosition: bigint;
  bitstreamSerialNumber: number;
  pageSequenceNumber: number;
  payload: Uint8Array;
}

/** Create a valid OGG page with proper CRC */
export function createPage(data: OggPageData): Uint8Array {
  // Build the segment table
  const segments: number[] = [];
  let rem = data.payload.length;
  while (rem > 0) {
    const take = Math.min(255, rem);
    segments.push(take);
    rem -= take;
  }

  // Empty payload needs a single 0-segment; payloads ending on a 255 boundary
  // need a terminating 0-segment to indicate packet completion
  if (segments.length === 0 || segments[segments.length - 1] === 255) segments.push(0);

  const headerTotalLen = 27 + segments.length;
  const pageTotalLen = headerTotalLen + data.payload.length;

  // Allocate buffer for page
  const bytes = new Uint8Array(pageTotalLen);
  const view = new DataView(bytes.buffer);

  view.setUint32(0, OGGS, true); // Capture pattern
  view.setUint8(4, data.version); // Version
  view.setUint8(5, data.headerType); // Header type
  view.setBigUint64(6, data.granulePosition, true); // Granule position
  view.setUint32(14, data.bitstreamSerialNumber, true); // Serial number
  view.setUint32(18, data.pageSequenceNumber, true); // Page sequence number
  view.setUint32(22, 0, true); // Checksum placeholder

  bytes[26] = segments.length; // Number of page segments
  bytes.set(segments, 27);
  bytes.set(data.payload, 27 + segments.length);

  // Compute CRC and write it
  const crc = computeOggPageCrc(bytes);
  view.setUint32(22, crc, true);

  return bytes;
}

/** Splits a stream of bytes into Ogg pages */
export class OggPageParser {
  private rest: Uint8Array = new Uint8Array(0);

  /**
   * Add a chunk and emit every full page as a copy with its own buffer.
   * @returns The amount of bytes that were consumed, including skipped data between pages
   */
  push(chunk: Uint8Array, onPage: (page: Uint8Array<ArrayBuffer>) => void): number {
    const buf = this.rest.length === 0 ? chunk : concatUint8Arrays(this.rest, chunk);
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

    // Move through the buffer with an offset, copying what's left after each page is very slow for large chunks
    let offset = 0;
    while (true) {
      while (offset + 4 <= buf.length && view.getUint32(offset, true) !== OGGS) offset++;
      // This could be the start of a capture pattern or page that continues in the next chunk
      if (offset + MIN_PAGE_HEADER_SIZE > buf.length) break;

      const headerLength = MIN_PAGE_HEADER_SIZE + buf[offset + 26]!;
      if (offset + headerLength > buf.length) break;

      let pageLength = headerLength;
      for (let i = MIN_PAGE_HEADER_SIZE; i < headerLength; i++) pageLength += buf[offset + i]!;
      if (offset + pageLength > buf.length) break;

      onPage(new Uint8Array(buf.subarray(offset, offset + pageLength)));
      offset += pageLength;
    }

    // Copied so that it doesn't keep the whole chunk in memory
    this.rest = buf.slice(offset);
    return offset;
  }
}
