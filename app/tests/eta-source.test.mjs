// 交期（协议到货日期）来源回归：
// 以前读仪表盘卡片「成衣采购单明细」，卡片快照更新滞后——PO 从 12/3 改期到 12/7，
// 数据集 19:34 已更新、卡片仍返回 12/3，货盘交期跟着错。现在直接读数据集「产品交期数据」。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rowsToMap } from '../server/eta-client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.resolve(__dirname, '../server/eta-client.js'), 'utf8');

test('交期聚合：同款多处待收货取最早的协议到货日期', () => {
  const m = rowsToMap([
    { 款式编码: 'ME15FW034', 协议到货日期: '2026-12-07 23:59:59', 数量: '60', 已入库数: '0.0' },
    { 款式编码: 'ME15FW034', 协议到货日期: '2026-12-03 23:59:59', 数量: '29', 已入库数: '0' },
  ]);
  assert.deepEqual(m.get('me15fw034'), {
    eta: '12/3', etaRaw: '2026-12-03 23:59:59', isPending: true,
  });
});

test('交期聚合：改期后取新日期（同款只有一单未入库）', () => {
  const m = rowsToMap([
    { 款式编码: 'ME15FW034', 协议到货日期: '2026-12-07 23:59:59', 数量: '223', 已入库数: '0' },
  ]);
  assert.equal(m.get('me15fw034').etaRaw, '2026-12-07 23:59:59');
  assert.equal(m.get('me15fw034').isPending, true);
});

test('交期聚合：已收齐的单不压过待收货单', () => {
  const m = rowsToMap([
    { 款式编码: 'ME01FF063', 协议到货日期: '2026-11-20 23:59:59', 数量: '10', 已入库数: '10' },
    { 款式编码: 'ME01FF063', 协议到货日期: '2026-12-15 23:59:59', 数量: '10', 已入库数: '0' },
  ]);
  const e = m.get('me01ff063');
  assert.equal(e.etaRaw, '2026-12-15 23:59:59');
  assert.equal(e.isPending, true);
});

test('交期来源：优先聚水潭 /open/purchase/query 直连', () => {
  assert.ok(src.includes("requestJushuitan('/open/purchase/query'"), '主数据源是聚水潭采购单查询');
  assert.ok(src.includes('statuss: PENDING_STATUSES'), '只拉未完结状态的采购单');
  assert.ok(src.includes('modified_begin: begin'), '按 modified 7 天窗口翻页');
  assert.ok(src.includes('page_index: page'), '窗口内要翻页，别只取第一页');
  assert.ok(src.includes("if (!data?.has_next) break;"), '按 has_next 停止翻页');
});

test('交期 JST 翻窗：限流退避 + 失败窗口串行补拉', () => {
  assert.ok(src.includes('async function waitJstSlot()'), '要有全局限速，别把窗口并发打满');
  assert.ok(src.includes('code=199|调用太频繁'), '被聚水潭限流（199）要能识别');
  assert.ok(src.includes('1200 * attempt'), '限流要退避重试');
  assert.ok(src.includes('failedWindows'), '第一轮失败的窗口要记录下来');
  assert.ok(src.includes('串行补拉一次'), '失败窗口要补拉，缺窗口会漏交期');
});

test('交期补齐：JST 没覆盖的款号用 BI 数据集补，已有款仍以 JST 为准', () => {
  assert.ok(src.includes("if (!built.byCode.has(code)) { built.byCode.set(code, info); added += 1; }"), '只补缺的款号，不覆盖 JST 的交期');
  assert.ok(src.includes('用 BI 数据集补齐'), '补齐要有日志');
});

test('交期兜底：JST 失败回退 BI 数据集，再回退卡片', () => {
  assert.ok(src.includes('[eta] JST 直连失败，回退 BI'), 'JST 失败要回退 BI');
  const dsIdx = src.indexOf('await runGuancliDsPreview()');
  const cardIdx = src.indexOf('return runGuancliCardPreview();');
  assert.ok(dsIdx > 0 && cardIdx > dsIdx, '数据集失败后才回退卡片');
});

test('交期缓存：磁盘过期先返回旧值、后台刷新（不能卡住库存接口）', () => {
  assert.ok(src.includes('refreshEtaMap().catch('), '过期缓存要触发后台刷新');
  assert.ok(src.includes('const DISK_MAX_AGE_MS'), '旧值也有上限，太老就不用了');
  assert.ok(src.includes('return refreshEtaMap();'), '没有磁盘缓存时才同步等刷新');
  assert.ok(src.includes('if (refreshPromise) return refreshPromise;'), '刷新要单飞，避免并发翻窗');
});
