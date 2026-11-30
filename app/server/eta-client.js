// 成衣采购单的「协议到货日期」→ 每个款号取最早待收货的那一单
//
// 数据源（按优先级）：
//   1. 聚水潭 /open/purchase/query（JST 直连，一手数据）——采购单没有「按款号查」，
//      只能按 modified 时间窗（≤7天）翻页，所以按周往回翻 ETA_JST_WEEKS 周，
//      只取未完结状态（Confirmed/WaitConfirm/WaitDeliver/WaitReceive）。
//   2. 数据集「产品交期数据」j5eecba4b53384a4186c53ba（BI，JST 不可用时兜底）
//   3. 仪表盘卡片「成衣采购单明细」u6ad35151e3a842b3bd1ebb3（最后兜底，快照可能滞后）
//
// 算法：每个款号找「最早仍未收齐的 PO」的 协议到货日期
//   - 已入库数 < 数量 视为待收货
//
// 缓存：内存 60s；磁盘 12h 视为新鲜。磁盘过期时先返回旧值、后台再刷新
// （SWR），避免翻窗 10~20 秒卡住库存接口。

import { runGuancli, previewGuancliCard } from './guancli.js';
import { requestJushuitan } from './jushuitan-client.js';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const CACHE_DIR = join(__dirname, '.cache');
const CACHE_FILE = join(CACHE_DIR, 'eta_card.csv');

const DS_ID = 'j5eecba4b53384a4186c53ba';
const ETA_COLUMNS = '款式编码,状态,协议到货日期,数量,已入库数';
const PENDING_STATUSES = ['Confirmed', 'WaitConfirm', 'WaitDeliver', 'WaitReceive'];
// 卡片兜底：数据集接口不可用时仍走卡片（数据可能滞后，但聊胜于无）
const CARD_ID = 'u6ad35151e3a842b3bd1ebb3';

// JST 直连：往回翻多少周、每周窗口分页大小、并发窗口数
// 聚水潭限流很敏感（code=199 调用太频繁），并发开大一半窗口都会被拒：
// 所以并发压到 2，并且每次请求之间至少隔 JST_MIN_GAP_MS，被拒时退避重试。
const JST_WEEKS = Number(process.env.ETA_JST_WEEKS) || 26;
const JST_PAGE_SIZE = 50;
const JST_CONCURRENCY = 2;
const JST_MIN_GAP_MS = 220;
const JST_MAX_PAGES_PER_WINDOW = 40;

const MEM_TTL_MS = 60_000;
const DISK_TTL_MS = 12 * 60 * 60 * 1000;
// 磁盘缓存最多能当「旧值」用多久（超过就宁可等刷新，也不要拿几周前的交期）
const DISK_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

let cache = { at: 0, byCode: new Map(), source: '' };
let refreshPromise = null;

function runGuancliDsPreview() {
  return runGuancli([
    'ds', 'preview', DS_ID,
    '--limit', '60000', '-f', 'csv',
    '--columns', ETA_COLUMNS,
    '--filter', `状态 IN ${PENDING_STATUSES.join(',')}`,
  ], { timeoutMs: 60_000, background: true });
}

function runGuancliCardPreview() {
  return previewGuancliCard(CARD_ID, { limit: 10000 });
}

function parseCsv(text) {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  const header = lines[0].split(',').map((s) => s.trim());
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = lines[i].split(',');
    if (cells.length !== header.length) continue;
    const row = {};
    for (let j = 0; j < header.length; j++) row[header[j]] = cells[j];
    rows.push(row);
  }
  return rows;
}

// '2026-10-13 23:59:59' → '10/13'
function fmtEta(raw) {
  const m = String(raw || '').match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!m) return '';
  return `${Number(m[2])}/${Number(m[3])}`;
}

export function rowsToMap(rows) {
  // 每个款号聚合出交期：优先取「最早待收货」，若无 pending 则取「最早 PO」（可能在过去）
  const m = new Map();
  for (const r of rows) {
    const code = String(r['款式编码'] || '').trim().toLowerCase();
    if (!code) continue;
    const etaRaw = String(r['协议到货日期'] || '').trim();
    if (!etaRaw) continue;
    const qty = Number(r['数量']) || 0;
    const received = Number(r['已入库数']) || 0;
    if (qty <= 0) continue;
    const eta = fmtEta(etaRaw);
    if (!eta) continue;
    const isPending = received < qty;
    const cur = m.get(code);
    if (!cur) {
      m.set(code, { eta, etaRaw, isPending });
      continue;
    }
    // pending 的比 cur.isPending 优先；同状态取更早的 etaRaw
    const better =
      (isPending && !cur.isPending) ||
      (isPending === cur.isPending && etaRaw < cur.etaRaw);
    if (better) m.set(code, { eta, etaRaw, isPending });
  }
  return m;
}

// ── 源 1：聚水潭采购单 ──

function fmtJstTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// 全局限速：保证相邻两次请求的发起间隔不小于 JST_MIN_GAP_MS
let nextSlotAt = 0;
async function waitJstSlot() {
  const now = Date.now();
  const at = Math.max(now, nextSlotAt);
  nextSlotAt = at + JST_MIN_GAP_MS;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

// 被限流（code=199）时退避重试；其它错误直接抛
async function requestJstRateLimited(biz, tries = 3) {
  for (let attempt = 1; ; attempt++) {
    await waitJstSlot();
    try {
      return await requestJushuitan('/open/purchase/query', biz, { timeoutMs: 30_000 });
    } catch (err) {
      const rateLimited = /code=199|调用太频繁/.test(err.message || '');
      if (!rateLimited || attempt >= tries) throw err;
      await new Promise((r) => setTimeout(r, 1200 * attempt));
    }
  }
}

async function fetchJstWindow(begin, end) {
  const rows = [];
  for (let page = 1; page <= JST_MAX_PAGES_PER_WINDOW; page++) {
    const data = await requestJstRateLimited({
      modified_begin: begin,
      modified_end: end,
      page_index: page,
      page_size: JST_PAGE_SIZE,
      statuss: PENDING_STATUSES,
    });
    const pos = data?.datas || [];
    for (const po of pos) {
      for (const it of po.items || []) {
        rows.push({
          款式编码: it.i_id || '',
          协议到货日期: it.delivery_date || '',
          数量: it.qty || 0,
          已入库数: it.inQty || 0,
        });
      }
    }
    if (!data?.has_next) break;
  }
  return rows;
}

async function buildEtaFromJst() {
  const now = Date.now();
  const weekMs = 7 * 24 * 60 * 60 * 1000;
  const windows = [];
  for (let i = 0; i < JST_WEEKS; i++) {
    const end = now - i * weekMs;
    windows.push([fmtJstTime(end - weekMs), fmtJstTime(end)]);
  }

  const rows = [];
  const failedWindows = [];
  for (let i = 0; i < windows.length; i += JST_CONCURRENCY) {
    const batch = windows.slice(i, i + JST_CONCURRENCY);
    const results = await Promise.all(batch.map(async (win) => {
      try {
        return await fetchJstWindow(win[0], win[1]);
      } catch (err) {
        failedWindows.push(win);
        console.warn(`[eta] JST 采购单窗口 ${win[0]} ~ ${win[1]} 拉取失败:`, err.message);
        return [];
      }
    }));
    for (const part of results) rows.push(...part);
  }

  // 第一轮失败的窗口串行再补一次（翻窗很快，缺窗口就会漏交期）
  if (failedWindows.length > 0) {
    console.warn(`[eta] JST 有 ${failedWindows.length} 个窗口失败，串行补拉一次…`);
    for (const win of failedWindows) {
      try {
        rows.push(...await fetchJstWindow(win[0], win[1]));
      } catch (err) {
        console.warn(`[eta] JST 窗口 ${win[0]} ~ ${win[1]} 补拉仍失败:`, err.message);
      }
    }
  }

  if (rows.length === 0) {
    throw new Error(`聚水潭采购单查询没有返回数据（${windows.length} 个窗口全空）`);
  }
  const byCode = rowsToMap(rows);
  console.log(`[eta] JST 直连: ${rows.length} 条采购明细（${windows.length} 个 7 天窗口），${byCode.size} 款`);
  return { byCode, source: 'jst' };
}

// ── 源 2/3：BI 数据集 / 卡片兜底 ──

async function buildEtaFromBi() {
  const csv = await runGuancliDsPreview().catch(async (err) => {
    console.warn('[eta] 数据集读取失败，回退成衣采购单卡片（数据可能滞后）:', err.message);
    return runGuancliCardPreview();
  });
  const byCode = rowsToMap(parseCsv(csv));
  return { byCode, source: 'bi' };
}

async function refreshEtaMap() {
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    let built;
    try {
      built = await buildEtaFromJst();
    } catch (err) {
      console.warn('[eta] JST 直连失败，回退 BI:', err.message);
      built = await buildEtaFromBi();
    }
    // JST 翻窗会漏掉个别款（限流窗口缺失、状态口径差异），用 BI 数据集只补缺的款号，
    // 已有的款仍以 JST 为准（BI 卡片/数据集可能滞后）。
    if (built.source === 'jst') {
      try {
        const bi = await buildEtaFromBi();
        let added = 0;
        for (const [code, info] of bi.byCode) {
          if (!built.byCode.has(code)) { built.byCode.set(code, info); added += 1; }
        }
        if (added > 0) console.log(`[eta] JST 未覆盖的 ${added} 个款号用 BI 数据集补齐`);
      } catch (err) {
        console.warn('[eta] BI 补齐失败（不影响 JST 结果）:', err.message);
      }
    }
    cache = { at: Date.now(), byCode: built.byCode, source: built.source };
    await saveToDisk({ byCode: built.byCode }).catch((err) => {
      console.warn('[eta] 写磁盘缓存失败:', err.message);
    });
    return cache;
  })().finally(() => { refreshPromise = null; });
  return refreshPromise;
}

async function loadEtaFromDisk() {
  try {
    const text = await readFile(CACHE_FILE, 'utf8');
    const j = JSON.parse(text);
    const age = Date.now() - j.at;
    if (age < DISK_MAX_AGE_MS) {
      return { at: j.at, byCode: new Map(j.byCode), source: j.source || 'disk', stale: age >= DISK_TTL_MS };
    }
  } catch { /* */ }
  return null;
}

async function saveToDisk({ byCode }) {
  await mkdir(CACHE_DIR, { recursive: true });
  const tmp = `${CACHE_FILE}.tmp`;
  const serializable = { at: Date.now(), byCode: Array.from(byCode.entries()), source: cache.source || '' };
  await writeFile(tmp, JSON.stringify(serializable), 'utf8');
  const { rename } = await import('node:fs/promises');
  await rename(tmp, CACHE_FILE);
}

export async function loadEtaMap() {
  if (cache.byCode.size && Date.now() - cache.at < MEM_TTL_MS) {
    return cache;
  }
  const fromDisk = await loadEtaFromDisk();
  if (fromDisk && !fromDisk.stale) {
    cache = { at: fromDisk.at, byCode: fromDisk.byCode, source: fromDisk.source };
    return cache;
  }
  if (fromDisk) {
    // 磁盘还在有效期内但已过期 12h：先给旧值，后台翻窗刷新（几十秒，不能卡住库存接口）
    if (cache.byCode.size === 0) {
      cache = { at: fromDisk.at, byCode: fromDisk.byCode, source: fromDisk.source };
    }
    refreshEtaMap().catch((err) => console.warn('[eta] 后台刷新失败:', err.message));
    return cache;
  }
  return refreshEtaMap();
}

// 给 bi-client / routes 调用：按款号查交期
export function getEtaForCode(code) {
  if (!code) return null;
  const entry = cache.byCode.get(String(code).toLowerCase());
  return entry?.eta || null;
}

export function getEtaCacheStatus() {
  return {
    count: cache.byCode.size,
    source: cache.source,
    at: cache.at ? new Date(cache.at).toISOString() : null,
    ageMs: cache.at ? Date.now() - cache.at : null,
  };
}

export function clearEtaCache() {
  cache = { at: 0, byCode: new Map(), source: '' };
}
