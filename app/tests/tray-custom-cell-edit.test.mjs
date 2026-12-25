// 货盘自定义款（领猫/BI 里没有的款）：各字段支持手工编辑
// - 商品名称 inline 编辑
// - 尺码/售价/成本走 override（已有），马总价对自定义款也要显示可录入
// - 库存新增 stockOverrides（多行文本），翻单/面料对自定义款直接格子内手填
// - stockOverrides 同步进协作字段合并、修改记录、导入坑位与导出
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (...p) => fs.readFileSync(path.join(here, '..', ...p), 'utf8');
const page = read('src', 'sections', 'TraysPage.tsx');

test('Tray 类型与协作/同步/导入清单都包含 stockOverrides', () => {
  assert.ok(read('src', 'data', 'products.ts').includes('stockOverrides?: Record<string, string>;'));
  assert.ok(read('src', 'lib', 'trayMerge.ts').includes("'stockOverrides'"));
  assert.ok(read('server', 'trays-field-merge.js').includes("'stockOverrides'"));
  assert.ok(read('src', 'lib', 'traySync.ts').includes('stockOverrides, next.stockOverrides'));
  assert.ok(read('src', 'lib', 'trayImport.ts').includes("'stockOverrides'"));
});

test('自定义款所有格子都能手工编辑', () => {
  // 通用文本编辑器存在
  assert.ok(page.includes('function EditableTextCell('));
  // 商品名称：自定义款可改名（写回 customProducts）
  assert.ok(page.includes('ctx.onSaveCustomName?.(ps[0].id, v)'));
  assert.ok(page.includes('const saveCustomName = (pid: string, v: string) =>'));
  // 马总价：自定义款没有 mprice 也显示可录入
  assert.ok(page.includes('nonEmptyOverride(ctx.mpriceOverride) !== undefined || p.isCustom'));
  assert.ok(page.includes('nonEmptyOverride(ctx.mpriceOverrides?.[p.id]) !== undefined || p.isCustom'));
  assert.ok(page.includes('const hasM = p.mprice || ov !== undefined || p.isCustom;'));
  // 库存：自定义款/手工 override 直接多行编辑
  assert.ok(page.includes("placeholder=\"点击录入库存\""));
  assert.ok(page.includes('const saveStock = (pid: string, v: string) =>'));
  // 翻单 / 面料：自定义款直接手填
  assert.ok(page.includes("placeholder=\"点击录入翻单周期\""));
  assert.ok(page.includes("placeholder=\"点击录入面料情况\""));
  assert.ok(page.includes('ctx.onSaveRestockOverride?.(p.id, v)'));
  assert.ok(page.includes('ctx.onSaveFabricOverride?.(p.id, v)'));
  // 成本为空时显示「待录成本」而不是 0
  assert.ok(page.includes("if (raw === undefined || raw === null || String(raw).trim() === '') return '';"));
});

test('导出（款号明细 / 货盘布局）按库存手工 override 输出', () => {
  assert.ok(page.includes('function stockCellText(p: Product, short?: string, visibleColors?: string[], sellableOverrides?: Record<string, string>, stockOverride?: string): string {'));
  assert.ok(page.includes('if (stockOverride !== undefined) return stockOverride;'));
  assert.ok(page.includes('stockCellText(p, undefined, lookVisibleColors, t.sellableOverrides, t.stockOverrides?.[pid])'));
  assert.ok(page.includes('stockCellText(p, shortNames.get(p.id), visibleColors, t.sellableOverrides, t.stockOverrides?.[p.id])'));
});
