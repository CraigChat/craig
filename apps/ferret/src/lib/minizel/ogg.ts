import { crc32 } from '@craig/common';

import { concatUint8Arrays } from './util';

/** OGG capture pattern 'OggS' as little-endian uint32 */
export const OGGS = 0x5367674f;

export const MIN_PAGE_HEADER_SIZE = 27;
export const MAX_PAGE_HEADER_SIZE = 27 + 255;
export const MAX_PAGE_SIZE = MAX_PAGE_HEADER_SIZE + 255 * 255;

export interface OggPageData {
  version: number;
  headerType: number;
  granulePosition: bigint;
  bitstreamSerialNumber: number;
  pageSequenceNumber: number;
  payload: Uint8Array;
}

/** Get the size of a page. Every segment is 255 bytes except the last one, which has to be shorter (or empty) to indicate packet completion. */
export function getPageSize(payloadLength: number): number {
  return MIN_PAGE_HEADER_SIZE + Math.floor(payloadLength / 255) + 1 + payloadLength;
}

/** Write a valid OGG page with proper CRC, there has to be room for it after the offset */
export function writePage(view: DataView<ArrayBuffer>, offset: number, data: OggPageData): void {
  const { payload } = data;
  const page = new Uint8Array(view.buffer, view.byteOffset + offset, getPageSize(payload.length));
  const segmentCount = Math.floor(payload.length / 255) + 1;
  const headerLength = MIN_PAGE_HEADER_SIZE + segmentCount;

  view.setUint32(offset, OGGS, true); // Capture pattern
  view.setUint8(offset + 4, data.version); // Version
  view.setUint8(offset + 5, data.headerType); // Header type
  view.setBigUint64(offset + 6, data.granulePosition, true); // Granule position
  view.setUint32(offset + 14, data.bitstreamSerialNumber, true); // Serial number
  view.setUint32(offset + 18, data.pageSequenceNumber, true); // Page sequence number
  view.setUint32(offset + 22, 0, true); // Checksum placeholder

  page[26] = segmentCount; // Number of page segments
  for (let i = MIN_PAGE_HEADER_SIZE; i < headerLength - 1; i++) page[i] = 255;
  page[headerLength - 1] = payload.length % 255;
  page.set(payload, headerLength);

  // The checksum is calculated with the field zeroed out
  view.setUint32(offset + 22, crc32(page), true);
}

/** Create a valid OGG page with proper CRC */
export function createPage(data: OggPageData): Uint8Array {
  const bytes = new Uint8Array(getPageSize(data.payload.length));
  writePage(new DataView(bytes.buffer), 0, data);
  return bytes;
}

export interface ReceivedPage {
  serial: number;
  granulePosition: bigint;
  headerType: number;
  pageSequenceNumber: number;
  payload: Uint8Array;
}

/** Splits a stream of bytes into Ogg pages */
export class OggPageParser {
  private rest: Uint8Array = new Uint8Array(0);

  /**
   * Add a chunk and emit every full page. The pages of a chunk are all views into the same buffer, which the parser doesn't use afterwards.
   * @returns The amount of bytes that were consumed, including skipped data between pages
   */
  push(chunk: Uint8Array, onPage: (page: Uint8Array) => void): number {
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

      onPage(buf.subarray(offset, offset + pageLength));
      offset += pageLength;
    }

    // Copied so that it doesn't keep the whole chunk in memory
    this.rest = buf.slice(offset);
    return offset;
  }
}

/** Read the pages of a worker message. Payloads are copied, so that keeping one doesn't keep the rest of the pages in memory. */
export function* readPages(buffer: ArrayBuffer, pages: Uint32Array): Generator<ReceivedPage> {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  for (let i = 0; i < pages.length; i += 2) {
    const offset = pages[i]!;
    yield {
      serial: view.getUint32(offset + 14, true),
      granulePosition: view.getBigUint64(offset + 6, true),
      headerType: bytes[offset + 5]!,
      pageSequenceNumber: view.getUint32(offset + 18, true),
      payload: bytes.slice(offset + MIN_PAGE_HEADER_SIZE + bytes[offset + 26]!, offset + pages[i + 1]!)
    };
  }
}
