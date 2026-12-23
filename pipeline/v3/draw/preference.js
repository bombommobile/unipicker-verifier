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

// Preference draw — assigns each entrant one of the items they listed (1st..10th), then backup winners.
// ⚠ Consumes no randomness. Order comes only from the rids already assigned: entrant rid (draw order, one-pool
//   backups) and win-setting rid (filling the seats left).

import { FIELD_ID } from '../../fieldId.js';
import { PREFERENCE_ASSIGN_METHOD, PREFERENCE_MAX_COUNT, PRESALE_PRELIMINARY_ORDER_ID } from '../../constants.js';
import { sortByFields } from '../sort.js';
import { sortGroupWinSettingList, WIN_SETTING_ORDER } from '../grouping.js';
import { assignGroupWinFields, assignWinnerCommon, assignWinnerEntryType, blocksRewin, notifyDraw, reserveGroupKeyOrder } from './shared.js';
import { sortWinnerList } from './sortWinners.js';

const PREFERENCE_FIELD_IDS = [
  FIELD_ID.PREFERENCE_1,
  FIELD_ID.PREFERENCE_2,
  FIELD_ID.PREFERENCE_3,
  FIELD_ID.PREFERENCE_4,
  FIELD_ID.PREFERENCE_5,
  FIELD_ID.PREFERENCE_6,
  FIELD_ID.PREFERENCE_7,
  FIELD_ID.PREFERENCE_8,
  FIELD_ID.PREFERENCE_9,
  FIELD_ID.PREFERENCE_10,
].slice(0, PREFERENCE_MAX_COUNT);

// Preference rank recorded for a seat filled from the seats left
export const PREFERENCE_RANK_REMAIN = 0;

// Item names compare after trimming both ends only; inner spacing and case still count
const normalizeItemName = (value) => (value === undefined || value === null ? '' : String(value).trim());

const groupOf = (row) => row[FIELD_ID.ENTRY_TYPE] || FIELD_ID.NONE;

// An entrant's preferences, ending at the first blank
const preferencesOf = (entry) => {
  const list = [];
  for (const id of PREFERENCE_FIELD_IDS) {
    const name = normalizeItemName(entry[id]);
    if (name === '') break;
    list.push(name);
  }
  return list;
};

const countOf = (row) => {
  const count = Number(row ? row[FIELD_ID.WIN_COUNT] : 0);
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
};

/**
 * Assigns preferences without touching the rows passed in.
 * @param {{ entryList: Array, winSettingList: Array, preliminaryList?: Array }} input
 * @param {{ assignMethod?: string, remainAutoAssign?: boolean, preliminaryUse?: boolean, preliminaryOrderAll?: boolean,
 *   preliminaryAllLoser?: boolean, sortOrderType?: number, blockDuplicate?: boolean }} [opts]
 * @returns {{ results: Array<{ entry, entryType, drawOrderNo, winSetting, winEntryGroup, preferenceRank, preliminaryNo,
 *   preliminarySetting }> }} one per entrant, in overall draw order. preferenceRank: 1..10, 0 for a seat left, null otherwise
 */
export const assignPreferences = (input, opts = {}) => {
  const entryList = input.entryList || [];
  const winSettingList = input.winSettingList || [];
  const preliminaryList = input.preliminaryList || [];
  const sortOrderType = opts.sortOrderType === 1 ? 1 : 0;
  const isFirstChoice = opts.assignMethod === PREFERENCE_ASSIGN_METHOD.FIRST_CHOICE.id;

  // Draw order — the same entrant sort as the group draw; numbered from 1 within each group
  const sortedEntries = sortByFields([...entryList], sortOrderType, FIELD_ID.R_ID, FIELD_ID.SEQ);
  const results = [];
  const resultsByGroup = new Map();
  for (const entry of sortedEntries) {
    const entryType = groupOf(entry);
    if (!resultsByGroup.has(entryType)) resultsByGroup.set(entryType, []);
    const groupResults = resultsByGroup.get(entryType);
    const result = {
      entry,
      entryType,
      drawOrderNo: groupResults.length + 1,
      winSetting: null,
      winEntryGroup: null,
      preferenceRank: null,
      preliminaryNo: null,
      preliminarySetting: null,
    };
    groupResults.push(result);
    results.push(result);
  }
  const preferencesByResult = new Map(results.map((result) => [result, preferencesOf(result.entry)]));

  // Seats left per win-setting row, looked up by name within the entrant's own group only
  const remain = new Map();
  const seatsByGroup = new Map();
  for (const row of winSettingList) {
    remain.set(row, countOf(row));
    const entryType = groupOf(row);
    if (!seatsByGroup.has(entryType)) seatsByGroup.set(entryType, new Map());
    const byName = seatsByGroup.get(entryType);
    const name = normalizeItemName(row[FIELD_ID.ENTRY_GROUP]);
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(row);
  }

  const findOpenSeat = (entryType, name) => {
    const byName = seatsByGroup.get(entryType);
    const rows = byName ? byName.get(name) : null;
    if (!rows) return null;
    return rows.find((row) => remain.get(row) > 0) || null;
  };

  // One seat or backup number per person: entries sharing a duplicate state (dupInfo) count as one person.
  // ⚠ dupInfo is compared by reference only and never written here.
  const takenPersons = new Set();
  const personOf = (result) => (opts.blockDuplicate && result.entry.dupInfo) || null;
  const isTaken = (result) => {
    const person = personOf(result);
    return person !== null && takenPersons.has(person);
  };
  const take = (result) => {
    const person = personOf(result);
    if (person !== null) takenPersons.add(person);
  };

  // One seat per entry — the only place a seat is taken
  const assign = (result, row, rank) => {
    remain.set(row, remain.get(row) - 1);
    result.winSetting = row;
    result.winEntryGroup = row[FIELD_ID.ENTRY_GROUP];
    result.preferenceRank = rank;
    take(result);
  };

  // Walked in overall draw order; seats are per group, so this equals walking each group in turn
  if (isFirstChoice) {
    // Round k: every entrant still without a seat, in draw order, tries their k-th preference
    for (let k = 0; k < PREFERENCE_FIELD_IDS.length; k++) {
      for (const result of results) {
        if (result.winSetting || isTaken(result)) continue;
        const preferences = preferencesByResult.get(result);
        if (k >= preferences.length) continue;
        const row = findOpenSeat(result.entryType, preferences[k]);
        if (row) assign(result, row, k + 1);
      }
    }
  } else {
    // One entrant at a time, the first preference with a seat left
    for (const result of results) {
      if (isTaken(result)) continue;
      const preferences = preferencesByResult.get(result);
      for (let k = 0; k < preferences.length; k++) {
        const row = findOpenSeat(result.entryType, preferences[k]);
        if (row) {
          assign(result, row, k + 1);
          break;
        }
      }
    }
  }

  // Seats left go to entrants without one, rows in win-setting rid order (seed direction)
  if (opts.remainAutoAssign) {
    // ⚠ sortGroupWinSettingList writes counters onto the rows it gets, so it gets copies
    const originOf = new Map();
    const copies = winSettingList.map((row) => {
      const copy = { ...row, [FIELD_ID.ENTRY_TYPE]: groupOf(row) };
      originOf.set(copy, row);
      return copy;
    });
    const orderedByGroup = sortGroupWinSettingList(copies, WIN_SETTING_ORDER.SEED_DIRECTED_RANDOM, sortOrderType);
    const rowsByGroup = new Map();
    for (const [entryType, ordered] of orderedByGroup) rowsByGroup.set(entryType, ordered.list.map((copy) => originOf.get(copy)));

    for (const result of results) {
      if (result.winSetting || isTaken(result)) continue;
      const rows = rowsByGroup.get(result.entryType);
      if (!rows) continue;
      const row = rows.find((r) => remain.get(r) > 0);
      if (row) assign(result, row, PREFERENCE_RANK_REMAIN);
    }
  }

  // Backup winners — numbered 1, 2, 3 … in draw order among those without a seat; one pool or per group
  if (opts.preliminaryUse) {
    const numbering = new Map();
    const numberingOf = (key) => {
      if (!numbering.has(key)) {
        const row = (opts.preliminaryOrderAll
          ? preliminaryList.find((r) => r[FIELD_ID.ENTRY_TYPE] === FIELD_ID.PRELIMINARY_ALL)
          : preliminaryList.find((r) => groupOf(r) === key)) || null;
        numbering.set(key, { row, limit: opts.preliminaryAllLoser ? Infinity : countOf(row), next: 1 });
      }
      return numbering.get(key);
    };
    for (const result of results) {
      if (result.winSetting || isTaken(result)) continue;
      const slot = numberingOf(opts.preliminaryOrderAll ? FIELD_ID.PRELIMINARY_ALL : result.entryType);
      if (slot.next > slot.limit) continue;
      result.preliminaryNo = slot.next++;
      result.preliminarySetting = slot.row;
      take(result);
    }
  }

  return { results };
};

// Records one winner in the group draw's single-win order and returns the same row shape.
// winnerOrder, when given, replaces the row counter (main winners carry their draw order).
const recordWinner = (input, entry, winSetting, labels, winnerOrder) => {
  const { winEntryGroup, winEntryGroupSeq, winGroupKey } = assignWinnerCommon(input, entry, winSetting, labels);
  assignGroupWinFields(entry, false, { winEntryGroup, winEntryGroupSeq, winGroupKey });
  assignWinnerEntryType(input, entry, winSetting, labels);
  if (winnerOrder !== undefined) entry[FIELD_ID.WINNER_ORDER] = winnerOrder;
  return {
    ...entry,
    [FIELD_ID.WIN_ENTRY_GROUP_SEQ]: winEntryGroupSeq,
    [FIELD_ID.WIN_LIST_ENTRY_GROUP]: winEntryGroup,
    [FIELD_ID.GROUP_KEY]: winGroupKey,
  };
};

// Backup row for a group that has none (every loser a backup); its seq is the group's first win-setting seq
const makeFallbackPreliminaryRow = (winSettingList, entryType) => {
  const seqs = winSettingList.filter((row) => groupOf(row) === entryType).map((row) => Number(row[FIELD_ID.SEQ]) || 0);
  return {
    [FIELD_ID.SEQ]: seqs.length > 0 ? Math.min(...seqs) : 0,
    [FIELD_ID.ENTRY_TYPE]: entryType,
    [FIELD_ID.ENTRY_GROUP]: FIELD_ID.NONE,
    [FIELD_ID.GROUP_KEY]: `${entryType}${FIELD_ID.GROUP_KEY_SEPARATOR}${FIELD_ID.NONE}`,
    [FIELD_ID.WIN_COUNT]: 0,
    [FIELD_ID.IS_PRELIMINARY]: true,
    [FIELD_ID.WINNER_ORDER]: 0,
    [FIELD_ID.WINNER_COUNT]: 0,
  };
};

/**
 * Preference draw — assign, record winners and backups, then sort. Backups are settled here, not in the general backup stage.
 * @param {object} input draw material (entryList, winSettingList(ByType), preliminaryList(ByType), setting, categoryInfo)
 * @param {object} out winnerList, winnerListByGroupKey, sortOrderType
 * @param {object} opts assignPreferences options without sortOrderType (read from out) and blockDuplicate (from setting)
 * @param {{ preliminary: string, all: string }} labels
 * @param {object} [obs] observation only
 */
export const preferenceDraw = (input, out, opts, labels, obs) => {
  reserveGroupKeyOrder(out.winnerListByGroupKey, input.winSettingListByType);
  if (opts.preliminaryUse) reserveGroupKeyOrder(out.winnerListByGroupKey, input.preliminaryListByType);
  notifyDraw(obs);

  const counterRows = opts.preliminaryUse ? [...input.winSettingList, ...input.preliminaryList] : input.winSettingList;
  for (const row of counterRows) {
    row[FIELD_ID.WINNER_ORDER] = 0;
    row[FIELD_ID.WINNER_COUNT] = 0;
  }

  const { results } = assignPreferences(
    { entryList: input.entryList, winSettingList: input.winSettingList, preliminaryList: input.preliminaryList },
    { ...opts, sortOrderType: out.sortOrderType, blockDuplicate: blocksRewin(input.setting) },
  );

  const winners = [];
  for (const result of results) {
    const entry = result.entry;
    entry[FIELD_ID.DRAW_ORDER_NO] = result.drawOrderNo;
    entry[FIELD_ID.WIN_PREFERENCE_RANK] = result.preferenceRank;
    if (result.winSetting) winners.push(recordWinner(input, entry, result.winSetting, labels, result.drawOrderNo));
  }

  // ⚠ Backups are recorded in backup-number order so the row counter's "backup N" equals that number
  const fallbackRows = new Map();
  const preliminaryRowOf = (result) => {
    if (result.preliminarySetting) return result.preliminarySetting;
    const entryType = opts.preliminaryOrderAll ? FIELD_ID.PRELIMINARY_ALL : result.entryType;
    if (!fallbackRows.has(entryType)) fallbackRows.set(entryType, makeFallbackPreliminaryRow(input.winSettingList, entryType));
    return fallbackRows.get(entryType);
  };
  const preliminaries = results
    .filter((result) => result.preliminaryNo !== null)
    .sort((a, b) => a.preliminaryNo - b.preliminaryNo)
    .map((result) => recordWinner(input, result.entry, preliminaryRowOf(result), labels));

  // Main winners by item input order then draw order; backups after them, sorted as the backup stage sorts
  const orderAll = !!opts.preliminaryOrderAll;
  out.winnerList = out.winnerList
    .concat(sortWinnerList(winners, input.categoryInfo, orderAll, false, input))
    .concat(sortWinnerList(preliminaries, { id: PRESALE_PRELIMINARY_ORDER_ID }, orderAll, false, input));
};
