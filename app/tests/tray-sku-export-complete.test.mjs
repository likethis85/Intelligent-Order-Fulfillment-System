// 货盘「导出款号明细（一行一款）」不能遗漏界面上的字段与手工 override：
// 之前只导出 13 列原始商品字段，翻单用 p.restock（忽略 restockOverrides）、售价用 p.priceNum（忽略 priceOverrides）、
// 面料/成本/倍率/尺码/颜色 override/库存文本/销量全都没有，甚至隐藏版块也被导出。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, '..', 'src', 'sections', 'TraysPage.tsx'), 'utf8');

test('exportSkuExcel 导出与界面一致的全部字段', () => {
  const start = src.indexOf('async function exportSkuExcel(');
  assert.ok(start > 0, 'exportSkuExcel 存在');
  const end = src.indexOf('// ── 导出和货盘布局一模一样的 Excel', start);
  const fn = src.slice(start, end);
  for (const col of ['尺码', '售价注脚', '马总价', '马总成本', '马总倍率', '库存情况（主仓）', '翻单周期', '面料情况', '成本', '倍率', '成本注脚', '直播当天销量', '累计销量']) {
    assert.ok(fn.includes(`'${col}'`), `表头包含 ${col}`);
  }
});

test('exportSkuExcel 的字段走与界面同口径的 override', () => {
  const start = src.indexOf('async function exportSkuExcel(');
  const end = src.indexOf('// ── 导出和货盘布局一模一样的 Excel', start);
  const fn = src.slice(start, end);
  // 翻单周期不再用裸 p.restock，而是 restockCellText / restockOverrides
  assert.ok(fn.includes('restockCellText([p], t, l.restockShortNames)'));
  assert.ok(fn.includes('t.restockOverrides?.[pid]'));
  assert.ok(!fn.includes('p.restock ?? \'\', p.plannedQty'));
  // 售价/马总价/成本 override
  assert.ok(fn.includes('effectivePrice(nonEmptyOverride(t.priceOverrides?.[pid]), p)'));
  assert.ok(fn.includes('effectiveMprice(nonEmptyOverride(t.mpriceOverrides?.[pid]), p)'));
  assert.ok(fn.includes('t.priceSuffixOverrides?.[pid]'));
  assert.ok(fn.includes('t.mcostOverrides?.[pid]'));
  assert.ok(fn.includes('t.costOverrides?.[pid]'));
  assert.ok(fn.includes('t.costSuffixOverrides?.[pid]'));
  // 面料/库存/尺码/颜色 override
  assert.ok(fn.includes('fabricCellText('));
  assert.ok(fn.includes('stockCellText(p, undefined, lookVisibleColors, t.sellableOverrides, t.stockOverrides?.[pid])'));
  assert.ok(fn.includes('t.sizeRangeOverrides?.[pid]'));
  assert.ok(fn.includes('t.colorOverrideByLook?.[l.id]'));
  // 货值按最终售价（override 后的售价）计算
  assert.ok(fn.includes('unitPrice * totalQty(p)'));
});

test('隐藏版块不导出，且调用处传入成本/销量/样衣色上下文', () => {
  const start = src.indexOf('async function exportSkuExcel(');
  const end = src.indexOf('// ── 导出和货盘布局一模一样的 Excel', start);
  const fn = src.slice(start, end);
  assert.ok(fn.includes('filter((s) => s.visible !== false)'));
  assert.ok(src.includes('exportSkuExcel(tray, fullByIdWithCost, { salesByPid, sampleColorsByPid: sampleColorsByCode, skcsByPid: skcsByCode })'));
});
