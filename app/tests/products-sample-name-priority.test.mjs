// 样衣阶段名称规则：款号在领猫样衣库（stage=sample）时，主名称优先取领猫样衣名。
// 背景：ME19FW015 领猫样衣名「皮质手套」，BI 款式卡「产品名称(到款式)」写成「针织冷帽」，
// 商品池按 BI 款式卡优先后卡片主名称显示成针织冷帽。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const code = fs.readFileSync(path.resolve(__dirname, '../server/routes/products.js'), 'utf8');

test('商品池合池后用领猫样衣名覆盖样衣阶段款的主名称', () => {
  const idx = code.indexOf('const all = [...vscmItems, ...biOnlyItems, ...productOnlyItems, ...sampleOnlyItems];');
  const rule = code.indexOf('sampleNameById');
  const roles = code.indexOf('for (const p of all) p.roles = deriveRoles(p);');
  assert.ok(idx > 0 && rule > idx && roles > rule, '规则在合池之后、角色推导之前执行');
  assert.ok(code.includes("s.stage === 'sample'"), '只对领猫样衣库里的款生效');
  assert.ok(code.includes('p.name = sampleName;'), '主名称改用领猫样衣名');
  assert.ok(code.includes('if (String(p.sub || \'\').trim() === sampleName) p.sub = \'\';'), '小名与样衣名重复时清掉');
});
