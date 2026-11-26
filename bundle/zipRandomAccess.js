// Copyright (c) 2026 ㈜유니피커. All rights reserved.
//
// 이 소스 코드는 추첨 로직을 제3자가 확인할 수 있도록 열람 목적으로 공개합니다.
// 개별 추첨 결과의 검증은 저작권자가 제공하는 공식 웹 검증 환경에서 수행합니다.
// 열람은 허용하지만 직접 실행하거나 빌드할 수 없습니다. 저작권자의 사전 서면 동의 없이
// 복제, 수정, 배포, 재배포, 2차적저작물 작성과 그 밖의 상업적·비상업적 이용을 할 수 없습니다.
// 자세한 이용 조건은 저장소 루트의 LICENSE 를 참조하십시오.
//
// This source code is published so third parties can inspect the draw logic. Verification of an
// individual draw result is performed in the official web verification environment provided by
// the copyright holder. Inspection is permitted; direct execution or building is not. Copying,
// modification, distribution, redistribution, creation of derivative works, and any other
// commercial or non-commercial use are prohibited without the copyright holder's prior written
// consent. See LICENSE in the repository root for the complete terms.

// Reads a zip by slices instead of loading it whole: the central directory (ZIP64 included) first, then one
// sequential pass that streams every entry through an incremental inflater.
// ⚠ Memory stays at about one read slice plus one inflate slice, whatever the size of the zip or of an entry.

import { Inflate } from '../vendor/fflate.js';

export const DEFAULT_CHUNK = 8 * 1024 * 1024;
// Compressed bytes handed to the inflater at once. Deflate expands at most ~1032x, so this bounds each output piece.
const INFLATE_SLICE = 16 * 1024;

const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const U32_MAX = 0xffffffff;
const U16_MAX = 0xffff;

/** Thrown when the zip structure cannot be read. */
export class ZipFormatError extends Error {
  constructor(reason) {
    super(`zip: ${reason}`);
    this.name = 'ZipFormatError';
    this.reason = reason;
  }
}

/**
 * Wraps a Uint8Array or a Blob/File into { size, read(offset, length) }.
 * ⚠ A read failure (the file changed or became unreadable) is marked incomplete: the check stopped, it did not fail.
 * @param {Uint8Array|Blob|{size: number, read: Function}} input
 */
export const byteSource = (input) => {
  let read;
  let size;
  if (input instanceof Uint8Array) {
    size = input.length;
    read = async (offset, length) => input.subarray(offset, Math.min(size, offset + length));
  } else if (input && typeof input.slice === 'function' && typeof input.size === 'number' && typeof input.arrayBuffer === 'function') {
    size = input.size;
    read = async (offset, length) => new Uint8Array(await input.slice(offset, Math.min(size, offset + length)).arrayBuffer());
  } else if (input && typeof input.read === 'function' && typeof input.size === 'number') {
    size = input.size;
    read = (offset, length) => input.read(offset, length);
  } else {
    throw new ZipFormatError('source');
  }
  return {
    size,
    read: async (offset, length) => {
      try {
        return await read(offset, length);
      } catch (e) {
        if (e && e.cancelled) throw e;
        const err = new Error(`read failed at ${offset}`);
        err.incomplete = true;
        err.cause = e;
        throw err;
      }
    },
  };
};

const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + b[o + 3] * 0x1000000;
const u64 = (b, o) => u32(b, o) + u32(b, o + 4) * 0x100000000;

const decodeName = (bytes) => new TextDecoder('utf-8').decode(bytes);

/**
 * Reads the central directory.
 * @param {{size: number, read: Function}} source
 * @returns {Promise<{entries: Array<{name: string, method: number, flags: number, compressedSize: number,
 *   uncompressedSize: number, localHeaderOffset: number, isDirectory: boolean}>, zip64: boolean}>}
 */
export const readCentralDirectory = async (source) => {
  const size = source.size;
  if (size < 22) throw new ZipFormatError('eocd');
  const tailLen = Math.min(size, 22 + 65535 + 20);
  const tailStart = size - tailLen;
  const tail = await source.read(tailStart, tailLen);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (u32(tail, i) === SIG_EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipFormatError('eocd');

  let count = u16(tail, eocd + 10);
  let cdSize = u32(tail, eocd + 12);
  let cdOffset = u32(tail, eocd + 16);
  let zip64 = false;

  const loc = eocd - 20;
  if (loc >= 0 && u32(tail, loc) === SIG_ZIP64_LOCATOR) {
    zip64 = true;
    const recOffset = u64(tail, loc + 8);
    const rec = await source.read(recOffset, 56);
    if (rec.length < 56 || u32(rec, 0) !== SIG_ZIP64_EOCD) throw new ZipFormatError('zip64');
    count = u64(rec, 32);
    cdSize = u64(rec, 40);
    cdOffset = u64(rec, 48);
  } else if (count === U16_MAX || cdSize === U32_MAX || cdOffset === U32_MAX) {
    throw new ZipFormatError('zip64');
  }
  if (cdOffset + cdSize > size) throw new ZipFormatError('central');

  const cd = await source.read(cdOffset, cdSize);
  const entries = [];
  let p = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > cd.length || u32(cd, p) !== SIG_CENTRAL) throw new ZipFormatError('central');
    const flags = u16(cd, p + 8);
    const method = u16(cd, p + 10);
    let compressedSize = u32(cd, p + 20);
    let uncompressedSize = u32(cd, p + 24);
    const nameLen = u16(cd, p + 28);
    const extraLen = u16(cd, p + 30);
    const commentLen = u16(cd, p + 32);
    let localHeaderOffset = u32(cd, p + 42);
    const name = decodeName(cd.subarray(p + 46, p + 46 + nameLen));

    // ZIP64 extra field: only the values written as 0xFFFFFFFF are present, in this order
    let e = p + 46 + nameLen;
    const extraEnd = e + extraLen;
    while (e + 4 <= extraEnd) {
      const id = u16(cd, e);
      const len = u16(cd, e + 2);
      if (id === 0x0001) {
        let q = e + 4;
        if (uncompressedSize === U32_MAX) {
          uncompressedSize = u64(cd, q);
          q += 8;
        }
        if (compressedSize === U32_MAX) {
          compressedSize = u64(cd, q);
          q += 8;
        }
        if (localHeaderOffset === U32_MAX) localHeaderOffset = u64(cd, q);
        zip64 = true;
      }
      e += 4 + len;
    }

    entries.push({ name, method, flags, compressedSize, uncompressedSize, localHeaderOffset, isDirectory: name.endsWith('/') });
    p = extraEnd + commentLen;
  }
  return { entries, zip64 };
};

/** Where an entry's compressed bytes begin — read from its local header (its name and extra lengths may differ from the central record). */
export const dataOffsetOf = async (source, entry) => {
  const h = await source.read(entry.localHeaderOffset, 30);
  if (h.length < 30 || u32(h, 0) !== SIG_LOCAL) throw new ZipFormatError('local');
  return entry.localHeaderOffset + 30 + u16(h, 26) + u16(h, 28);
};

/**
 * Streams one entry's compressed bytes to its plain bytes.
 * @param {{method: number}} entry stored (0) or deflated (8)
 * @param {(bytes: Uint8Array) => void} onData receives the plain bytes in order
 * @returns {{push: (bytes: Uint8Array) => void, end: () => void}} push may throw on corrupt data
 */
export const createEntryReader = (entry, onData) => {
  if (entry.method === 0) {
    return { push: (bytes) => bytes.length > 0 && onData(bytes), end: () => {} };
  }
  if (entry.method !== 8) throw new ZipFormatError('method');
  const inflater = new Inflate((chunk) => {
    if (chunk.length > 0) onData(chunk);
  });
  return {
    push: (bytes) => {
      for (let o = 0; o < bytes.length; o += INFLATE_SLICE) inflater.push(bytes.subarray(o, Math.min(bytes.length, o + INFLATE_SLICE)), false);
    },
    end: () => inflater.push(new Uint8Array(0), true),
  };
};

/**
 * Reads one entry whole. For small entries only (the manifest).
 * @param {number} maxBytes refuses an entry declared larger than this
 */
export const readEntryWhole = async (source, entry, maxBytes) => {
  if (entry.uncompressedSize > maxBytes) throw new ZipFormatError('tooLarge');
  const start = await dataOffsetOf(source, entry);
  const parts = [];
  let total = 0;
  const reader = createEntryReader(entry, (bytes) => {
    total += bytes.length;
    if (total > maxBytes) throw new ZipFormatError('tooLarge');
    parts.push(bytes.slice());
  });
  for (let o = 0; o < entry.compressedSize; o += DEFAULT_CHUNK) {
    reader.push(await source.read(start + o, Math.min(DEFAULT_CHUNK, entry.compressedSize - o)));
  }
  reader.end();
  const out = new Uint8Array(total);
  let p = 0;
  for (const part of parts) {
    out.set(part, p);
    p += part.length;
  }
  return out;
};

/**
 * One sequential pass over the whole zip: every byte goes to onBytes (for the zip hash), and each listed entry's
 * compressed range goes through its own reader.
 * @param {{size: number, read: Function}} source
 * @param {Array<{entry: object, reader: {push: Function, end: Function}}>} targets entries to stream
 * @param {{chunkSize?: number, onBytes?: (bytes: Uint8Array) => void, onEntryEnd?: (target: object) => void,
 *   onProgress?: (info: {done: number, total: number}) => void}} [opt]
 */
export const scanZip = async (source, targets, opt = {}) => {
  const chunkSize = opt.chunkSize || DEFAULT_CHUNK;
  const ranges = [];
  for (const target of targets) {
    const start = await dataOffsetOf(source, target.entry);
    const end = start + target.entry.compressedSize;
    if (end > source.size) throw new ZipFormatError('range');
    ranges.push({ target, start, end });
  }
  ranges.sort((a, b) => a.start - b.start);
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i].start < ranges[i - 1].end) throw new ZipFormatError('overlap');
  }

  let next = 0;
  // Entries with no compressed bytes end before the pass starts reading
  const closeEmpty = () => {
    while (next < ranges.length && ranges[next].start === ranges[next].end) {
      ranges[next].target.reader.end();
      if (opt.onEntryEnd) opt.onEntryEnd(ranges[next].target);
      next++;
    }
  };

  for (let pos = 0; pos < source.size; pos += chunkSize) {
    const len = Math.min(chunkSize, source.size - pos);
    const bytes = await source.read(pos, len);
    if (bytes.length !== len) throw Object.assign(new Error('short read'), { incomplete: true });
    if (opt.onBytes) opt.onBytes(bytes);
    const chunkEnd = pos + len;
    closeEmpty();
    for (let i = next; i < ranges.length && ranges[i].start < chunkEnd; i++) {
      const r = ranges[i];
      const from = Math.max(r.start, pos);
      const to = Math.min(r.end, chunkEnd);
      if (to > from) r.target.reader.push(bytes.subarray(from - pos, to - pos));
      if (r.end <= chunkEnd && i === next) {
        r.target.reader.end();
        if (opt.onEntryEnd) opt.onEntryEnd(r.target);
        next++;
        closeEmpty();
      }
    }
    if (opt.onProgress) opt.onProgress({ done: chunkEnd, total: source.size });
  }
  closeEmpty();
  if (next < ranges.length) throw new ZipFormatError('range');
};
