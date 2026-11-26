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

// SHA-256 of an uploaded zip, computed slice by slice so a file of any size (past 4 GB too) fits in memory.
// ⚠ crypto.subtle.digest needs the whole input at once, so the incremental hash from vendor/js-sha256.js is used.

import { sha256 } from '../vendor/js-sha256.js';
import { byteSource, DEFAULT_CHUNK } from './zipRandomAccess.js';

/** An incremental SHA-256: update(bytes) any number of times, then hex(). */
export const createSha256 = () => sha256.create();

/**
 * Hashes a whole source by slices.
 * @param {Uint8Array|Blob} input
 * @param {{chunkSize?: number, onProgress?: (info: {done: number, total: number}) => void}} [opt]
 * @returns {Promise<string>} lowercase hex
 */
export const hashZip = async (input, opt = {}) => {
  const source = byteSource(input);
  const chunkSize = opt.chunkSize || DEFAULT_CHUNK;
  const h = createSha256();
  for (let pos = 0; pos < source.size; pos += chunkSize) {
    const len = Math.min(chunkSize, source.size - pos);
    h.update(await source.read(pos, len));
    if (opt.onProgress) opt.onProgress({ done: pos + len, total: source.size });
  }
  return h.hex();
};
