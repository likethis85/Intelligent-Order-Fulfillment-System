// 商品池缺款兜底：货盘里新款显示成「ME07FF028」占位、主图空白，
// 原因是浏览器拿到的商品池是旧缓存（大响应中断 / 缓存过期），
// 而 useProductResolver 只补样衣库，没补商品库。
// 修复：缺的款号用 /api/products?codes= 单独补一次商品库。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ctx = fs.readFileSync(path.resolve(__dirname, '../src/data/ProductsContext.tsx'), 'utf8');
const api = fs.readFileSync(path.resolve(__dirname, '../src/data/api.ts'), 'utf8');
const route = fs.readFileSync(path.resolve(__dirname, '../server/routes/products.js'), 'utf8');

test('缺款时同时补商品库与样衣库，商品库优先', () => {
  assert.ok(ctx.includes('fetchProductsByCodes(missing)'), '缺的款号要按 codes 补商品库');
  assert.ok(ctx.includes('fetchSamplesByCodes(missing)'), '样衣库仍然要补（样衣阶段款）');
  assert.ok(ctx.includes('Promise.allSettled([fetchProductsByCodes(missing), fetchSamplesByCodes(missing)])'), '两个补齐请求并行');
  assert.ok(ctx.includes('if (!productMap.has(k) && !sampleMap.has(k)) sampleMap.set(k, p);'), '商品库已有款号不被补齐结果覆盖');
});

test('按款号补齐接口：/api/products?codes=a,b,c 只回指定款号', () => {
  assert.ok(api.includes('export async function fetchProductsByCodes'), '前端要有按款号补接口');
  assert.ok(api.includes('new URLSearchParams({ codes: codes.join(\',\') })'), '参数名为 codes');
  assert.ok(route.includes("String(req.query.codes || '')"), '后端读取 codes');
  assert.ok(route.includes('items: picked'), '只返回过滤后的款号');
});
