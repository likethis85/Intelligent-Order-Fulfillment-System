// 从已有货盘导入坑位到当前货盘（新建货盘 / 复用往期版块）
//
// 规则：
//  - 只导入选中的版块；目标货盘已有同名版块时把坑位追加到该版块末尾，没有则新建一个版块（保持可见）
//  - 坑位/版块都生成新 id，避免和来源货盘（或同盘已有坑位）撞 id
//  - includeOverrides=true 时，把来源货盘里这些款号的手工调整一并带过来：
//    售价/马总价/翻单/面料/成本/尺码/颜色等 override、版块内按坑位 id 绑定的配色与颜色文案、
//    自定义款、计划翻单明细（plannedRestockItems / sampleRestockItems）、无面料不翻单标记、可售量覆盖
//  - 目标货盘里已经存在的同款 override 不覆盖（保留当前货盘的手工修改）
import type { Look, NoRestockItem, Tray, TraySection } from '../data/products';

export interface ImportSlotsOptions {
  sectionIds: string[];
  includeOverrides: boolean;
}

export interface ImportSlotsResult {
  tray: Tray;
  addedLooks: number;
  addedPids: number;
  addedSections: number;
}

// 按款号 pid 存的键控字段
const PID_MAP_FIELDS = [
  'fabricOverrides',
  'fabricNotes',
  'fabricHiddenLines',
  'restockOverrides',
  'restockShortNames',
  'priceOverrides',
  'priceSuffixOverrides',
  'costSuffixOverrides',
  'mpriceOverrides',
  'mcostOverrides',
  'stockOverrides',
  'costOverrides',
  'sizeRangeOverrides',
  'codeSuffixOverrides',
  'plannedRestockAllSkcs',
] as const;

// 按坑位 id 存的键控字段（导入后坑位换了新 id，需要跟着改名）
const LOOK_MAP_FIELDS = [
  'colorOverrideByLook',
  'colorCodesByLook',
  'colorFgByLook',
  'codeBgColorByLook',
  'codeFgColorByLook',
] as const;

const keyLower = (k: string) => k.toLowerCase();

function lowerKeyLookup(map: Record<string, unknown> | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!map) return out;
  for (const k of Object.keys(map)) {
    if (!out.has(keyLower(k))) out.set(keyLower(k), k);
  }
  return out;
}

/** 把 source 中 pid 属于 importedPids 的键加入 target（target 已有同款不覆盖） */
function mergePidMapField(
  target: Tray,
  source: Tray,
  field: typeof PID_MAP_FIELDS[number],
  importedLower: Set<string>,
): void {
  const sm = (source as unknown as Record<string, Record<string, unknown> | undefined>)[field];
  if (!sm) return;
  const tm = (target as unknown as Record<string, Record<string, unknown> | undefined>)[field];
  const tKeys = lowerKeyLookup(tm);
  let next: Record<string, unknown> | undefined;
  for (const [k, v] of Object.entries(sm)) {
    if (!importedLower.has(keyLower(k))) continue;
    if (tKeys.has(keyLower(k))) continue; // 目标已有：保留目标的手工修改
    if (!next) next = { ...(tm || {}) };
    next[k] = v;
  }
  if (next) (target as unknown as Record<string, unknown>)[field] = next;
}

/** 坑位 id 换了，按 lookId 存的配色/颜色文案一并迁移（目标已有新 id 就不覆盖） */
function mergeLookMapField(
  target: Tray,
  source: Tray,
  field: typeof LOOK_MAP_FIELDS[number],
  renames: Array<[string, string]>,
): void {
  const sm = (source as unknown as Record<string, Record<string, unknown> | undefined>)[field];
  if (!sm) return;
  const tm = (target as unknown as Record<string, Record<string, unknown> | undefined>)[field];
  let next: Record<string, unknown> | undefined;
  for (const [from, to] of renames) {
    if (!(from in sm) || sm[from] === undefined) continue;
    if (tm && Object.prototype.hasOwnProperty.call(tm, to)) continue;
    if (!next) next = { ...(tm || {}) };
    next[to] = sm[from];
  }
  if (next) (target as unknown as Record<string, unknown>)[field] = next;
}

function itemKey(field: 'plannedRestockItems' | 'sampleRestockItems' | 'noRestockItems', it: unknown): string {
  const o = (it || {}) as { pdt?: string; skc?: string; pieces?: number; days?: number };
  if (field === 'noRestockItems') return String(o.skc || '').toLowerCase();
  return `${String(o.pdt || '').toLowerCase()}|${String(o.skc || '').toLowerCase()}|${Number(o.pieces) || 0}|${Number(o.days) || 0}`;
}

function mergeItemArray(
  target: Tray,
  items: Array<{ pdt?: string; pid?: string }> | undefined,
  field: 'plannedRestockItems' | 'sampleRestockItems' | 'noRestockItems',
  importedLower: Set<string>,
): void {
  if (!Array.isArray(items) || items.length === 0) return;
  const existing = (target[field] as unknown[] | undefined) || [];
  const seen = new Set(existing.map((it) => itemKey(field, it)));
  const add: unknown[] = [];
  for (const it of items) {
    const pid = keyLower(String((it as { pdt?: string; pid?: string }).pdt ?? (it as { pid?: string }).pid ?? ''));
    if (!importedLower.has(pid)) continue;
    const k = itemKey(field, it);
    if (seen.has(k)) continue;
    seen.add(k);
    add.push(it);
  }
  if (add.length > 0) {
    (target as unknown as Record<string, unknown>)[field] = [...existing, ...add];
  }
}

export function importSlotsFromTray(
  target: Tray,
  source: Tray,
  opts: ImportSlotsOptions,
  makeId: (prefix: string) => string,
): ImportSlotsResult {
  const want = new Set(opts.sectionIds || []);
  const chosen = (source.sections || []).filter((s) => want.has(s.id));
  if (chosen.length === 0) return { tray: target, addedLooks: 0, addedPids: 0, addedSections: 0 };

  const lookRenames: Array<[string, string]> = [];
  const importedPids = new Set<string>();
  let addedLooks = 0;
  let addedSections = 0;
  let sections = [...(target.sections || [])];

  for (const srcSec of chosen) {
    const clonedLooks: Look[] = (srcSec.looks || []).map((look) => {
      const id = makeId('L');
      lookRenames.push([look.id, id]);
      addedLooks += 1;
      for (const pid of look.pids || []) importedPids.add(String(pid));
      const cloned: Look = { ...look, id, pids: [...(look.pids || [])] };
      if (look.userImgs) cloned.userImgs = { ...look.userImgs };
      if (look.restockShortNames) cloned.restockShortNames = { ...look.restockShortNames };
      return cloned;
    });
    const label = (srcSec.label || '').trim();
    const idx = sections.findIndex((s) => (s.label || '').trim() === label);
    if (idx >= 0) {
      sections = sections.map((s, i) => (i === idx
        ? { ...s, looks: [...(s.looks || []), ...clonedLooks], visible: true }
        : s));
    } else {
      const newSec: TraySection = { ...srcSec, id: makeId('s'), visible: true, looks: clonedLooks };
      sections.push(newSec);
      addedSections += 1;
    }
  }

  const next: Tray = { ...target, sections };

  if (opts.includeOverrides && importedPids.size > 0) {
    const importedLower = new Set([...importedPids].map(keyLower));
    for (const field of PID_MAP_FIELDS) mergePidMapField(next, source, field, importedLower);
    for (const field of LOOK_MAP_FIELDS) mergeLookMapField(next, source, field, lookRenames);
    mergeItemArray(next, source.plannedRestockItems as Array<{ pdt?: string }> | undefined, 'plannedRestockItems', importedLower);
    mergeItemArray(next, source.sampleRestockItems as Array<{ pdt?: string }> | undefined, 'sampleRestockItems', importedLower);
    mergeItemArray(next, source.noRestockItems as NoRestockItem[] | undefined, 'noRestockItems', importedLower);

    // 自定义款（未入库款）
    if (source.customProducts) {
      const targetCustom = { ...(next.customProducts || {}) };
      const seenCustom = new Set(Object.keys(targetCustom).map(keyLower));
      let changed = false;
      for (const [k, v] of Object.entries(source.customProducts)) {
        if (!importedLower.has(keyLower(k)) || seenCustom.has(keyLower(k))) continue;
        targetCustom[k] = { ...v };
        seenCustom.add(keyLower(k));
        changed = true;
      }
      if (changed) next.customProducts = targetCustom;
    }

    // 可售量覆盖：键为 `${pid}|${颜色}`
    if (source.sellableOverrides) {
      const targetSell = { ...(next.sellableOverrides || {}) };
      const seenSell = new Set(Object.keys(targetSell).map(keyLower));
      let changed = false;
      for (const [k, v] of Object.entries(source.sellableOverrides)) {
        const pid = keyLower(k.split('|')[0] || '');
        if (!importedLower.has(pid) || seenSell.has(keyLower(k))) continue;
        targetSell[k] = v;
        seenSell.add(keyLower(k));
        changed = true;
      }
      if (changed) next.sellableOverrides = targetSell;
    }
  }

  return { tray: next, addedLooks, addedPids: importedPids.size, addedSections };
}
