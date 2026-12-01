// 导出「计划翻单量」时，只导出翻单文案（货盘格子里显示的那段）里真的有记录的批次。
//
// 线上症状：tray.plannedRestockItems 里存着历史批次（同一 SKC 的旧件数/旧周期），
// 而货盘格子显示的是 restockOverrides 文案；导出直接用 items，就会多出
// 格子里/钉钉文档里都没有的「翻单」行。
//
// 匹配口径：按行拆文案，行首非数字部分当颜色，行内的「N件M天」当批次；
// 颜色一致（或文案行没有颜色）且件数/周期对得上才算数。
export function filterRestockItemsByText<T extends { color?: string; pieces?: number; days?: number }>(
  items: T[],
  text: string | null | undefined,
): T[] {
  const raw = String(text ?? '');
  if (!raw.trim()) return [];
  const groups: Array<{ color: string; pairs: Set<string> }> = [];
  for (const line of raw.split('\n')) {
    const l = line.replace(/[\s　]+/g, '');
    if (!l) continue;
    const pairs = new Set<string>();
    for (const m of l.matchAll(/(\d+)件(?:(\d+)天)?/g)) pairs.add(`${m[1]}|${m[2] || ''}`);
    const colorMatch = l.match(/^[^\d]+/);
    groups.push({ color: colorMatch ? colorMatch[0] : '', pairs });
  }
  return items.filter((it) => {
    const pieces = Number(it.pieces) || 0;
    const days = Number(it.days) || 0;
    if (pieces <= 0 && days <= 0) return false;
    const exact = `${pieces}|${days}`;
    const noDays = `${pieces}|`;
    const color = String(it.color || '').replace(/[\s　]+/g, '');
    return groups.some((g) => {
      const colorOk = !g.color || !color || g.color === color;
      if (!colorOk) return false;
      if (g.pairs.has(exact)) return true;
      // 文案里只写了件数、没写天数时，允许按件数匹配
      return days === 0 && g.pairs.has(noDays);
    });
  });
}

// 翻单周期的行拆分：一个坑位挂多个款号（套装：针织裤 + 开衫、外套 + 半裙…）时，
// 两个款号往往收到的是同一批「颜色 件数 天数」记录，加上商品前缀就会变成一倍重复行。
// 套装坑位按整行去重、不带前缀；单款坑位保持原样（可带短名前缀）。
//
// 去重口径是「整行完全一致」——颜色、件数、天数都相同才算重复。
// 同一个颜色翻单量不一样（针织裤 沙丘驼 200件25天 / 开衫 沙丘驼 260件30天）必须两条都留着，
// 不能按颜色去重，否则会吞掉一个款号的翻单记录。
export function suitRestockLines(
  ps: { id: string; restock?: string }[],
  overrides: Record<string, string> = {},
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of ps) {
    const raw = overrides[p.id] ?? p.restock ?? '';
    for (const line of String(raw).split('\n')) {
      const text = line.trim();
      if (!text) continue;
      // 只把空白差异（多个空格 / 全角空格）当同一条，其余任何字符不同都保留
      const key = text.replace(/[\s　]+/g, ' ');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(text);
    }
  }
  return out;
}
