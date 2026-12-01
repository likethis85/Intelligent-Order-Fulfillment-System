// 导出「计划翻单量」只导出货盘格子里真实存在的批次。
//
// 线上症状：tray.plannedRestockItems 里残留历史批次（同一 SKC 旧件数/旧周期），
// 货盘格子显示的是 restockOverrides 文案，导出直接用 items 就多出「没填写的翻单」，
// 和钉钉文档对不上（例：me05fw011 文案只有 咖色200/25、藏青200/25，
// items 里还躺着一批 咖色200/35）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { filterRestockItemsByText } from '../src/lib/restockLines.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const page = fs.readFileSync(path.resolve(__dirname, '../src/sections/TraysPage.tsx'), 'utf8');

const it = (color, pieces, days, skc = '') => ({ skc, color, pieces, days });

test('文案里没有的旧批次不导出', () => {
  const items = [it('咖色', 200, 25), it('藏青', 200, 25), it('咖色', 200, 35)];
  const kept = filterRestockItemsByText(items, '咖色 200件25天\n藏青 200件25天');
  assert.deepEqual(kept, [it('咖色', 200, 25), it('藏青', 200, 25)]);
});

test('一行多批次（同色两档）都能留下', () => {
  const items = [it('咖色', 38, 35), it('咖色', 230, 45), it('咖色', 999, 99), it('灰色', 126, 35)];
  const kept = filterRestockItemsByText(items, '咖色 38件35天 230件45天\n灰色 126件35天');
  assert.deepEqual(kept, [it('咖色', 38, 35), it('咖色', 230, 45), it('灰色', 126, 35)]);
});

test('件数相同但周期不同的旧批次也要过滤掉', () => {
  const items = [it('驼色', 57, 35), it('驼色', 252, 35), it('藏青', 88, 25), it('藏青', 208, 25)];
  const kept = filterRestockItemsByText(items, '驼色 57件35天\n藏青 88件25天\n深灰 68件25天');
  assert.deepEqual(kept, [it('驼色', 57, 35), it('藏青', 88, 25)]);
});

test('颜色对不上的批次不算（不能只按件数/周期匹配）', () => {
  const items = [it('咖色', 200, 25), it('灰色', 200, 25)];
  const kept = filterRestockItemsByText(items, '咖色 200件25天');
  assert.deepEqual(kept, [it('咖色', 200, 25)]);
});

test('没有翻单文案时一条都不导出', () => {
  assert.deepEqual(filterRestockItemsByText([it('咖色', 200, 25)], ''), []);
  assert.deepEqual(filterRestockItemsByText([it('咖色', 200, 25)], undefined), []);
});

test('页面接线：导出用格子文案过滤批次', () => {
  assert.ok(page.includes('const restockOverride = (t.restockOverrides || {})[pid];'), '取该款的翻单文案');
  assert.ok(page.includes('filterRestockItemsByText(itemsByPid[pid] || [], restockText)'), '导出前按文案过滤');
});
