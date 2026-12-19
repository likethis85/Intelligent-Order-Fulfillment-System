// 新货盘从已有货盘导入坑位：版块/坑位 id 重新生成、同名版块合并、手工 override 跟随款号带过来、不覆盖目标已有调整
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const { importSlotsFromTray } = await import('../src/lib/trayImport.ts');

let seq = 0;
const makeId = (p) => `${p}-new-${++seq}`;

const targetBase = () => ({
  id: 't-new',
  name: '新货盘',
  date: '2026-12-20',
  type: '马总直播货盘',
  template: 'mazong',
  sections: [
    { id: 's1', label: '主推A', visible: true, looks: [] },
    { id: 's2', label: '现货', visible: true, looks: [] },
  ],
  viewPerm: [],
  editPerm: [],
  createdAt: '2026-12-19',
});

const sourceBase = () => ({
  id: 't-old',
  name: '往期货盘',
  date: '2026-12-19',
  type: '马总直播货盘',
  template: 'mazong',
  sections: [
    {
      id: 'os1',
      label: '主推A',
      visible: true,
      looks: [
        { id: 'L-old-1', pids: ['ME01', 'ME02'], cover: 'ME01', restockShortNames: { ME02: '开衫' } },
        { id: 'L-old-2', pids: ['ME03'], cover: 'ME03', userImgs: { ME03: '/uploads/x.png' } },
      ],
    },
    { id: 'os2', label: '爆款返场', visible: false, looks: [{ id: 'L-old-3', pids: ['ME04'], cover: 'ME04' }] },
    { id: 'os3', label: '空版块', visible: true, looks: [] },
  ],
  viewPerm: [],
  editPerm: [],
  createdAt: '2026-12-18',
  priceOverrides: { ME01: '999', ME04: '888' },
  restockOverrides: { ME01: '黑色 30件15天' },
  fabricOverrides: { 'me02': '羊毛' },
  fabricNotes: { ME01: '含里料' },
  costOverrides: { ME01: '580' },
  sizeRangeOverrides: { ME03: 'S~XL' },
  colorOverrideByLook: { 'L-old-1': '黑 / 白', 'L-old-3': '灰' },
  colorFgByLook: { 'L-old-1': { 黑: '#000000' } },
  codeBgColorByLook: { 'L-old-2': 'yellow' },
  plannedRestockItems: [
    { pdt: 'ME01', skc: 'S1', pieces: 30, days: 15 },
    { pdt: 'ME04', skc: 'S4', pieces: 10, days: 5 },
  ],
  sampleRestockItems: [{ pdt: 'ME03', skc: 'S3', color: '驼色', pieces: 5, days: 1, _source: 'sample' }],
  noRestockItems: [{ skc: 'S2', pid: 'ME02', color: '白' }],
  sellableOverrides: { 'ME01|黑色': '12' },
  customProducts: { ME03: { id: 'ME03', name: '未入库款', colors: ['黑'] } },
});

test('导入选中版块：同名版块追加坑位、新 id、其它版块不动', () => {
  const res = importSlotsFromTray(targetBase(), sourceBase(), { sectionIds: ['os1', 'os2'], includeOverrides: false }, makeId);
  assert.equal(res.addedLooks, 3);
  assert.equal(res.addedSections, 1);
  // 主推A 合并，仍只有 1 个主推A
  const main = res.tray.sections.filter((s) => s.label === '主推A');
  assert.equal(main.length, 1);
  assert.equal(main[0].id, 's1');
  assert.deepEqual(main[0].looks.map((l) => l.pids), [['ME01', 'ME02'], ['ME03']]);
  assert.ok(main[0].looks.every((l) => l.id !== 'L-old-1' && l.id !== 'L-old-2'), '坑位 id 重新生成');
  // 不同名版块新建，且强制可见（来源里是隐藏的）
  const back = res.tray.sections.find((s) => s.label === '爆款返场');
  assert.ok(back && back.id !== 'os2' && back.visible === true);
  assert.deepEqual(back.looks[0].pids, ['ME04']);
  // 不带 override 时不动键控字段
  assert.equal(res.tray.priceOverrides, undefined);
  assert.equal(res.tray.colorOverrideByLook, undefined);
});

test('includeOverrides：按款号带过 override，按坑位 id 的字段跟着新 id 走，只带选中的版块', () => {
  const res = importSlotsFromTray(targetBase(), sourceBase(), { sectionIds: ['os1'], includeOverrides: true }, makeId);
  const t = res.tray;
  assert.equal(t.priceOverrides.ME01, '999');
  assert.equal(t.priceOverrides.ME04, undefined, '没导入的款号 override 不带');
  assert.equal(t.restockOverrides.ME01, '黑色 30件15天');
  assert.equal(t.fabricOverrides.me02, '羊毛', '大小写不敏感匹配款号');
  assert.equal(t.fabricNotes.ME01, '含里料');
  assert.equal(t.costOverrides.ME01, '580');
  assert.equal(t.sizeRangeOverrides.ME03, 'S~XL');
  // lookId 重映射
  const newLook1 = t.sections.find((s) => s.label === '主推A').looks[0];
  assert.equal(t.colorOverrideByLook[newLook1.id], '黑 / 白');
  assert.deepEqual(t.colorFgByLook[newLook1.id], { 黑: '#000000' });
  const newLook2 = t.sections.find((s) => s.label === '主推A').looks[1];
  assert.equal(t.codeBgColorByLook[newLook2.id], 'yellow');
  assert.equal(t.colorOverrideByLook['L-old-3'], undefined, '未导入版块的 look override 不带');
  // 明细只带导入款号，未选的 ME04 不带
  assert.deepEqual(t.plannedRestockItems, [{ pdt: 'ME01', skc: 'S1', pieces: 30, days: 15 }]);
  assert.equal(t.sampleRestockItems.length, 1);
  assert.equal(t.noRestockItems.length, 1);
  assert.equal(t.sellableOverrides['ME01|黑色'], '12');
  assert.equal(t.customProducts?.ME03?.name, '未入库款');
  // 坑位内字段保留
  assert.deepEqual(newLook1.restockShortNames, { ME02: '开衫' });
  assert.deepEqual(newLook2.userImgs, { ME03: '/uploads/x.png' });
});

test('目标货盘已有同款 override 不覆盖，明细去重且大小写不敏感', () => {
  const target = {
    ...targetBase(),
    priceOverrides: { me01: '1234' },
    colorOverrideByLook: {},
    plannedRestockItems: [{ pdt: 'ME01', skc: 'S1', pieces: 30, days: 15 }],
  };
  const res = importSlotsFromTray(target, sourceBase(), { sectionIds: ['os1'], includeOverrides: true }, makeId);
  assert.equal(res.tray.priceOverrides.me01, '1234', '保留目标已有的售价 override');
  assert.equal(res.tray.priceOverrides.ME01, undefined);
  assert.equal(res.tray.plannedRestockItems.length, 1, '同批次明细不重复');
});

test('没有选中任何版块时原样返回', () => {
  const t = targetBase();
  const res = importSlotsFromTray(t, sourceBase(), { sectionIds: [], includeOverrides: true }, makeId);
  assert.equal(res.tray, t);
  assert.equal(res.addedLooks, 0);
});

test('货盘页有「导入坑位」入口并接入 importSlotsFromTray', () => {
  const src = fs.readFileSync(path.join(here, '..', 'src', 'sections', 'TraysPage.tsx'), 'utf8');
  assert.ok(src.includes("import { importSlotsFromTray } from '@/lib/trayImport'"));
  assert.ok(src.includes('导入坑位'));
  assert.ok(src.includes('从已有货盘导入坑位'));
  assert.ok(src.includes('连同来源货盘的手工调整一起导入'));
  assert.ok(src.includes('ImportSlotsDialog'));
  // 协作字段合并也认识 sellableOverrides
  const merge = fs.readFileSync(path.join(here, '..', 'src', 'lib', 'trayMerge.ts'), 'utf8');
  assert.ok(merge.includes("'sellableOverrides'"));
  const serverMerge = fs.readFileSync(path.join(here, '..', 'server', 'trays-field-merge.js'), 'utf8');
  assert.ok(serverMerge.includes("'sellableOverrides'"));
});
