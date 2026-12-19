// 货盘标题旁的类型下拉框：不能用 bg-transparent 盖掉 TYPE_COLOR 里的彩色底，
// 否则马总直播货盘等白字落在透明/白底上，整个下拉框文字几乎看不见。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, '..', 'src', 'sections', 'TraysPage.tsx'), 'utf8');

test('货盘类型下拉框应用 TYPE_COLOR 且不带冲突的 bg-transparent', () => {
  const start = src.indexOf('value={tray.type}');
  assert.ok(start > 0);
  const end = src.indexOf('</select>', start);
  const block = src.slice(start, end);
  assert.ok(block.includes('${TYPE_COLOR[tray.type]}'));
  assert.ok(!block.includes('bg-transparent'), '不能再用 bg-transparent 盖掉类型底色');
  assert.ok(block.includes("className=\"bg-surface-card text-ink-primary\""), '下拉选项保持卡片底/主文字色');
  // TYPE_COLOR 里的类型底色仍是整块 badge 样式（含 bg-*）
  assert.ok(src.includes("马总直播货盘: 'bg-stage-return-fg text-white font-semibold'"));
});

test('货盘顶部工具栏按钮组右对齐', () => {
  assert.ok(src.includes('tray-actions ml-auto flex items-center justify-end gap-2 print:hidden'));
});
