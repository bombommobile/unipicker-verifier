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

// Mass-entrant draw — entrants arrive as bulk lines, so a winner is a line number until identity is filled in.
// Bulk package v2 (manifest formatVersion 2) takes massDrawV2; any other package keeps the v1 path unchanged.

import { FIELD_ID } from '../../fieldId.js';
import { PRELIMINARY_ORDER_TYPE, PRESALE_PRELIMINARY_ORDER_ID } from '../../constants.js';
import { sortByFields } from '../sort.js';
import { sortGroupWinSettingList, WIN_SETTING_ORDER } from '../grouping.js';
import { floydSample, floydSampleFromRemaining } from '../../../core/drawAlgorithms.js';
import { drawGroupWinners } from './group.js';
import {
  blocksRewin,
  createSharedDupState,
  drawnNumberOf,
  limitsRewinCount,
  logDraw,
  notifyDraw,
  reserveGroupKeyOrder,
} from './shared.js';
import { sortWinnerList } from './sortWinners.js';

// ─────────────────────────────────────────────────────────────
// Mass-entrant draw
// ─────────────────────────────────────────────────────────────

// Wrap the numbers Floyd sampling picked into the entry objects the rest of the logic expects.
const sampleWithoutReplacement = (rand, obs, N, k) => {
  const winners = floydSample(rand, N, k, ({ t, picked, collision, log }) => {
    log.push(`당첨번호 = [${t}]`);
    if (collision) log.push(`중복처리 = [${picked}]`);
    logDraw(obs, log.join(' '));
  });
  return winners.map((picked, index) => ({
    [FIELD_ID.ORIGIN_SORT_NO]: index,
    [FIELD_ID.ENTRY_TYPE]: FIELD_ID.NONE,
    [FIELD_ID.ENTRY_ESSENTIAL_DATA]: picked,
  }));
};

// Hand the drawn numbers out over the subgroups — the same assignment the group draw uses.
const drawMassWinners = (input, out, winRandLines, isWinner, labels) => {
  const winSettingList = isWinner ? input.winSettingList : input.preliminaryList;
  const winSettingListByType = isWinner ? input.winSettingListByType : input.preliminaryListByType;
  // ⚠ Mutates out.winnerListByGroupKey in place — no reassignment here.
  const { isEntryTypeAll } = reserveGroupKeyOrder(out.winnerListByGroupKey, winSettingListByType);

  const useWinSettingOrderWinner = input.categoryInfo.useWinSettingOrderWinner;
  // An in-order draw does not shuffle — fixed to input seq order
  const winSettingOrder = useWinSettingOrderWinner ? WIN_SETTING_ORDER.SEQ_ASCENDING : WIN_SETTING_ORDER.SEED_DIRECTED_RANDOM;
  const groupWinSettingList = sortGroupWinSettingList(winSettingList, winSettingOrder, out.sortOrderType);

  const _winnerList = drawGroupWinners(input, winRandLines, groupWinSettingList, isEntryTypeAll, labels);

  const orderCategoryInfo = isWinner ? input.categoryInfo : { id: PRESALE_PRELIMINARY_ORDER_ID };
  const orderPreliminaryAll = input.setting.preliminaryOrderDrawingMethod === PRELIMINARY_ORDER_TYPE.ALL.id;
  const winnerList = sortWinnerList(_winnerList, orderCategoryInfo, orderPreliminaryAll, false, input);
  out.winnerList = out.winnerList.concat(winnerList);
};

// Mass-entrant draw — draw as many numbers as winners plus backups, then slice: the first part becomes the
// winners and the rest, if backups are drawn at all, becomes the backup winners.
export const massDraw = (input, rand, out, entryCount, labels, obs) => {
  if (input.mass && Number(input.mass.formatVersion) === 2) {
    notifyDraw(obs);
    massDrawV2(input, rand, out, labels, obs, input.mass.manifest);
    return;
  }
  const winSettingCount = input.winSettingCount;
  const winSettingTotalCount = input.winSettingTotalCount;

  notifyDraw(obs);
  const winRandLines = sampleWithoutReplacement(rand, obs, entryCount, winSettingTotalCount);

  let sortWinLines = winRandLines;
  if (input.categoryInfo.isMassDrawAddRandSort) {
    // Give the drawn numbers a rid and sort them the way the ordinary path does
    for (const info of winRandLines) info[FIELD_ID.R_ID] = rand.next();
    sortWinLines = sortByFields([...winRandLines], out.sortOrderType, FIELD_ID.R_ID, FIELD_ID.ORIGIN_SORT_NO);
    logDraw(obs, `당첨번호 난수 정렬 리스트 정렬 타입 = [${out.sortOrderType === 0 ? '오름차순' : '내림차순'}]`);
    if (input.categoryInfo.rankUse) {
      for (let l = 0; l < sortWinLines.length; l++) {
        const sortWin = sortWinLines[l];
        logDraw(obs, `당첨번호 = [${drawnNumberOf(sortWin)}] 정렬난수 = [${sortWin[FIELD_ID.R_ID]}] No = [${sortWin[FIELD_ID.ORIGIN_SORT_NO]}]`);
      }
    }
  }

  drawMassWinners(input, out, sortWinLines.slice(0, winSettingCount), true, labels);

  if (input.categoryInfo.preliminaryPossible && input.setting.preliminaryOrderDrawingUse === true) {
    drawMassWinners(input, out, sortWinLines.slice(winSettingCount), false, labels);
  }
};

// ─────────────────────────────────────────────────────────────
// Bulk package v2 draw
// ─────────────────────────────────────────────────────────────
// Per stage: first sample Floyd(M, min(slots, M)) → rid sort → read the new lines and link applicant state → assign
// with the ordinary re-win verdict. When the queue runs dry with slots open, sample k = min(M, open) more from the
// lines not drawn yet, rid-sort them and append. Stop when the slots are full, M is 0 or the assignment cap is hit.
// The winner stage runs to the end before the backup stage, which draws only from lines never drawn.
// ⚠ RNG order: winner first Floyd → rid → [refill Floyd → rid]* → backup first Floyd → rid → [refill Floyd → rid]*.

const MASS_STAGE = Object.freeze({ WINNER: 'winner', PRELIMINARY: 'preliminary' });

// Assignment cap — Σ applicants × min(L, entries); L = 1 when re-winning is barred, N with an N-per-person limit.
// Anything else has no cap. ⚠ It must never be lower than what the verdict could still allow.
const massAssignmentCap = (setting, manifest, checkApplicant) => {
  if (!checkApplicant) return Infinity;
  let perApplicant;
  if (setting.duplicateWinLimitUse === FIELD_ID.IMPOSSIBLE) perApplicant = 1;
  else if (limitsRewinCount(setting)) {
    const limit = Number(setting.duplicateWinnerCount);
    if (!Number.isFinite(limit)) return Infinity;
    perApplicant = Math.max(1, Math.ceil(limit));
  } else return Infinity;

  const histogram = manifest.stats && manifest.stats.entriesHistogram;
  if (!histogram || Object.keys(histogram).length < 1) return Infinity;
  let cap = 0;
  for (const [entries, applicants] of Object.entries(histogram)) {
    cap += Number(applicants) * Math.min(perApplicant, Number(entries));
  }
  return Number.isFinite(cap) ? cap : Infinity;
};

const massOpenSlotsOf = (groupWinSettingList, entryKey) => {
  const group = groupWinSettingList.get(entryKey);
  if (!group) return 0;
  let open = 0;
  for (const winSetting of group.list) {
    open += Math.max(0, Number(winSetting[FIELD_ID.WIN_COUNT]) - Number(winSetting[FIELD_ID.WINNER_COUNT]));
  }
  return open;
};

const mergeAscending = (a, b) => {
  const merged = new Array(a.length + b.length);
  let i = 0;
  let j = 0;
  let m = 0;
  while (i < a.length && j < b.length) merged[m++] = a[i] < b[j] ? a[i++] : b[j++];
  while (i < a.length) merged[m++] = a[i++];
  while (j < b.length) merged[m++] = b[j++];
  return merged;
};

// One round: Floyd over the lines left → rid and sort → read the lines and link applicant state
const drawMassRound = (ctx, stage, k, isFirstRound) => {
  const { rand, obs, out, N } = ctx;
  const M = N - ctx.drawn.length;
  const isRemapped = ctx.drawn.length > 0;
  ctx.round += 1;
  const roundNo = ctx.round;
  logDraw(obs, `${stage === MASS_STAGE.WINNER ? '당첨' : '예비'} 단계 ${isFirstRound ? '1차' : '보충'} 표본추출 = [${k}] 남은 줄 = [${M}]`);

  const lines = floydSampleFromRemaining(rand, N, ctx.drawn, k, ({ t, picked, collision, value, log }) => {
    if (!isRemapped) {
      log.push(`당첨번호 = [${t}]`);
      if (collision) log.push(`중복처리 = [${picked}]`);
    } else {
      log.push(`남은 줄 순번 = [${t}]`);
      if (collision) log.push(`중복처리 = [${picked}]`);
      log.push(`당첨번호 = [${value}]`);
    }
    logDraw(obs, log.join(' '));
  });
  ctx.drawn = mergeAscending(ctx.drawn, [...lines].sort((a, b) => a - b));

  // The sequence number carries on across rounds and stages; rids are given in Floyd's pick order
  const candidates = lines.map((line) => ({
    [FIELD_ID.ORIGIN_SORT_NO]: ctx.nextSortNo++,
    [FIELD_ID.ENTRY_TYPE]: FIELD_ID.NONE,
    [FIELD_ID.ENTRY_ESSENTIAL_DATA]: line,
  }));
  for (const candidate of candidates) candidate[FIELD_ID.R_ID] = rand.next();
  const sorted = sortByFields([...candidates], out.sortOrderType, FIELD_ID.R_ID, FIELD_ID.ORIGIN_SORT_NO);
  logDraw(obs, `당첨번호 난수 정렬 리스트 정렬 타입 = [${out.sortOrderType === 0 ? '오름차순' : '내림차순'}]`);
  for (const candidate of sorted) {
    logDraw(obs, `당첨번호 = [${drawnNumberOf(candidate)}] 정렬난수 = [${candidate[FIELD_ID.R_ID]}] No = [${candidate[FIELD_ID.ORIGIN_SORT_NO]}]`);
  }

  for (const candidate of sorted) {
    const line = drawnNumberOf(candidate);
    const row = ctx.lookupLine(line);
    const entryData = row.entryData === undefined || row.entryData === null ? '' : String(row.entryData);
    candidate[FIELD_ID.ENTRY_DATA] = entryData;
    candidate[FIELD_ID.ENTRY_UNIQUE_DATA] = ctx.hasUnique && row.uniqueData !== undefined && row.uniqueData !== null ? String(row.uniqueData) : '';
    if (ctx.checkApplicant) {
      let dupInfo = ctx.dupInfoByApplicant.get(entryData);
      if (!dupInfo) {
        dupInfo = createSharedDupState();
        ctx.dupInfoByApplicant.set(entryData, dupInfo);
      }
      // ⚠ The same reference, never a copy — one applicant's win has to be visible to the rest
      candidate.dupInfo = dupInfo;
    }
    const record = { line, entryData, stage, round: roundNo, result: null };
    out.massCandidates.push(record);
    ctx.recordByLine.set(line, record);
  }
  return sorted;
};

// One stage. ⚠ The subgroup map is built once per stage and reused across refills — rebuilding it resets the counts.
const runMassStage = (ctx, isWinner) => {
  const { input, out, obs } = ctx;
  const stage = isWinner ? MASS_STAGE.WINNER : MASS_STAGE.PRELIMINARY;
  const winSettingList = isWinner ? input.winSettingList : input.preliminaryList;
  const winSettingListByType = isWinner ? input.winSettingListByType : input.preliminaryListByType;
  const { isEntryTypeAll } = reserveGroupKeyOrder(out.winnerListByGroupKey, winSettingListByType);

  const useWinSettingOrderWinner = input.categoryInfo.useWinSettingOrderWinner;
  const winSettingOrder = useWinSettingOrderWinner ? WIN_SETTING_ORDER.SEQ_ASCENDING : WIN_SETTING_ORDER.SEED_DIRECTED_RANDOM;
  const groupWinSettingList = sortGroupWinSettingList(winSettingList, winSettingOrder, out.sortOrderType);
  const entryKey = isEntryTypeAll ? FIELD_ID.PRELIMINARY_ALL : FIELD_ID.NONE;

  const stageWinners = [];
  let queue = [];
  let head = 0;
  let isFirstRound = true;

  for (;;) {
    const open = massOpenSlotsOf(groupWinSettingList, entryKey);
    if (open < 1) break;
    if (ctx.assigned >= ctx.cap) {
      logDraw(obs, `조기 종료 상한 도달 = [${ctx.cap}] 배정 = [${ctx.assigned}]`);
      break;
    }

    // Draw only when the queue is empty. Without an applicant check there is the first round only.
    if (head >= queue.length) {
      const M = ctx.N - ctx.drawn.length;
      if (M < 1) break;
      if (!isFirstRound && !ctx.checkApplicant) break;
      queue = drawMassRound(ctx, stage, Math.min(M, open), isFirstRound);
      head = 0;
      isFirstRound = false;
      continue;
    }

    const candidate = queue[head++];
    const line = drawnNumberOf(candidate);
    const record = ctx.recordByLine.get(line);
    const won = drawGroupWinners(input, [candidate], groupWinSettingList, isEntryTypeAll, ctx.labels);
    if (won.length > 0) {
      for (const winner of won) stageWinners.push(winner);
      ctx.assigned += won.length;
      record.result = 'win';
      const entryData = candidate[FIELD_ID.ENTRY_DATA];
      if (ctx.checkApplicant && !ctx.winLineByApplicant.has(entryData)) ctx.winLineByApplicant.set(entryData, line);
    } else if (candidate.dupInfo && candidate.dupInfo.hasWonBefore) {
      const sameAsWinnerLine = ctx.winLineByApplicant.get(candidate[FIELD_ID.ENTRY_DATA]);
      out.massSkipped.push({ line, sameAsWinnerLine });
      record.result = 'skip';
      logDraw(obs, `기당첨 건너뜀 = [${line}] 같은 응모자 당첨 줄 = [${sameAsWinnerLine}]`);
    } else {
      record.result = 'skip';
      logDraw(obs, `배정 안 됨 = [${line}]`);
    }
  }

  // Candidates left by an early stop: drawn but unused, and out of the next stage as well
  for (; head < queue.length; head++) {
    const line = drawnNumberOf(queue[head]);
    ctx.recordByLine.get(line).result = 'unused';
    logDraw(obs, `뽑혔으나 쓰이지 않은 줄 = [${line}]`);
  }

  const vacancy = massOpenSlotsOf(groupWinSettingList, entryKey);
  out.massVacancy[stage] = vacancy;
  if (vacancy > 0) logDraw(obs, `${isWinner ? '당첨' : '예비'} 단계 빈자리 = [${vacancy}]`);

  const orderCategoryInfo = isWinner ? input.categoryInfo : { id: PRESALE_PRELIMINARY_ORDER_ID };
  const orderPreliminaryAll = input.setting.preliminaryOrderDrawingMethod === PRELIMINARY_ORDER_TYPE.ALL.id;
  const winnerList = sortWinnerList(stageWinners, orderCategoryInfo, orderPreliminaryAll, false, input);
  out.winnerList = out.winnerList.concat(winnerList);
};

/**
 * Bulk package v2 draw.
 * Out: out.winnerList (entryData = applicant value, entryUniqueData = entry number or ''), out.massSkipped [{line, sameAsWinnerLine}],
 *   out.massCandidates [{line, entryData, stage, round, result}],
 *   out.massVacancy {winner, preliminary}.
 * @param {object} manifest the sealed package manifest — totalLines, columns and stats.entriesHistogram are read
 */
export const massDrawV2 = (input, rand, out, labels, obs, manifest) => {
  if (typeof input.lookupMassLine !== 'function') throw new Error('bulk v2: a line lookup is required');
  const N = Number(manifest && manifest.totalLines);
  if (!Number.isInteger(N) || N <= 0) throw new Error('bulk v2: totalLines is not a positive integer');

  // Every package carries the applicant value (entryData); only entry-number packages add uniqueData
  const hasUnique = Array.isArray(manifest.columns) && manifest.columns.includes('uniqueData');
  const checkApplicant = blocksRewin(input.setting);

  const ctx = {
    input,
    rand,
    out,
    labels,
    obs,
    N,
    lookupLine: input.lookupMassLine,
    hasUnique,
    checkApplicant,
    cap: massAssignmentCap(input.setting, manifest, checkApplicant),
    drawn: [],
    nextSortNo: 0,
    round: 0,
    assigned: 0,
    dupInfoByApplicant: new Map(),
    winLineByApplicant: new Map(),
    recordByLine: new Map(),
  };
  out.massSkipped = [];
  out.massCandidates = [];
  out.massVacancy = { [MASS_STAGE.WINNER]: 0, [MASS_STAGE.PRELIMINARY]: 0 };

  runMassStage(ctx, true);

  if (input.categoryInfo.preliminaryPossible && input.setting.preliminaryOrderDrawingUse === true) {
    runMassStage(ctx, false);
  }
};
