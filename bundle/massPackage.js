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

// Checks the original mass-draw package zip against the bundle's mass.json: package identity, per-file sha256, merkle root and the identity of each winning line.
// v1 packages (verifyMassPackage) are inflated in memory; v2 packages (verifyMassPackageV2) are read by slices.
// ⚠ Each file is inflated once, hashed, and mined for its winning lines in the same pass. Inflating everything, or twice, blows up memory on a large package.
// ⚠ The merkle root and file-name rules must match the package writer character for character, or a genuine package looks tampered with.

import { unzipSync, strFromU8 } from '../vendor/fflate.js';
import { MessageError } from '../msg/index.js';
import { sha256Bytes } from './sha256Bytes.js';
import { byteSource, readCentralDirectory, readEntryWhole, createEntryReader, scanZip, DEFAULT_CHUNK } from './zipRandomAccess.js';
import { createSha256 } from './zipHash.js';

const MANIFEST_NAME = 'manifest.json';

// Data file naming rule, {firstLine}-{lastLine}.txt|csv: the same expression the manifest check uses
const RANGE_NAME = /^(\d+)-(\d+)\.(txt|csv)$/i;

const packageError = (code, params) => {
  const e = new MessageError(code, params);
  e.stage = 'package';
  return e;
};

const HEX = '0123456789abcdef';

const bytesToHex = (bytes) => {
  let out = '';
  for (const b of bytes) out += HEX[b >> 4] + HEX[b & 15];
  return out;
};

const hexToBytes = (hex) => {
  const s = String(hex || '');
  const out = new Uint8Array(s.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
  return out;
};

/**
 * Merkle root of a list of hex hashes.
 * ⚠ Each layer pairs its nodes and duplicates the last leaf when the count is odd, exactly as the package writer does. A different rule changes the value entirely.
 * @param {string[]} hexList sha256 hex values in file order
 * @returns {Promise<string|null>} null for an empty list
 */
export const merkleRootFromHexList = async (hexList) => {
  if (!hexList || hexList.length === 0) return null;
  let layer = hexList.map(hexToBytes);
  while (layer.length > 1) {
    const next = [];
    for (let i = 0; i < layer.length; i += 2) {
      const left = layer[i];
      const right = layer[i + 1] || left; // an odd count duplicates the last node
      const pair = new Uint8Array(left.length + right.length);
      pair.set(left, 0);
      pair.set(right, left.length);
      next.push(await sha256Bytes(pair));
    }
    layer = next;
  }
  return bytesToHex(layer[0]);
};

// Lists zip entry names only: returning false from filter keeps fflate from inflating the entry
const entryNames = (zipBytes) => {
  const names = [];
  unzipSync(zipBytes, {
    filter: (f) => {
      names.push(f.name);
      return false;
    },
  });
  return names;
};

const readEntry = (zipBytes, name) => {
  const files = unzipSync(zipBytes, { filter: (f) => f.name === name });
  return files[name] || null;
};

/**
 * Maps a global line number to a file and a line inside it.
 * @param {Array} files manifest.files ([{filename,start,end}])
 * @param {number} lineNo 1-based global line number
 * @returns {{filename: string, offset: number}|null} offset is the 0-based line index within the file
 */
export const locateLine = (files, lineNo) => {
  for (const f of files) {
    if (lineNo >= f.start && lineNo <= f.end) return { filename: f.filename, offset: lineNo - f.start };
  }
  return null;
};

const asObject = (v) => {
  if (v == null) return null;
  if (typeof v === 'string') {
    try {
      return JSON.parse(v);
    } catch (e) {
      return null;
    }
  }
  return typeof v === 'object' ? v : null;
};

// Compares the package summary written in the bundle with the same fields in the package manifest, returning the first difference only
const summaryDiff = (summary, manifest) => {
  for (const field of ['totalLines', 'totalFiles']) {
    const want = summary[field];
    if (want == null) continue; // a field the bundle does not carry is not compared
    const got = field === 'totalFiles' && manifest.totalFiles == null ? manifest.files.length : manifest[field];
    if (Number(want) !== Number(got)) return { field, expected: want, actual: got };
  }
  return null;
};

// Consistency between the file name ({first}-{last}.ext) and its metadata (start, end, lines, ext): the same check the manifest writer applies
const rangeDefect = (f) => {
  const m = RANGE_NAME.exec(String(f.filename || ''));
  if (!m) return null; // a name outside the rule is skipped, as it is when the package is written
  const start = Number(m[1]);
  const end = Number(m[2]);
  if (f.lines !== end - start + 1) return { filename: f.filename, reason: 'lines' };
  if (f.start !== start || f.end !== end) return { filename: f.filename, reason: 'range' };
  if (f.ext !== `.${m[3].toLowerCase()}`) return { filename: f.filename, reason: 'ext' };
  return null;
};

/**
 * Verifies the original mass-draw package zip.
 * ⚠ No file is inflated twice: the winning lines are taken in the same pass that hashes it, then the bytes are dropped.
 * @param {Uint8Array} packageBytes the original package zip the user uploaded
 * @param {{manifest: object|string, winnerLines: number[]}} massJson mass.json from the bundle
 * @param {{onFile?: (info: {filename: string, index: number, total: number}) => void}} [opts] onFile is called once per entry actually inflated
 * @returns {Promise<{ok: boolean, packageHash: string, packageHashMatch: boolean|null,
 *   manifestMatch: boolean, manifestDiff: object|null, rangeMismatch: Array,
 *   fileHashMismatch: Array<{filename: string, expected: string, actual: string|null}>,
 *   merkleMatch: boolean, merkleRoot: string|null, expectedMerkleRoot: string|null,
 *   identities: Map<number, string>, missingLines: number[]}>}
 */
export const verifyMassPackage = async (packageBytes, massJson, opts = {}) => {
  const onFile = opts.onFile || (() => {});

  if (!packageBytes || packageBytes.length === 0) throw packageError('msg.package.empty');

  const summary = asObject(massJson && massJson.manifest);
  if (!summary) throw packageError('msg.package.massJsonNoManifest');

  const names = entryNames(packageBytes);
  // When manifest.json sits in a subfolder the data files are relative to that folder too, so its directory is the base
  const manifestName = names.find((n) => n === MANIFEST_NAME || n.endsWith(`/${MANIFEST_NAME}`));
  if (!manifestName) throw packageError('msg.package.manifestMissing');
  const baseDir = manifestName.slice(0, manifestName.length - MANIFEST_NAME.length);

  const manifestBytes = readEntry(packageBytes, manifestName);
  onFile({ filename: MANIFEST_NAME, index: 0, total: 0 });

  let manifest;
  try {
    manifest = JSON.parse(strFromU8(manifestBytes));
  } catch (e) {
    throw packageError('msg.package.manifestInvalidJson');
  }
  if (manifest.schema !== 'manifest') throw packageError('msg.package.manifestSchema', { value: String(manifest.schema) });
  if (!Array.isArray(manifest.files) || manifest.files.length < 1) throw packageError('msg.package.manifestNoFiles');

  // ① Compare against the summary written in the bundle
  const manifestDiff = summaryDiff(summary, manifest);

  // ② Hash of the whole package zip: the bundle's hashCode decides whether this is the very package the draw ran on
  const packageHash = bytesToHex(await sha256Bytes(packageBytes));
  const packageHashMatch = summary.hashCode == null ? null : packageHash === String(summary.hashCode);

  // ③ Group the winning lines by file, so they can be taken while that file is inflated
  const winnerLines = Array.isArray(massJson.winnerLines) ? massJson.winnerLines : [];
  const wantByFile = new Map();
  const missingLines = [];
  for (const raw of winnerLines) {
    const lineNo = Number(raw);
    const loc = Number.isFinite(lineNo) ? locateLine(manifest.files, lineNo) : null;
    if (!loc) {
      missingLines.push(raw);
      continue;
    }
    if (!wantByFile.has(loc.filename)) wantByFile.set(loc.filename, []);
    wantByFile.get(loc.filename).push({ lineNo, offset: loc.offset });
  }

  // ④ Inflate each file once: hash it and pull its winning lines
  const rangeMismatch = [];
  const fileHashMismatch = [];
  const identities = new Map();
  const hashes = [];
  const total = manifest.files.length;

  for (let i = 0; i < total; i++) {
    const f = manifest.files[i];
    const defect = rangeDefect(f);
    if (defect) rangeMismatch.push(defect);

    const entry = readEntry(packageBytes, `${baseDir}${f.filename}`);
    onFile({ filename: f.filename, index: i, total });

    if (!entry) {
      fileHashMismatch.push({ filename: f.filename, expected: f.sha256, actual: null });
      hashes.push(null);
      continue;
    }

    const hex = bytesToHex(await sha256Bytes(entry));
    hashes.push(hex);
    if (hex !== f.sha256) fileHashMismatch.push({ filename: f.filename, expected: f.sha256, actual: hex });

    const wants = wantByFile.get(f.filename);
    if (wants) {
      // Same line splitting as the writer: split on \n and strip the \r of a Windows CRLF
      const lines = strFromU8(entry).split(/\r?\n/);
      for (const { lineNo, offset } of wants) {
        const v = lines[offset];
        if (v == null) missingLines.push(lineNo);
        else identities.set(lineNo, v);
      }
    }
  }

  // ⑤ Merkle root: with even one file missing there is nothing to recompute
  const merkleRoot = hashes.includes(null) ? null : await merkleRootFromHexList(hashes);
  const expectedMerkleRoot = (manifest.aggregate && manifest.aggregate.merkleRoot) || null;
  const merkleMatch = merkleRoot != null && merkleRoot === expectedMerkleRoot;

  const manifestMatch = manifestDiff === null;
  const ok =
    manifestMatch &&
    packageHashMatch !== false &&
    rangeMismatch.length === 0 &&
    fileHashMismatch.length === 0 &&
    merkleMatch &&
    missingLines.length === 0;

  return {
    ok,
    packageHash,
    packageHashMatch,
    manifestMatch,
    manifestDiff,
    rangeMismatch,
    fileHashMismatch,
    merkleMatch,
    merkleRoot,
    expectedMerkleRoot,
    identities,
    missingLines,
  };
};

// ─────────────────────────────────────────────────────────────
// Package v2
// ─────────────────────────────────────────────────────────────

const REMOVED_NAME = 'removed.txt';
const MANIFEST_MAX_BYTES = 64 * 1024 * 1024;
// The manifest fields the bundle summary carries, plus aggregate.merkleRoot as merkleRoot
export const MASS_V2_SUMMARY_KEYS = ['createdAt', 'hashAlgo', 'chunk', 'totalLines', 'totalFiles', 'columns', 'delimiter', 'stats', 'removal'];

// JSON with sorted keys, so two objects compare by content and not by key order
const canonical = (v) => {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .filter((k) => v[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
};

/**
 * Structure rules of a v2 manifest: file names, contiguous ranges from line 1, totals, columns and removal.
 * @returns {string[]} the rules broken (empty when sound)
 */
export const manifestV2Defects = (m) => {
  const out = [];
  if (!m || m.schema !== 'manifest') out.push('schema');
  if (!m || Number(m.formatVersion) !== 2) out.push('formatVersion');
  if (!m || !Array.isArray(m.files) || m.files.length < 1) return out.concat('files');
  for (const f of m.files) {
    const match = RANGE_NAME.exec(String(f.filename || ''));
    if (!match || f.filename.includes('/')) out.push(`name:${f.filename}`);
    else if (rangeDefect(f)) out.push(`range:${f.filename}`);
    if (!Number.isInteger(f.bytes) || f.bytes < 0) out.push(`bytes:${f.filename}`);
    if (!/^[0-9a-f]{64}$/.test(String(f.sha256 || ''))) out.push(`sha256:${f.filename}`);
  }
  const sorted = m.files.slice().sort((a, b) => a.start - b.start);
  if (sorted[0].start !== 1) out.push('start');
  for (let i = 1; i < sorted.length; i++) if (sorted[i].start !== sorted[i - 1].end + 1) out.push(`gap:${sorted[i].filename}`);
  const sum = m.files.reduce((s, f) => s + Number(f.lines), 0);
  if (m.totalLines !== sum) out.push('totalLines');
  if (m.totalFiles !== m.files.length) out.push('totalFiles');
  const cols = m.columns;
  const colsOk =
    Array.isArray(cols) &&
    ((cols.length === 1 && cols[0] === 'entryData') || (cols.length === 2 && cols[0] === 'entryData' && cols[1] === 'uniqueData'));
  if (!colsOk) out.push('columns');
  if (m.delimiter !== '\t') out.push('delimiter');
  const r = m.removal;
  if (!r || typeof r !== 'object' || !Number.isInteger(r.removedLines) || (r.sha256 !== null && !/^[0-9a-f]{64}$/.test(String(r.sha256)))) {
    out.push('removal');
  }
  return out;
};

// Counts lines and hands over the wanted ones. A line ends at \n; bytes after the last \n make one more (partial) line.
const createLineScanner = (wants, onLine) => {
  let lineIdx = 0;
  let wi = 0;
  let cur = null;
  let tail = 0;
  const decoder = new TextDecoder('utf-8');
  return {
    push(bytes) {
      let pos = 0;
      while (pos < bytes.length) {
        const lf = bytes.indexOf(10, pos);
        const end = lf === -1 ? bytes.length : lf;
        const wanted = wi < wants.length && wants[wi].offset === lineIdx;
        if (wanted) (cur || (cur = [])).push(bytes.slice(pos, end));
        if (lf === -1) {
          tail += end - pos;
          return;
        }
        if (wanted) {
          const total = cur.reduce((s, b) => s + b.length, 0);
          const joined = new Uint8Array(total);
          let p = 0;
          for (const b of cur) {
            joined.set(b, p);
            p += b.length;
          }
          onLine(wants[wi].lineNo, decoder.decode(joined));
          cur = null;
          wi++;
        }
        tail = 0;
        lineIdx++;
        pos = lf + 1;
      }
    },
    get lines() {
      return lineIdx + (tail > 0 ? 1 : 0);
    },
  };
};

// A line is 'entryData', or 'entryData\tuniqueData' when the package has an entry-number column
const splitLineV2 = (text, hasUnique) => {
  const t = text.indexOf('\t');
  if (!hasUnique) return t === -1 ? { entryData: text } : null;
  if (t === -1) return null;
  return { entryData: text.slice(0, t), uniqueData: text.slice(t + 1) };
};

/**
 * Verifies a v2 package zip against mass.json v2, reading it by slices.
 * Order: ① manifest.json against the sealed manifest hash — on a difference nothing else is read;
 * ② manifest structure and the bundle's summary; ③ one pass over the zip: the zip hash, then every data file and
 * removed.txt inflated as a stream for sha256, byte and line counts, collecting the lines the bundle names;
 * ④ the merkle root and the candidate values.
 * ⚠ The zip hash alone differing is not a defect: it tells a re-compressed package from the original.
 * @param {Uint8Array|Blob} input the uploaded package
 * @param {object} massJson mass.json v2
 * @param {{chunkSize?: number, onProgress?: (info: {done: number, total: number, file?: string}) => void}} [opts]
 * @returns {Promise<object>} see the returned fields; lines maps a line number to {entryData, uniqueData?}
 */
export const verifyMassPackageV2 = async (input, massJson, opts = {}) => {
  const onProgress = opts.onProgress || (() => {});
  const source = byteSource(input);
  if (source.size === 0) throw packageError('msg.package.empty');

  const expectedManifestSha256 = String(massJson.manifestSha256 || '');
  const expectedZipSha256 = massJson.packageZipSha256 ? String(massJson.packageZipSha256) : null;
  const result = {
    formatVersion: 2,
    ok: false,
    sealMatch: false,
    manifestSha256: null,
    expectedManifestSha256,
    zipSha256: null,
    expectedZipSha256,
    zipHashMatch: null,
    structure: [],
    summaryMatch: false,
    extraEntries: [],
    missingEntries: [],
    fileHashMismatch: [],
    lineCountMismatch: [],
    merkleMatch: false,
    merkleRoot: null,
    expectedMerkleRoot: null,
    removedMatch: null,
    candidateMismatch: [],
    missingLines: [],
    manifest: null,
    lines: new Map(),
  };

  let directory;
  try {
    directory = await readCentralDirectory(source);
  } catch (e) {
    if (e && (e.cancelled || e.incomplete)) throw e;
    throw packageError('msg.package.notZip');
  }
  const named = directory.entries.filter((e) => !e.isDirectory);
  const manifestEntry = named.find((e) => e.name === MANIFEST_NAME || e.name.endsWith(`/${MANIFEST_NAME}`));
  if (!manifestEntry) throw packageError('msg.package.manifestMissing');
  const baseDir = manifestEntry.name.slice(0, manifestEntry.name.length - MANIFEST_NAME.length);

  // ① The sealed hash first: a different manifest means a different package, so no data file is read
  let manifestBytes;
  try {
    manifestBytes = await readEntryWhole(source, manifestEntry, MANIFEST_MAX_BYTES);
  } catch (e) {
    if (e && (e.cancelled || e.incomplete)) throw e;
    throw packageError('msg.package.manifestInvalidJson');
  }
  result.manifestSha256 = bytesToHex(await sha256Bytes(manifestBytes));
  result.sealMatch = result.manifestSha256 === expectedManifestSha256;
  onProgress({ done: 0, total: source.size, file: MANIFEST_NAME });
  if (!result.sealMatch) return result;

  let manifest;
  try {
    manifest = JSON.parse(strFromU8(manifestBytes));
  } catch (e) {
    throw packageError('msg.package.manifestInvalidJson');
  }
  result.manifest = manifest;

  // ② Structure, and the summary the bundle carries
  result.structure = manifestV2Defects(manifest);
  const summary = massJson.manifest || {};
  const want = {};
  const got = {};
  for (const key of MASS_V2_SUMMARY_KEYS) {
    want[key] = summary[key];
    got[key] = manifest[key];
  }
  want.merkleRoot = summary.merkleRoot;
  got.merkleRoot = manifest.aggregate ? manifest.aggregate.merkleRoot : undefined;
  // The bundle may tag each removal source with a record id of its own; the manifest never has one
  if (want.removal && Array.isArray(want.removal.sources)) {
    want.removal = {
      ...want.removal,
      sources: want.removal.sources.map((s) => {
        if (!s || typeof s !== 'object') return s;
        const { masterId, ...rest } = s;
        return rest;
      }),
    };
  }
  result.summaryMatch = canonical(want) === canonical(got);
  if (!Array.isArray(manifest.files)) return result;

  // Entry set: exactly manifest.json, the data files and removed.txt when the manifest names one
  const removal = manifest.removal || {};
  const expectedNames = new Set([MANIFEST_NAME, ...manifest.files.map((f) => String(f.filename))]);
  if (removal.sha256) expectedNames.add(REMOVED_NAME);
  const byName = new Map();
  for (const e of named) {
    const rel = e.name.startsWith(baseDir) ? e.name.slice(baseDir.length) : null;
    if (rel === null || !expectedNames.has(rel) || byName.has(rel)) result.extraEntries.push(e.name);
    else byName.set(rel, e);
  }
  for (const n of expectedNames) if (!byName.has(n)) result.missingEntries.push(n);

  // Lines the bundle names: every candidate and every winner line
  const hasUnique = Array.isArray(manifest.columns) && manifest.columns.includes('uniqueData');
  const candidates = Array.isArray(massJson.candidates) ? massJson.candidates : [];
  const wanted = new Set();
  for (const c of candidates) wanted.add(Number(c.line));
  for (const l of Array.isArray(massJson.winnerLines) ? massJson.winnerLines : []) wanted.add(Number(l));
  const wantByFile = new Map();
  for (const lineNo of wanted) {
    const loc = Number.isInteger(lineNo) ? locateLine(manifest.files, lineNo) : null;
    if (!loc) {
      result.missingLines.push(lineNo);
      continue;
    }
    if (!wantByFile.has(loc.filename)) wantByFile.set(loc.filename, []);
    wantByFile.get(loc.filename).push({ lineNo, offset: loc.offset });
  }
  for (const list of wantByFile.values()) list.sort((a, b) => a.offset - b.offset);

  // ③ One pass: zip hash plus every data file and removed.txt
  const actual = new Map();
  const targets = [];
  const addTarget = (rel, wants) => {
    const entry = byName.get(rel);
    if (!entry) return;
    const hash = createSha256();
    let bytes = 0;
    const scanner = createLineScanner(wants || [], (lineNo, text) => {
      const parts = splitLineV2(text, hasUnique);
      if (parts) result.lines.set(lineNo, parts);
    });
    let broken = false;
    let inner;
    try {
      inner = createEntryReader(entry, (data) => {
        hash.update(data);
        bytes += data.length;
        scanner.push(data);
      });
    } catch (e) {
      throw packageError('msg.package.zipMethod', { value: rel });
    }
    // Corrupt compressed data is a changed file, not a stopped check
    const reader = {
      push: (data) => {
        if (broken) return;
        try {
          inner.push(data);
        } catch (e) {
          broken = true;
        }
      },
      end: () => {
        if (broken) return;
        try {
          inner.end();
        } catch (e) {
          broken = true;
        }
      },
    };
    targets.push({ entry, reader, rel, done: () => actual.set(rel, broken ? null : { sha256: hash.hex(), bytes, lines: scanner.lines }) });
  };
  for (const f of manifest.files) addTarget(String(f.filename), wantByFile.get(String(f.filename)));
  if (removal.sha256) addTarget(REMOVED_NAME, null);

  const zipHash = createSha256();
  let lastFile = '';
  await scanZip(source, targets, {
    chunkSize: opts.chunkSize || DEFAULT_CHUNK,
    onBytes: (bytes) => zipHash.update(bytes),
    onEntryEnd: (target) => {
      target.done();
      lastFile = target.rel;
    },
    onProgress: (info) => onProgress({ ...info, file: lastFile }),
  });
  result.zipSha256 = zipHash.hex();
  result.zipHashMatch = expectedZipSha256 == null ? null : result.zipSha256 === expectedZipSha256;

  // Per-file comparison against the manifest
  const hashes = [];
  for (const f of manifest.files) {
    const a = actual.get(String(f.filename));
    if (!a) {
      hashes.push(null);
      if (byName.has(String(f.filename))) result.fileHashMismatch.push({ filename: f.filename, expected: f.sha256, actual: null });
      continue;
    }
    hashes.push(a.sha256);
    if (a.sha256 !== f.sha256 || a.bytes !== f.bytes) result.fileHashMismatch.push({ filename: f.filename, expected: f.sha256, actual: a.sha256 });
    if (a.lines !== f.lines) result.lineCountMismatch.push({ filename: f.filename, expected: f.lines, actual: a.lines });
  }
  if (removal.sha256) {
    const a = actual.get(REMOVED_NAME);
    result.removedMatch = !!a && a.sha256 === removal.sha256 && a.lines === removal.removedLines;
  }

  // ④ Merkle root over the hashes actually computed
  result.expectedMerkleRoot = (manifest.aggregate && manifest.aggregate.merkleRoot) || null;
  result.merkleRoot = hashes.includes(null) ? null : await merkleRootFromHexList(hashes);
  result.merkleMatch = result.merkleRoot != null && result.merkleRoot === result.expectedMerkleRoot;

  // The applicant value written for each candidate must be the package's own
  for (const c of candidates) {
    const row = result.lines.get(Number(c.line));
    if (!row) {
      if (!result.missingLines.includes(Number(c.line))) result.missingLines.push(Number(c.line));
      continue;
    }
    const written = c.entryData == null ? '' : String(c.entryData);
    if (written !== row.entryData) result.candidateMismatch.push(Number(c.line));
  }
  for (const l of wanted) if (!result.lines.has(l) && !result.missingLines.includes(l)) result.missingLines.push(l);

  result.ok =
    result.sealMatch &&
    result.structure.length === 0 &&
    result.summaryMatch &&
    result.extraEntries.length === 0 &&
    result.missingEntries.length === 0 &&
    result.fileHashMismatch.length === 0 &&
    result.lineCountMismatch.length === 0 &&
    result.merkleMatch &&
    result.removedMatch !== false &&
    result.candidateMismatch.length === 0 &&
    result.missingLines.length === 0;
  return result;
};
