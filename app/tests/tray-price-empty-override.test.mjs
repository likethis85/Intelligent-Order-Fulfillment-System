// 货盘里价格 override 被执行过清空后可能留下 ""：
// 渲染时 "" 被当成「有 override」直接盖掉自动价格（核价表兜底补上的售价也看不出来）。
// 修复：空字符串 override 一律视为未设置；输入框清空保存时删除该 key。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const code = fs.readFileSync(path.resolve(__dirname, '../src/sections/TraysPage.tsx'), 'utf8');

test('空字符串 override 视为未设置', () => {
  assert.ok(code.includes('function nonEmptyOverride'), '有统一的空串过滤');
  assert.ok(code.includes('nonEmptyOverride(ctx.priceOverride)'), '单款号售价渲染走过滤');
  assert.ok(code.includes('nonEmptyOverride(ctx.priceOverrides?.[p.id])'), '多款号售价渲染走过滤');
  assert.ok(code.includes('nonEmptyOverride(ctx.mpriceOverride)'), '单款号马总价渲染走过滤');
  assert.ok(!code.includes('const text = ctx.priceOverride !== undefined ? ctx.priceOverride : p.price;'), '不再直接拿 "" 盖掉价格');
});

test('清空售价/马总价保存时删除 override key', () => {
  for (const key of ['priceOverrides', 'mpriceOverrides']) {
    const idx = code.indexOf(`const save${key === 'priceOverrides' ? 'Price' : 'Mprice'} =`);
    assert.ok(idx > 0, `找到 save${key} 处理器`);
    const body = code.slice(idx, idx + 600);
    assert.ok(body.includes("if (v.trim() === '')"), `${key} 空值直接清除`);
    assert.ok(body.includes('delete next[pid]'), `${key} 删除 key`);
  }
});
