// 货盘 Ctrl+滚轮/触摸板捏合缩放：步幅从 0.005 调小到 0.001，避免一格滚轮直接缩 50%
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, '..', 'src', 'sections', 'TraysPage.tsx'), 'utf8');

test('货盘滚轮缩放步幅已调小', () => {
  assert.ok(src.includes('const delta = -e.deltaY * 0.001;'));
  assert.ok(!src.includes('const delta = -e.deltaY * 0.005;'));
});
