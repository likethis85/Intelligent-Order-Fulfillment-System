import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import {
  ArrowLeft, ArrowRight, Plus, Eye, EyeOff, ArrowUp, ArrowDown, Pencil, Trash2, X, Check,
  Download, RefreshCw, Search, Sparkles, Bot, Send, MoreHorizontal, Archive, FileText,
  Camera, History, CircleAlert, Printer, RotateCcw, Palette, PlusCircle, Copy,
} from 'lucide-react';
import { toast } from 'sonner';
// xlsx-js-style 与 exceljs 只在导出时用到，改成点击导出时再动态加载，
// 否则首屏要多下近 1.5MB（见下方 export* 函数里的 await import）
import * as AlertDialog from '@radix-ui/react-alert-dialog';
import PrintSettingsDialog from '@/components/PrintSettingsDialog';
import { importSlotsFromTray } from '@/lib/trayImport';
import {
  TRAY_TYPES, totalQty, matchCandidates, normalizeImageUrl, ossUrlToLocalUpload,
  type NoRestockItem, type Product, type RoleTag, type Tray, type TrayType, type CustomProduct,
} from '@/data/products';
import { useProducts, useProductsById, useProductResolver } from '@/data/ProductsContext';
import { fetchSamplesByCodes, fetchSalesSummary, uploadImage, fetchRemainingInventory, fetchHengjiStatus, fetchSampleMaterials, fetchRestockStock, type HengjiStatus, type RemainingGroup, type SampleMaterialRow, type RestockStockFabric } from '@/data/api';
import { formatTimestamp } from '@/lib/utils';
import { TRASH_RETENTION_DAYS, trashDaysLeft } from '@/lib/trayTrash';
import { newId } from '@/lib/trayIds';
import { buildColorOptions, cleanColorFg, colorFgOf, colorOverrideValue, colorSegments, COLOR_FG_PRESETS, defaultColorText, hexToArgb, joinColorText, normalizeHexColor, pickEntriesByColors, pruneColorFg, splitColorText } from '@/lib/trayColors';
import { applyJushuitanPriority, formatStockUpdatedAt, parseStockLine, sellableQty, stockCellPartsList, stockFallbackParts } from '@/lib/stockLines';
import { suitRestockLines, filterRestockItemsByText } from '@/lib/restockLines';
import { filterFabricTextByColors } from '@/lib/fabricColors';
import { fetchTrayLog, type TrayOpLogEntry } from '@/lib/traySync';
import { API_BASE, API_ORIGIN, authenticatedFetch } from '@/lib/api-client';

// 款号注脚内联编辑：款号本身不动，款号后面追加一段文案（如 "黑色" / "黑色/咖色"）
// 用法和 PriceEditor 一致：Enter / Cmd+Enter / blur 保存，Esc 还原
function CodeSuffixEditor({ value, onSave }: { value: string; onSave: (v: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  useEffect(() => { if (!editing) setDraft(value); }, [value, editing]);

  if (editing) {
    return (
      <input
        autoFocus
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          const trimmed = draft.trim();
          if (trimmed !== value) onSave(trimmed);
          setEditing(false);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || ((e.metaKey || e.ctrlKey) && e.key === 'Enter')) {
            (e.target as HTMLInputElement).blur();
          }
          if (e.key === 'Escape') { setDraft(value); setEditing(false); }
        }}
        placeholder="+ 注脚"
        className="text-[10.5px] leading-4 text-ink-primary bg-surface-card border border-edge-strong rounded px-1.5 py-0.5 w-[84px] shadow-xs outline-none focus:border-ink-primary"
      />
    );
  }

  return (
    <span
      onClick={() => setEditing(true)}
      className={`select-none text-[10.5px] leading-4 cursor-pointer rounded px-1.5 py-0.5 transition-all ${
        value
          ? 'text-ink-secondary font-medium bg-surface-card/70 hover:bg-surface-card border border-edge-subtle'
          : 'opacity-0 group-hover:opacity-100 group-hover/cell:opacity-100 text-ink-primary font-medium bg-surface-card/90 hover:bg-surface-card border border-dashed border-edge-strong shadow-2xs print:hidden'
      }`}
      title={value ? `注脚：${value}（点击修改，清空回车可清除）` : '点击添加注脚（如颜色说明）'}
    >
      {value || '+ 注脚'}
    </span>
  );
}

// ── 款号格子配色设置弹窗：全屏遮罩/居中弹窗，在移动端 100% 比例清晰展示，彻底杜绝遮挡注脚与触控困难 ──
function CodeColorPickerDialog({
  target,
  tray,
  readOnly = false,
  onClose,
  onSetBgColor,
  onSetFgColor,
  onReset,
}: {
  target: { sectionId: string; lookId: string; pids: string[]; lookIdx?: number };
  tray: Tray;
  readOnly?: boolean;
  onClose: () => void;
  onSetBgColor: (color: string) => void;
  onSetFgColor: (color: string) => void;
  onReset: () => void;
}) {
  const section = tray.sections.find((x) => x.id === target.sectionId);
  const look = section?.looks.find((y) => y.id === target.lookId);
  if (!section || !look) return null;

  const currentBg = tray.codeBgColorByLook?.[look.id] || look.codeBgColor || '';
  const currentFg = tray.codeFgColorByLook?.[look.id] || look.codeFgColor || '';
  const hasCustom = Boolean((currentBg && currentBg !== 'none') || (currentFg && currentFg !== 'black'));

  return (
    <div className="code-color-dialog fixed inset-0 z-50 flex items-center justify-center p-3 select-none">
      <div className="absolute inset-0 bg-black/45 backdrop-blur-[2px] animate-in fade-in duration-150" onClick={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="款号格子配色设置"
        className="relative flex flex-col w-[390px] max-w-[95vw] rounded-2xl border border-edge bg-surface-card shadow-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-150"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 标题栏 */}
        <div className="flex items-center justify-between border-b border-edge px-5 py-3.5 bg-surface-base">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-action-primary/10 text-action-primary">
              <Palette size={16} />
            </div>
            <div>
              <h3 className="text-[14px] font-semibold text-ink-primary">款号格子配色</h3>
              <p className="text-[11px] text-ink-muted">
                {section.label} · 坑位 {typeof target.lookIdx === 'number' ? target.lookIdx + 1 : ''}（{target.pids.length} 款）
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1.5 text-ink-muted hover:bg-surface-subtle hover:text-ink-primary transition-colors cursor-pointer"
            aria-label="关闭"
          >
            <X size={16} />
          </button>
        </div>

        {/* 主体设置区 */}
        <div className="p-5 space-y-4">
          {/* 实时预览 */}
          <div>
            <div className="text-[11px] font-medium text-ink-muted mb-1.5 flex items-center justify-between">
              <span>效果预览</span>
              {hasCustom && (
                <span className="text-[10px] text-action-primary font-medium">已设置自定义颜色</span>
              )}
            </div>
            <div
              className={`rounded-xl border border-ink-disabled/60 p-3.5 text-center transition-all ${
                currentBg === 'yellow'
                  ? '!bg-[#fef08a] dark:!bg-[#854d0e]/40'
                  : currentBg === 'blue'
                    ? '!bg-[#bae6fd] dark:!bg-[#075985]/40'
                    : 'bg-surface-card'
              }`}
            >
              <div className="space-y-1">
                {target.pids.map((pid) => (
                  <div
                    key={pid}
                    className={`font-mono text-[13px] ${
                      currentFg === 'red' ? 'text-[#dc2626] font-bold' : 'text-ink-primary font-semibold'
                    }`}
                  >
                    {pid.toUpperCase()}
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* 格子背景颜色 */}
          <div>
            <div className="text-[11.5px] font-semibold text-ink-primary mb-2">格子背景颜色</div>
            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                disabled={readOnly}
                onClick={() => {
                  onSetBgColor('');
                  toast.success('已设为默认无色背景');
                }}
                className={`flex flex-col items-center justify-center gap-1.5 py-2.5 px-2 rounded-xl border text-[12px] font-medium transition-all cursor-pointer ${
                  !currentBg || currentBg === 'none'
                    ? 'border-action-primary bg-action-primary/10 text-action-primary ring-2 ring-action-primary/30 shadow-xs font-bold'
                    : 'border-edge bg-surface-subtle hover:bg-surface-card text-ink-secondary'
                }`}
              >
                <div className="w-5 h-5 rounded-full border border-dashed border-ink-muted bg-white flex items-center justify-center">
                  <span className="w-3 h-0.5 bg-red-400 rotate-45 transform" />
                </div>
                <span>默认无色</span>
              </button>

              <button
                type="button"
                disabled={readOnly}
                onClick={() => {
                  onSetBgColor('yellow');
                  toast.success('已设为黄色背景');
                }}
                className={`flex flex-col items-center justify-center gap-1.5 py-2.5 px-2 rounded-xl border text-[12px] font-medium transition-all cursor-pointer ${
                  currentBg === 'yellow'
                    ? 'border-amber-500 bg-[#fef08a] text-amber-950 ring-2 ring-amber-400 shadow-xs font-bold'
                    : 'border-amber-200 bg-amber-50/70 hover:bg-amber-100 text-amber-900'
                }`}
              >
                <span className="w-5 h-5 rounded-full bg-[#fef08a] border-2 border-amber-400 shadow-2xs" />
                <span>黄色</span>
              </button>

              <button
                type="button"
                disabled={readOnly}
                onClick={() => {
                  onSetBgColor('blue');
                  toast.success('已设为蓝色背景');
                }}
                className={`flex flex-col items-center justify-center gap-1.5 py-2.5 px-2 rounded-xl border text-[12px] font-medium transition-all cursor-pointer ${
                  currentBg === 'blue'
                    ? 'border-sky-500 bg-[#bae6fd] text-sky-950 ring-2 ring-sky-400 shadow-xs font-bold'
                    : 'border-sky-200 bg-sky-50/70 hover:bg-sky-100 text-sky-900'
                }`}
              >
                <span className="w-5 h-5 rounded-full bg-[#bae6fd] border-2 border-sky-400 shadow-2xs" />
                <span>蓝色</span>
              </button>
            </div>
          </div>

          {/* 字体颜色 */}
          <div>
            <div className="text-[11.5px] font-semibold text-ink-primary mb-2">款号字体颜色</div>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={readOnly}
                onClick={() => {
                  onSetFgColor('');
                  toast.success('已恢复默认黑色字体');
                }}
                className={`flex items-center justify-center gap-2 py-2.5 px-3 rounded-xl border text-[12px] font-medium transition-all cursor-pointer ${
                  !currentFg || currentFg === 'black'
                    ? 'border-action-primary bg-action-primary/10 text-action-primary ring-2 ring-action-primary/30 shadow-xs font-bold'
                    : 'border-edge bg-surface-subtle hover:bg-surface-card text-ink-secondary'
                }`}
              >
                <span className="w-3.5 h-3.5 rounded-full bg-slate-900" />
                <span>默认黑色</span>
              </button>

              <button
                type="button"
                disabled={readOnly}
                onClick={() => {
                  onSetFgColor('red');
                  toast.success('已设为红色字体');
                }}
                className={`flex items-center justify-center gap-2 py-2.5 px-3 rounded-xl border text-[12px] font-medium transition-all cursor-pointer ${
                  currentFg === 'red'
                    ? 'border-red-500 bg-red-50 text-red-600 ring-2 ring-red-400 shadow-xs font-bold'
                    : 'border-red-200 bg-red-50/60 hover:bg-red-100 text-red-600'
                }`}
              >
                <span className="w-3.5 h-3.5 rounded-full bg-red-600" />
                <span>红色字体</span>
              </button>
            </div>
          </div>
        </div>

        {/* 底部按钮栏 */}
        <div className="flex items-center justify-between border-t border-edge bg-surface-base px-5 py-3">
          {hasCustom && !readOnly ? (
            <button
              type="button"
              onClick={() => {
                onReset();
                toast.success('已恢复款号默认配色');
              }}
              className="flex items-center gap-1.5 text-[11.5px] text-ink-muted hover:text-stage-return-fg transition-colors cursor-pointer py-1"
            >
              <RotateCcw size={12} />
              恢复默认
            </button>
          ) : (
            <div />
          )}
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg bg-action-primary px-5 py-2 text-[12.5px] font-medium text-white hover:bg-action-primary-hover transition-colors shadow-sm cursor-pointer"
          >
            完成
          </button>
        </div>
      </div>
    </div>
  );
}


// 稳健解析坑位当前封面款号：优先有效 cover，回退到 pids[0]
export function getCoverPid(look: { cover?: string | null; pids: string[] }): string {
  const c = typeof look?.cover === 'string' ? look.cover.trim() : '';
  if (c && look.pids?.includes(c)) return c;
  return look?.pids?.[0] || '';
}

// 注脚内联编辑：值本身不动，值后面追加一段文案（售价注脚如 "券后" / "秒杀"，成本注脚如 "含税"）
// 用法和 CodeSuffixEditor 一致：Enter / Cmd+Enter / blur 保存，Esc 还原
function SuffixNoteEditor({ value, onSave, label, hint, hoverGroup = 'group-hover/price:opacity-100' }: {
  value: string;
  onSave: (v: string) => void;
  label: string;   // 「售价注脚」
  hint: string;    // 空值时的提示文案
  hoverGroup?: string; // 悬停哪个组才显形（跟着所在行/单元格）
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  useEffect(() => { if (!editing) setDraft(value); }, [value, editing]);

  if (editing) {
    return (
      <input
        autoFocus
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          const trimmed = draft.trim();
          if (trimmed !== value) onSave(trimmed);
          setEditing(false);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || ((e.metaKey || e.ctrlKey) && e.key === 'Enter')) {
            (e.target as HTMLInputElement).blur();
          }
          if (e.key === 'Escape') { setDraft(value); setEditing(false); }
        }}
        placeholder="+ 注脚"
        className="text-[10.5px] leading-4 text-ink-primary bg-surface-card border border-edge-strong rounded px-1.5 py-0.5 w-[80px] shadow-xs outline-none focus:border-ink-primary"
      />
    );
  }

  return (
    <span
      onClick={() => setEditing(true)}
      className={`select-none text-[10.5px] leading-4 cursor-pointer rounded px-1.5 py-0.5 transition-all ${
        value
          ? 'text-ink-secondary font-semibold bg-surface-card/70 hover:bg-surface-card border border-edge-subtle'
          : `opacity-0 group-hover:opacity-100 group-hover/cell:opacity-100 ${hoverGroup} text-ink-primary font-medium bg-surface-card/95 hover:bg-surface-card border border-dashed border-edge-strong shadow-2xs print:hidden`
      }`}
      title={value ? `${label}：${value}（点击修改，清空回车可清除）` : hint}
    >
      {value || '+ 注脚'}
    </span>
  );
}

function PriceSuffixEditor({ value, onSave }: { value: string; onSave: (v: string) => void }) {
  return (
    <SuffixNoteEditor
      value={value}
      onSave={onSave}
      label="售价注脚"
      hint='点击添加售价注脚（如"券后"、"秒杀"）'
      hoverGroup="group-hover/price:opacity-100"
    />
  );
}

// 成本/倍率注脚：行为和售价注脚一致，只是挂在成本行上
function CostSuffixEditor({ value, onSave }: { value: string; onSave: (v: string) => void }) {
  return (
    <SuffixNoteEditor
      value={value}
      onSave={onSave}
      label="成本注脚"
      hint='点击添加成本注脚（如"含税"、"按吊牌成本算"）'
      hoverGroup="group-hover/cost:opacity-100"
    />
  );
}

// 颜色行编辑入口：点击直接打开「颜色 / 色号」选择弹窗（按款号列出色号逐条勾选）；
// 没有传 onOpenPicker 时退回原来的内联文本编辑。覆盖态右上 X 一键清除（回退到 pid.colors union）
function ColorLineEditor({ value, defaultText, fgByColor, onSave, onClear, onOpenPicker }: {
  value: string; defaultText: string; onSave: (v: string) => void; onClear: () => void; onOpenPicker?: () => void;
  fgByColor?: Record<string, string>; // 颜色名 → #rrggbb（商品名称下面那行逐条上色）
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  useEffect(() => { if (!editing) setDraft(value); }, [value, editing]);
  const overridden = value !== '' && value !== defaultText;
  if (editing) {
    return (
      <input
        autoFocus
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          const trimmed = draft.trim();
          if (trimmed !== value) onSave(trimmed);
          setEditing(false);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || ((e.metaKey || e.ctrlKey) && e.key === 'Enter')) {
            (e.target as HTMLInputElement).blur();
          }
          if (e.key === 'Escape') { setDraft(value); setEditing(false); }
        }}
        className="text-[11.5px] leading-4 text-ink-secondary bg-transparent text-center border-0 outline-none w-full px-1"
        placeholder="颜色文案"
      />
    );
  }
  return (
    <span
      onClick={() => { if (onOpenPicker) onOpenPicker(); else setEditing(true); }}
      className={`select-none cursor-pointer rounded-sm px-1 hover:bg-surface-subtle ${overridden ? 'text-stage-return-fg' : 'text-ink-secondary'}`}
      title={onOpenPicker
        ? (overridden ? `已覆盖：${value}（点击按色号重选，× 还原）` : '点击按色号选择颜色')
        : (overridden ? `已覆盖：${value}（点击修改，× 还原）` : '点击修改颜色文案')}
    >
      {value
        ? colorSegments(value, fgByColor).map((seg, i) => (
            <span key={`${seg.text}-${i}`}>
              {i > 0 && ' / '}
              <span style={seg.color ? { color: seg.color } : undefined}>{seg.text}</span>
            </span>
          ))
        : '+ 颜色'}
      {overridden && (
        <button
          onClick={(e) => { e.stopPropagation(); onClear(); }}
          className="ml-1 text-ink-faint hover:text-stage-return-fg"
          title="还原到 pid.colors 自动拼接"
        >×</button>
      )}
    </span>
  );
}

// 颜色字色：勾选的颜色行右侧一个小色点，点开选色（商品名称下面那行按颜色上色）
function FontColorSwatch({ color, fgColors, editing, onOpen }: {
  color: string; fgColors: Record<string, string>; editing: boolean; onOpen: () => void;
}) {
  const value = colorFgOf(fgColors, color);
  return (
    <button
      type="button"
      onClick={onOpen}
      className={`flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] cursor-pointer ${
        editing ? 'border-action-primary bg-surface-card text-ink-primary' : 'border-edge text-ink-muted hover:bg-surface-card'
      }`}
      title={value ? `字体颜色 ${value}（点击修改）` : '设置这个颜色在表格里的字体颜色'}
    >
      <span
        className="h-3 w-3 rounded-full border border-black/10 dark:border-white/20"
        style={{ background: value || 'transparent' }}
      />
      字色
    </button>
  );
}

// 字色面板：8 个预设 + 自定义色值；「默认」= 清掉，回到灰字
function FontColorPicker({ color, current, draft, onDraft, onPick }: {
  color: string; current: string; draft: string; onDraft: (v: string) => void; onPick: (v: string) => void;
}) {
  return (
    <div className="mb-1 mt-1.5 ml-6 rounded-lg border border-edge bg-surface-card p-2">
      <div className="flex flex-wrap items-center gap-1.5">
        {COLOR_FG_PRESETS.map((p) => (
          <button
            key={p.value}
            type="button"
            onClick={() => onPick(p.value)}
            title={p.label}
            aria-label={`把「${color}」设成${p.label}色`}
            className={`h-5 w-5 rounded-full border cursor-pointer transition-transform hover:scale-110 ${
              current === p.value ? 'border-ink-primary ring-2 ring-action-primary/40' : 'border-edge'
            }`}
            style={{ background: p.value }}
          />
        ))}
        <button
          type="button"
          onClick={() => onPick('')}
          className="rounded-md border border-edge px-2 py-0.5 text-[11px] text-ink-secondary hover:bg-surface-subtle cursor-pointer"
          title="清除字色，回到默认灰字"
        >
          默认
        </button>
      </div>
      <div className="mt-1.5 flex items-center gap-1.5">
        <span className="shrink-0 text-[11px] text-ink-muted">自定义</span>
        <input
          value={draft}
          onChange={(e) => onDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') { e.preventDefault(); onPick(draft); }
          }}
          placeholder="dc2626 或 #dc2626"
          className="w-[128px] rounded-md border border-edge bg-surface-base px-2 py-1 font-mono text-[11px] text-ink-primary outline-none focus:border-action-primary"
        />
        <button
          type="button"
          onClick={() => onPick(draft)}
          disabled={!normalizeHexColor(draft)}
          className="rounded-md border border-edge px-2 py-1 text-[11px] text-ink-secondary hover:bg-surface-subtle disabled:opacity-40 cursor-pointer"
        >
          应用
        </button>
        {current && <span className="font-mono text-[10.5px] text-ink-faint">{current}</span>}
      </div>
    </div>
  );
}

// ── 颜色 / 色号选择弹窗：按款号列出色号（SKC + 颜色），逐条勾选要展示的颜色 ──
// 以前颜色行只能整段手输（"黑色 / 金扣黑带身" 一串，分不清哪个是哪个），
// 现在点开这里勾选，勾完拼回同一段文案（colorOverrideByLook），导出/协同都不用改。
function LookColorDialog({
  target,
  tray,
  resolveProduct,
  sampleColorsByPid,
  skcsByPid,
  codesByLook,
  fgByLook,
  onSave,
  onClose,
}: {
  target: { sectionId: string; lookId: string; pids: string[]; lookIdx?: number };
  tray: Tray;
  resolveProduct: (id: string) => Product;
  sampleColorsByPid?: Record<string, string[]>;
  skcsByPid?: Record<string, Array<{ code: string; color: string }>>;
  codesByLook?: Record<string, string>; // 手动添加的颜色 → 色号
  fgByLook?: Record<string, string>;   // 颜色名 → #rrggbb（商品名称下面那行的字体颜色）
  onSave: (value: string, codes: Record<string, string>, fgColors: Record<string, string>) => void;
  onClose: () => void;
}) {
  const section = tray.sections.find((x) => x.id === target.sectionId);
  const look = section?.looks.find((y) => y.id === target.lookId);
  const lookId = look?.id ?? target.lookId;
  const products = target.pids.map((pid) => resolveProduct(pid));
  const defaultText = defaultColorText(products, sampleColorsByPid);
  const currentText = tray.colorOverrideByLook?.[lookId] || defaultText;

  // 统一用 product.id（小写）当键：样衣色、SKC 列表在服务端也是按小写款号存的
  const options = useMemo(
    () => buildColorOptions({
      pids: products.map((p) => p.id),
      colorsByPid: Object.fromEntries(products.map((p) => [p.id, p.colors ?? []])),
      sampleColorsByPid,
      skcsByPid,
    }),
    [target.pids.join(','), resolveProduct, sampleColorsByPid, skcsByPid],
  );
  const groups = useMemo(() => {
    const map = new Map<string, typeof options>();
    for (const opt of options) {
      const list = map.get(opt.pid) || [];
      list.push(opt);
      map.set(opt.pid, list);
    }
    return [...map.entries()];
  }, [options]);

  const [selected, setSelected] = useState<string[]>(() => splitColorText(currentText));
  const [custom, setCustom] = useState('');
  const [customCode, setCustomCode] = useState('');
  // 手动添加的颜色 → 色号；列表里色号优先用 SKC 的，没有再用这里填的
  const [codes, setCodes] = useState<Record<string, string>>(() => codesByLook || {});
  const codeOf = (color: string, skc?: string) => skc || codes[color] || '';
  // 颜色 → 字体颜色；保存时只留仍然勾选的颜色
  const [fgColors, setFgColors] = useState<Record<string, string>>(() => fgByLook || {});
  const [fgEditing, setFgEditing] = useState<string | null>(null); // 正在调色的颜色名
  const [fgDraft, setFgDraft] = useState('');
  const setFg = (color: string, value: string) => {
    const hex = normalizeHexColor(value);
    setFgColors((prev) => {
      const next = { ...prev };
      if (hex) next[color] = hex; else delete next[color];
      return next;
    });
  };
  const openFg = (color: string) => {
    if (fgEditing === color) { setFgEditing(null); return; }
    setFgEditing(color);
    setFgDraft(colorFgOf(fgColors, color).replace('#', ''));
  };
  const has = (color: string) => selected.includes(color);
  const toggle = (color: string) =>
    setSelected((prev) => (prev.includes(color) ? prev.filter((c) => c !== color) : [...prev, color]));
  const addCustom = () => {
    const color = custom.trim();
    const code = customCode.trim();
    if (color) {
      setSelected((prev) => (prev.includes(color) ? prev : [...prev, color]));
      if (code) setCodes((prev) => ({ ...prev, [color]: code }));
    }
    setCustom('');
    setCustomCode('');
  };
  // 旧文案里手工写的内容（不在任何款号的色号列表里）也保留成可删的标签
  const extraSelected = selected.filter((c) => !options.some((o) => o.color === c));
  // 一个都不勾 = 回到自动拼接（存储层就是清掉 override），预览按最终会显示的内容给
  const preview = joinColorText(selected.length > 0 ? selected : splitColorText(defaultText));
  const save = () => {
    // 只留仍然选中的颜色对应的色号，删掉的颜色不再保留
    const keptCodes: Record<string, string> = {};
    for (const color of selected) {
      const code = (codes[color] || '').trim();
      if (code) keptCodes[color] = code;
    }
    // 字色跟着勾选走：勾掉的颜色不再保留它的配色
    onSave(colorOverrideValue(selected, defaultText), keptCodes, pruneColorFg(fgColors, selected));
    onClose();
  };

  return (
    <div className="look-color-dialog fixed inset-0 z-50 flex items-center justify-center p-3 select-none">
      <div className="absolute inset-0 bg-black/45 backdrop-blur-[2px] animate-in fade-in duration-150" onClick={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="颜色 / 色号选择"
        className="relative flex flex-col w-[430px] max-w-[95vw] max-h-[88vh] rounded-2xl border border-edge bg-surface-card shadow-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-150"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-edge px-5 py-3.5 bg-surface-base">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-action-primary/10 text-action-primary">
              <Palette size={16} />
            </div>
            <div>
              <h3 className="text-[14px] font-semibold text-ink-primary">颜色 / 色号</h3>
              <p className="text-[11px] text-ink-muted">
                {section?.label || ''} · 坑位 {typeof target.lookIdx === 'number' ? target.lookIdx + 1 : ''}（{target.pids.length} 款）
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1.5 text-ink-muted hover:bg-surface-subtle hover:text-ink-primary transition-colors cursor-pointer"
            aria-label="关闭"
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex items-center justify-between gap-2 border-b border-edge bg-surface-subtle/60 px-5 py-2">
          <div className="min-w-0 text-[12px] text-ink-secondary">
            <span className="text-ink-muted">展示：</span>
            <span className={preview ? 'font-medium text-ink-primary' : 'text-ink-faint'}>
              {preview
                ? colorSegments(preview, fgColors).map((seg, i) => (
                    <span key={`${seg.text}-${i}`}>
                      {i > 0 && ' / '}
                      <span style={seg.color ? { color: seg.color } : undefined}>{seg.text}</span>
                    </span>
                  ))
                : '（无）'}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setSelected(options.map((o) => o.color))}
              className="rounded-md border border-edge px-2 py-0.5 text-[11px] text-ink-secondary hover:bg-surface-card cursor-pointer"
            >
              全选
            </button>
            <button
              type="button"
              onClick={() => {
                // 还原默认 = 颜色和字色一起回到初始态：只回勾选的话，之前设的字色会留在
                // 仍然勾着的颜色上，看起来就是「还原默认还原不掉字色」
                setSelected(splitColorText(defaultText));
                setFgColors({});
                setFgEditing(null);
              }}
              className="rounded-md border border-edge px-2 py-0.5 text-[11px] text-ink-secondary hover:bg-surface-card cursor-pointer"
              title="回到按款号自动拼接的颜色，并清掉这个坑位的颜色字色"
            >
              还原默认
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-3 py-2">
          {options.length === 0 && (
            <div className="px-2 py-6 text-center text-[12px] text-ink-muted">这些款号暂时没有颜色数据，可在下方手动添加</div>
          )}
          {groups.map(([pid, list]) => (
            <div key={pid} className="mb-1">
              {groups.length > 1 && (
                <div className="px-2 pt-2 pb-1 font-mono text-[11px] text-ink-muted">{pid.toUpperCase()}</div>
              )}
              {list.map((opt) => (
                <div
                  key={`${opt.pid}|${opt.color}`}
                  className={`rounded-lg px-2 py-1.5 transition-colors ${has(opt.color) ? 'bg-action-primary/10' : 'hover:bg-surface-subtle'}`}
                >
                  <div className="flex w-full items-center gap-2">
                    <button
                      type="button"
                      onClick={() => toggle(opt.color)}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer"
                    >
                      <span
                        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                          has(opt.color) ? 'border-action-primary bg-action-primary text-white' : 'border-ink-disabled'
                        }`}
                      >
                        {has(opt.color) && <Check size={11} strokeWidth={3} />}
                      </span>
                      <span
                        className="text-[12.5px] text-ink-primary"
                        style={has(opt.color) && colorFgOf(fgColors, opt.color) ? { color: colorFgOf(fgColors, opt.color) } : undefined}
                      >
                        {opt.color}
                      </span>
                      {codeOf(opt.color, opt.code) && (
                        <span className="font-mono text-[10.5px] text-ink-faint">{codeOf(opt.color, opt.code)}</span>
                      )}
                      {opt.sample && (
                        <span className="rounded bg-amber-100 px-1 text-[9px] text-amber-700 dark:bg-amber-950/60 dark:text-amber-300">样衣</span>
                      )}
                    </button>
                    {has(opt.color) && <FontColorSwatch color={opt.color} fgColors={fgColors} editing={fgEditing === opt.color} onOpen={() => openFg(opt.color)} />}
                  </div>
                  {fgEditing === opt.color && (
                    <FontColorPicker
                      color={opt.color}
                      current={colorFgOf(fgColors, opt.color)}
                      draft={fgDraft}
                      onDraft={setFgDraft}
                      onPick={(v) => setFg(opt.color, v)}
                    />
                  )}
                </div>
              ))}
            </div>
          ))}

          {extraSelected.length > 0 && (
            <div className="mb-1">
              <div className="px-2 pt-2 pb-1 text-[11px] text-ink-muted">手动添加 / 旧文案</div>
              <div className="flex flex-wrap gap-1.5 px-2">
                {extraSelected.map((color) => (
                  <span key={color} className="inline-flex items-center gap-1 rounded-full bg-surface-subtle px-2 py-0.5 text-[12px] text-ink-primary">
                    <span style={colorFgOf(fgColors, color) ? { color: colorFgOf(fgColors, color) } : undefined}>{color}</span>
                    {codeOf(color) && <span className="font-mono text-[10px] text-ink-faint">{codeOf(color)}</span>}
                    <button
                      type="button"
                      onClick={() => openFg(color)}
                      className="flex h-3.5 w-3.5 items-center justify-center rounded-full border border-edge cursor-pointer"
                      style={{ background: colorFgOf(fgColors, color) || 'transparent' }}
                      title="设置这个颜色的字体颜色"
                      aria-label={`设置「${color}」的字体颜色`}
                    />
                    <button
                      type="button"
                      onClick={() => toggle(color)}
                      className="text-ink-faint hover:text-action-danger-fg cursor-pointer"
                      aria-label={`移除 ${color}`}
                    >
                      <X size={11} />
                    </button>
                  </span>
                ))}
              </div>
              {fgEditing && extraSelected.includes(fgEditing) && (
                <FontColorPicker
                  color={fgEditing}
                  current={colorFgOf(fgColors, fgEditing)}
                  draft={fgDraft}
                  onDraft={setFgDraft}
                  onPick={(v) => setFg(fgEditing, v)}
                />
              )}
            </div>
          )}
        </div>

        <div className="border-t border-edge bg-surface-base px-5 py-3">
          <div className="flex items-center gap-2">
            <input
              value={customCode}
              onChange={(e) => setCustomCode(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') { e.preventDefault(); addCustom(); }
              }}
              placeholder="色号"
              className="w-[92px] shrink-0 rounded-lg border border-edge bg-surface-card px-2.5 py-1.5 font-mono text-[12px] text-ink-primary outline-none focus:border-action-primary"
              title="选填：这个颜色的色号（如 1937 / SKC 编码）"
            />
            <input
              value={custom}
              onChange={(e) => setCustom(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') { e.preventDefault(); addCustom(); }
              }}
              placeholder="手动添加颜色，如 金扣黑带身"
              className="min-w-0 flex-1 rounded-lg border border-edge bg-surface-card px-2.5 py-1.5 text-[12px] text-ink-primary outline-none focus:border-action-primary"
            />
            <button
              type="button"
              onClick={addCustom}
              disabled={!custom.trim()}
              className="shrink-0 rounded-lg border border-edge px-2.5 py-1.5 text-[12px] text-ink-secondary hover:bg-surface-subtle disabled:opacity-40 cursor-pointer"
            >
              添加
            </button>
          </div>
          <div className="mt-3 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-edge px-3 py-1.5 text-[12px] text-ink-secondary hover:bg-surface-subtle cursor-pointer"
            >
              取消
            </button>
            <button
              type="button"
              onClick={save}
              className="rounded-lg bg-action-primary px-3.5 py-1.5 text-[12px] font-medium text-white hover:opacity-90 cursor-pointer"
            >
              保存
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// 样衣 SKC 物料面板：嵌入翻单面板（RestockPicker）顶部，按 smCode 分组列出 SKC + 面料/里料/供应商
// 数据源：/api/samples/materials?codes=...（后端带 1h 缓存）
// 显示策略：列出领猫 BOM 的全部 SKC（包括未转大货的样衣色如驼色），方便翻单时统一规划
// ── 翻单计划面板模块级内存缓存（SWR 策略）：二次打开秒开，切换款号无需重复等待 ──
const sampleMaterialsCache = new Map<string, { rows: SampleMaterialRow[]; at: number }>();
const restockStockCache = new Map<string, { items: RestockStockFabric[]; at: number }>();
const PANEL_CACHE_FRESH_MS = 5 * 60 * 1000; // 5 分钟新鲜度

function SampleMaterialsPanel({
  pids,
  colors,
}: {
  pids: string[];
  colors?: string[];
}) {
  const [open, setOpen] = useState(false);
  const cacheKey = useMemo(() => (pids || []).map((p) => p.toUpperCase().trim()).filter(Boolean).sort().join(','), [pids]);
  const cached = sampleMaterialsCache.get(cacheKey);

  const [rows, setRows] = useState<SampleMaterialRow[]>(() => cached?.rows || []);
  const [loading, setLoading] = useState(() => !cached);
  const [error, setError] = useState<string | null>(null);

  const doFetch = (force = false) => {
    if (!cacheKey) {
      setRows([]); setLoading(false); setError(null);
      return;
    }
    const cur = sampleMaterialsCache.get(cacheKey);
    if (!force && cur && Date.now() - cur.at < PANEL_CACHE_FRESH_MS) {
      setRows(cur.rows);
      setLoading(false);
      setError(null);
      return;
    }
    if (!cur) setLoading(true);
    setError(null);
    fetchSampleMaterials(pids)
      .then((r) => {
        const items = r.items || [];
        sampleMaterialsCache.set(cacheKey, { rows: items, at: Date.now() });
        setRows(items);
        setError(null);
      })
      .catch((e) => {
        setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        setLoading(false);
      });
  };

  useEffect(() => {
    doFetch(false);
  }, [cacheKey]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!pids || pids.length === 0) return null;
  // 不再按「products.colors」过滤驼色等未转大货 SKC：用户在货盘面板里需要看到所有 BOM SKC
  // 才能完整规划翻单（驼色虽然没转大货，但 BOM 里有面料数据，应该能选、能填翻单计划）
  // 但如果商品名称里已经勾了具体色号，就只展示这些颜色（一个都对不上时保留全部）
  const filteredRows = (() => {
    const list = (colors || []).map((c) => c.trim()).filter(Boolean);
    if (list.length === 0) return rows;
    const kept = rows.filter((r) => {
      const c = String(r.colorName || '').trim();
      if (!c) return true;
      return list.some((a) => c === a || c.includes(a) || a.includes(c));
    });
    return kept.length > 0 ? kept : rows;
  })();
  // 按 smCode 分组
  const byCode = new Map<string, SampleMaterialRow[]>();
  for (const r of filteredRows) {
    if (!byCode.has(r.smCode)) byCode.set(r.smCode, []);
    byCode.get(r.smCode)!.push(r);
  }
  const skcCount = filteredRows.length;
  const codeCount = byCode.size;
  return (
    <div className="border-b border-edge bg-surface-subtle">
      <button
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between px-5 py-2 text-left hover:bg-surface-card"
        title={open ? '折叠样衣 SKC 物料' : '展开样衣 SKC 物料（面料/里料/供应商）'}
      >
        <span className="text-[12px] font-semibold text-ink-primary">
          样衣 SKC 物料
          {!loading && (skcCount > 0 || error) && (
            <span className="ml-2 text-[11px] font-normal text-ink-muted">
              {error ? (
                <span className="inline-flex items-center gap-1 text-stage-return-fg">
                  <span>查询失败：{error}</span>
                  <span
                    role="button"
                    tabIndex={0}
                    onClick={(e) => { e.stopPropagation(); doFetch(true); }}
                    className="underline hover:opacity-80 font-medium ml-1 cursor-pointer"
                  >
                    重试
                  </span>
                </span>
              ) : `${codeCount} 款号 · ${skcCount} 个 SKC`}
            </span>
          )}
          {loading && <span className="ml-2 text-[11px] font-normal text-ink-muted">查询中…</span>}
        </span>
        <span className="text-[11px] text-ink-muted">{open ? '▲ 收起' : '▼ 展开'}</span>
      </button>
      {open && (
        <div className="max-h-[260px] overflow-auto px-5 pb-3">
          {loading && <div className="py-3 text-center text-[11.5px] text-ink-muted">加载中…</div>}
          {error && !loading && (
            <div className="py-3 text-center text-[11.5px] text-stage-return-fg">
              查询失败：{error}
              <button
                type="button"
                onClick={() => doFetch(true)}
                className="ml-2 text-action-link underline font-medium cursor-pointer"
              >
                点击重试
              </button>
            </div>
          )}
          {!loading && !error && skcCount === 0 && (
            <div className="py-3 text-center text-[11.5px] text-ink-muted">
              这 {pids.length} 个款号在领猫样衣 BOM 里没有面料/里料记录
              <br />
              <span className="text-ink-faint">fabric_Q 面料表里的翻单最大单量，请看下面「面料信息已更新」面板</span>
            </div>
          )}
          {!loading && !error && skcCount > 0 && (
            <div className="space-y-3">
              {[...byCode.entries()].map(([code, items]) => (
                <div key={code} className="rounded border border-edge bg-surface-card p-2.5">
                  <div className="text-[11.5px] font-semibold text-ink-primary">{code}</div>
                  <div className="mt-1 space-y-1">
                    {items.map((r) => (
                      <div key={`${r.smCode}-${r.skc}`} className="flex items-baseline gap-3 text-[11px] text-ink-secondary">
                        <span className="w-[120px] font-mono text-ink-primary">{r.skc}</span>
                        <span className="w-[80px] truncate" title={r.colorName}>{r.colorName}</span>
                        <span className="flex-1 truncate" title={`面料：${r.fabricMt}${r.liningMt ? `｜里料：${r.liningMt}` : ''}`}>
                          {r.fabricMt && <span>面料：{r.fabricMt}</span>}
                          {r.fabricMt && r.liningMt && <span className="mx-1 text-ink-faint">｜</span>}
                          {r.liningMt && <span>里料：{r.liningMt}</span>}
                        </span>
                        <span className="w-[110px] truncate text-ink-muted" title={r.supplierShort}>{r.supplierShort}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// 翻单最大单量面板：拉 fabric_Q 面料表，按 (mtCode+mtSpecName) 聚合米数，算 maxPcs = floor(M / 用量 / 1.05)
// 「同一卷面料一视同仁」：在仓+在途+工厂现货+可订货 全加进 M，不区分 PO 物料 / 大货现货
//   同一卷面料被多个 SKC 引用时，按 (mtCode+mtSpecName+warehouse) 取 max 避免累加
// 默认收起（open: false），避免在移动端/小屏弹窗中占据大量垂直空间遮挡下方的翻单表单；
// 顶部提示条保留核心信息（卷数、SKC数），需要对照面料库存/最大单量时可点「▼ 展开」
function RestockStockPanel({ pids }: { pids: string[] }) {
  const [open, setOpen] = useState(false);
  const cacheKey = useMemo(() => (pids || []).map((p) => p.toUpperCase().trim()).filter(Boolean).sort().join(','), [pids]);
  const cached = restockStockCache.get(cacheKey);

  const [items, setItems] = useState<RestockStockFabric[]>(() => cached?.items || []);
  const [loading, setLoading] = useState(() => !cached);
  const [error, setError] = useState<string | null>(null);

  const doFetch = (force = false) => {
    if (!cacheKey) {
      setItems([]); setLoading(false); setError(null);
      return;
    }
    const cur = restockStockCache.get(cacheKey);
    if (!force && cur && Date.now() - cur.at < PANEL_CACHE_FRESH_MS) {
      setItems(cur.items);
      setLoading(false);
      setError(null);
      return;
    }
    if (!cur) setLoading(true);
    setError(null);
    fetchRestockStock({ pids })
      .then((r) => {
        const resItems = r.items || [];
        restockStockCache.set(cacheKey, { items: resItems, at: Date.now() });
        setItems(resItems);
        setError(null);
      })
      .catch((e) => {
        setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        setLoading(false);
      });
  };

  useEffect(() => {
    doFetch(false);
  }, [cacheKey]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!pids || pids.length === 0) return null;
  const fabCount = items.length;
  const skcSet = new Set();
  for (const f of items) for (const s of f.skcs) skcSet.add(s.skc);
  return (
    <div className="border-b border-orange-300 bg-orange-50">
      <button
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3 sm:px-5 py-2 text-left hover:bg-orange-100"
        title={open ? '折叠最大单量' : '展开最大单量'}
      >
        <span className="flex flex-wrap items-center gap-1.5 text-[12px] font-semibold text-orange-900">
          <CircleAlert size={13} className="text-orange-600 flex-shrink-0" />
          <span>面料信息已更新（在仓/在途/工厂现货/可订货 已重算最大单量）</span>
          {!loading && (fabCount > 0 || error) && (
            <span className="text-[11px] font-normal text-orange-700 whitespace-nowrap">
              {error ? (
                <span className="inline-flex items-center gap-1 text-stage-return-fg">
                  <span>查询失败：{error}</span>
                  <span
                    role="button"
                    tabIndex={0}
                    onClick={(e) => { e.stopPropagation(); doFetch(true); }}
                    className="underline hover:opacity-80 font-medium ml-1 cursor-pointer"
                  >
                    重试
                  </span>
                </span>
              ) : `${fabCount} 卷面料 · ${skcSet.size} 个 SKC`}
            </span>
          )}
          {loading && <span className="text-[11px] font-normal text-orange-700">查询中…</span>}
        </span>
        <span className="text-[11px] text-orange-700 whitespace-nowrap flex-shrink-0">{open ? '▲ 收起' : '▼ 展开'}</span>
      </button>
      {open && (
        <div className="max-h-[220px] overflow-auto bg-surface-card px-5 pb-3">
          {loading && <div className="py-3 text-center text-[11.5px] text-ink-muted">加载中…</div>}
          {error && !loading && (
            <div className="py-3 text-center text-[11.5px] text-stage-return-fg">
              查询失败：{error}
              <button
                type="button"
                onClick={() => doFetch(true)}
                className="ml-2 text-action-link underline font-medium cursor-pointer"
              >
                点击重试
              </button>
            </div>
          )}
          {!loading && !error && fabCount === 0 && (
            <div className="py-3 text-center text-[11.5px] text-ink-muted">
              这 {pids.length} 个款号在 fabric_Q 面料表里没有记录
            </div>
          )}
          {!loading && !error && fabCount > 0 && (
            <div className="space-y-2 pt-2">
              {items.map((f) => (
                <div key={`${f.mtCode}-${f.mtSpecName || ''}`} className="rounded border border-edge p-2">
                  <div className="flex items-baseline justify-between text-[11.5px]">
                    <div className="font-semibold text-ink-primary">
                      {f.mtName || f.mtCode} {f.mtSpecName && <span className="font-mono text-ink-muted">{f.mtSpecName}</span>}
                    </div>
                    <div className="text-ink-secondary">合计 <span className="font-bold text-ink-primary">{f.M.toFixed(0)}</span> 米</div>
                  </div>
                  {f.supplierName && <div className="mt-0.5 text-[10.5px] text-ink-muted">供应商：{f.supplierName}</div>}
                  <div className="mt-1.5 grid grid-cols-1 gap-0.5">
                    {f.skcs.map((s) => (
                      <div key={s.skc} className="flex items-baseline gap-3 text-[11px] text-ink-secondary">
                        <span className="w-[110px] font-mono text-ink-primary">{s.skc}</span>
                        <span className="w-[80px] text-ink-muted">用量 {s.useAmt}</span>
                        <span className="flex-1 truncate text-ink-muted" title={`面料仓 ${s.stockAt.toFixed(0)}米 ｜ 工厂现货 ${s.factorySpot.toFixed(0)}米 ｜ 在途 ${s.inTransit}米 ｜ 可订货 ${s.orderable}米`}>
                          面料仓 {s.stockAt.toFixed(0)} · 工厂现货 {s.factorySpot.toFixed(0)} · 在途 {s.inTransit} · 可订货 {s.orderable}
                        </span>
                        <span className="font-bold text-stage-peak-fg">最大 {s.maxPcs}件</span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// 售价 / 马总价 单元格内联编辑：点文字变 input，Enter/blur 保存，Esc 还原
// 覆盖态用 stage-return-fg（橙红）小环标记，右上 X 一键清除（回退到 BI / 领猫价）
function PriceEditor({
  value, isOverridden, onSave, onClear, placeholder, kind,
}: {
  value: string;
  isOverridden: boolean;
  onSave: (v: string) => void;
  onClear: () => void;
  placeholder?: string;
  kind: 'price' | 'mprice';
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  useEffect(() => { if (!editing) setDraft(value); }, [value, editing]);

  const isMprice = kind === 'mprice';
  const cls = isMprice
    ? 'text-[10.5px] leading-4 text-action-danger-fg'
    : 'text-[13px] font-bold leading-4 text-action-danger-fg';
  const ph = placeholder ?? (isMprice ? '马总价' : '待定价');
  // 无边框：input 融进行里，仅靠背景色 + 居中文字 + placeholder 视觉标记；Enter / blur 保存
  const inputCls = `${cls} w-full bg-transparent text-center border-0 outline-none px-1`;

  if (editing) {
    return (
      <input
        autoFocus
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          const trimmed = draft.trim();
          // draft === value 视为不变，不触发 setState 噪音
          if (trimmed !== value) onSave(trimmed);
          setEditing(false);
        }}
        onKeyDown={(e) => {
          // 保存：Enter 触发；Cmd/Ctrl + Enter 兜底（中文输入法下 Enter 会被拦截去确认候选字）
          if (e.key === 'Enter' || ((e.metaKey || e.ctrlKey) && e.key === 'Enter')) {
            (e.target as HTMLInputElement).blur();
          }
          if (e.key === 'Escape') { setDraft(value); setEditing(false); }
        }}
        placeholder={ph}
        className={inputCls}
      />
    );
  }

  return (
    <span className="inline-flex items-center justify-center gap-1">
      <span
        onClick={() => setEditing(true)}
        className={`${cls} cursor-text rounded-sm px-1 hover:bg-surface-subtle`}
        title={isOverridden ? '已手动编辑（点击修改，点 × 清除）' : '点击编辑'}
      >
        {value || <span className="text-ink-faint">{ph}</span>}
      </span>
      {isOverridden && (
        <button
          onClick={(e) => { e.stopPropagation(); onClear(); }}
          className="text-ink-faint hover:text-stage-return-fg"
          title="清除手动编辑（恢复为 BI / 领猫价）"
        >
          <X size={10} />
        </button>
      )}
    </span>
  );
}

// 图片加载失败兜底：样衣款 / 缺图款 fallback 显示款号首字母占位（避免浏览器默认破图小图标）
function SafeImg({ src, alt, className, fallbackText, pid, onClick, title }: { src: string; alt?: string; className?: string; fallbackText?: string; pid?: string; onClick?: () => void; title?: string }) {
  const [errored, setErrored] = useState(false);
  // OSS 取不到图时（Key 失效 / 欠费 / 网络），改试服务端本地那份备份，别整页变占位符
  const [localRetry, setLocalRetry] = useState<string | null>(null);

  useEffect(() => {
    setErrored(false);
    setLocalRetry(null);
  }, [src]);

  const displaySrc = localRetry || src;

  if (!src || errored) {
    // 占位字符：优先用款号首字母（如 ME13FW006 → ME），回退到 alt，最后回退到「无图」
    const placeholder = (pid || alt || '').slice(0, 2).toUpperCase() || fallbackText || '无图';
    return (
      <div
        onClick={onClick}
        className={`${className ?? ''} flex items-center justify-center bg-gradient-to-br from-surface-subtle to-surface-muted text-[10px] font-semibold tracking-wide text-ink-muted`}
        title={title ?? (pid ? `无图：${pid}` : '无图')}
      >
        {placeholder}
      </div>
    );
  }
  return (
    <img
      key={displaySrc}
      src={displaySrc}
      alt={alt ?? ''}
      className={className}
      onError={() => {
        if (!localRetry) {
          const local = ossUrlToLocalUpload(src);
          if (local) {
            console.warn('[SafeImg] OSS 图片加载失败，改读服务器本地备份:', src, '→', local);
            setLocalRetry(local);
            return;
          }
        }
        console.warn('[SafeImg] 图片加载失败:', displaySrc);
        setErrored(true);
      }}
      onClick={onClick}
      title={title}
    />
  );
}

// BOM 成本内联编辑：跟 PriceEditor 完全一致的点文字变 input 模式
// 区别：黑色非加粗（小一号文字，让售价 / 倍率仍是视觉重点）
// 通过 ref 暴露 startEdit()，让外层「整行可点」能触发编辑
const CostEditor = forwardRef<
  { startEdit: () => void },
  {
    value: string;
    isOverridden: boolean;
    onSave: (v: string) => void;
    onClear: () => void;
    placeholder?: string;
    kind: 'cost' | 'mcost';
  }
>(function CostEditor({ value, isOverridden, onSave, onClear, placeholder, kind }, ref) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  useEffect(() => { if (!editing) setDraft(value); }, [value, editing]);

  const isMcost = kind === 'mcost';
  const cls = isMcost
    ? 'text-[11px] leading-4 text-ink-primary'
    : 'text-[12px] leading-4 text-ink-primary';
  const ph = placeholder ?? (isMcost ? '马总成本' : '待录成本');

  // 暴露 startEdit 给整行可点的 wrapper
  useImperativeHandle(ref, () => ({ startEdit: () => setEditing(true) }), []);

  if (editing) {
    return (
      <input
        autoFocus
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          const trimmed = draft.trim();
          if (trimmed !== value) onSave(trimmed);
          setEditing(false);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || ((e.metaKey || e.ctrlKey) && e.key === 'Enter')) {
            (e.target as HTMLInputElement).blur();
          }
          if (e.key === 'Escape') { setDraft(value); setEditing(false); }
        }}
        placeholder={ph}
        className={`${cls} w-full min-w-[60px] bg-transparent text-center border-0 outline-none px-1`}
      />
    );
  }

  return (
    <div className="flex items-center justify-center gap-0.5">
      <span
        onClick={() => setEditing(true)}
        className={`${cls} cursor-text rounded-sm hover:bg-surface-subtle text-center px-1`}
        title={isOverridden ? '已手动编辑（点击修改，点 × 清除）' : '点击录入 BOM 成本'}
      >
        {value || <span className="text-ink-faint">{ph}</span>}
      </span>
      {isOverridden && (
        <button
          onClick={(e) => { e.stopPropagation(); onClear(); }}
          className="text-ink-faint hover:text-stage-return-fg"
          title="清除手动编辑（恢复为 BI bom商品成本）"
        >
          <X size={10} />
        </button>
      )}
    </div>
  );
});

// 尺码范围内联编辑：点击文字变 input，Enter/blur 保存，Esc 还原
// 覆盖态旁边展示小 ×，支持点 × 一键清除（恢复为默认尺码范围）
function SizeEditor({
  value,
  isOverridden,
  onSave,
  onClear,
  placeholder = '—',
}: {
  value: string;
  isOverridden: boolean;
  onSave: (v: string) => void;
  onClear: () => void;
  placeholder?: string;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  useEffect(() => { if (!editing) setDraft(value); }, [value, editing]);

  const cls = 'text-[11.5px] font-mono text-ink-primary leading-4';
  const ph = placeholder || '—';
  const inputCls = `${cls} w-full min-w-[50px] bg-transparent text-center border-0 outline-none px-1`;

  if (editing) {
    return (
      <input
        autoFocus
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          const trimmed = draft.trim();
          if (trimmed !== value) onSave(trimmed);
          setEditing(false);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || ((e.metaKey || e.ctrlKey) && e.key === 'Enter')) {
            (e.target as HTMLInputElement).blur();
          }
          if (e.key === 'Escape') { setDraft(value); setEditing(false); }
        }}
        placeholder={ph}
        className={inputCls}
      />
    );
  }

  return (
    <div className="flex items-center justify-center gap-0.5">
      <span
        onClick={() => setEditing(true)}
        className={`${cls} cursor-text rounded-sm px-1 hover:bg-surface-subtle text-center ${isOverridden ? 'text-stage-return-fg font-medium' : ''}`}
        title={isOverridden ? '已手动编辑（点击修改，点 × 清除恢复默认尺码）' : '点击编辑尺码范围'}
      >
        {value || <span className="text-ink-faint">{ph}</span>}
      </span>
      {isOverridden && (
        <button
          onClick={(e) => { e.stopPropagation(); onClear(); }}
          className="text-ink-faint hover:text-stage-return-fg"
          title="清除手动编辑（恢复为默认尺码范围）"
        >
          <X size={10} />
        </button>
      )}
    </div>
  );
}

// 通用文本单元格编辑器：点击/悬停铅笔进入输入，单行 Enter 保存、多行失焦或 Cmd/Ctrl+Enter 保存，Esc 取消，× 清除 override
function EditableTextCell({
  value,
  isOverridden = false,
  onSave,
  onClear,
  placeholder = '—',
  multiline = true,
  className = '',
  textClassName = '',
  display,
  disabled = false,
  title = '点击编辑',
  clickToEdit = true,
  showEditButton = true,
}: {
  value: string;
  isOverridden?: boolean;
  onSave: (v: string) => void;
  onClear?: () => void;
  placeholder?: string;
  multiline?: boolean;
  className?: string;
  textClassName?: string;
  display?: ReactNode;
  disabled?: boolean;
  title?: string;
  clickToEdit?: boolean;
  showEditButton?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  useEffect(() => { if (!editing) setDraft(value); }, [value, editing]);
  const commit = () => {
    const trimmed = draft.trim();
    if (trimmed !== value) onSave(trimmed);
    setEditing(false);
  };
  if (editing) {
    const props = {
      autoFocus: true,
      value: draft,
      onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setDraft(e.target.value),
      onBlur: commit,
      onKeyDown: (e: ReactKeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        if (e.key === 'Escape') { e.preventDefault(); setDraft(value); setEditing(false); return; }
        if (!multiline && e.key === 'Enter') { e.preventDefault(); (e.target as HTMLElement).blur(); return; }
        if (multiline && (e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); (e.target as HTMLElement).blur(); }
      },
      placeholder,
      className: `${textClassName} w-full min-w-[56px] rounded border border-edge-strong bg-surface-card px-1 py-0.5 text-center outline-none`,
    };
    return multiline
      ? <textarea {...props} rows={Math.max(2, draft.split('\n').length)} />
      : <input {...props} />;
  }
  const editable = !disabled;
  return (
    <div
      className={`group/editcell relative ${className}`}
      onClick={editable && clickToEdit ? (e) => { e.stopPropagation(); setEditing(true); } : undefined}
      title={editable ? title : undefined}
    >
      <div className={`${editable && clickToEdit ? 'cursor-text' : ''} ${textClassName}`}>
        {display ?? (value
          ? value.split('\n').map((line, i) => <div key={i}>{line || '\u00a0'}</div>)
          : <span className="text-ink-faint">{placeholder}</span>)}
      </div>
      {editable && isOverridden && onClear && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onClear(); }}
          className="absolute -right-1.5 -top-1.5 z-10 rounded-full bg-surface-card p-0.5 text-ink-faint hover:text-stage-return-fg"
          title="清除自定义内容，恢复自动数据"
        >
          <X size={9} />
        </button>
      )}
      {editable && showEditButton && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); setEditing(true); }}
          className="absolute right-0 top-0 z-10 rounded p-0.5 text-ink-faint opacity-0 transition-opacity hover:text-ink-primary group-hover/editcell:opacity-100 print:hidden"
          title={title}
        >
          <Pencil size={10} />
        </button>
      )}
    </div>
  );
}

// 查找款号是否存在手动覆盖的修饰名（忽略大小写）
function getShortOverride(overrides?: Record<string, string>, pid?: string): string | undefined {
  if (!overrides || !pid) return undefined;
  if (overrides[pid] !== undefined) return overrides[pid];
  const lower = pid.toLowerCase();
  for (const [k, v] of Object.entries(overrides)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

// 商品短名前缀/修饰名称内联编辑器（如「长款小香考拉」「小香风」）
// 点击文字变为输入框，Enter/blur 保存，Esc 取消；手动修改后可点小 × 恢复自动推导
function ShortNameEditor({
  short,
  isOverridden,
  onSave,
  onClear,
  className,
  textClassName,
  disabled = false,
}: {
  short: string;
  isOverridden: boolean;
  onSave?: (val: string) => void;
  onClear?: () => void;
  className?: string;
  textClassName?: string;
  disabled?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(short);

  useEffect(() => {
    if (!editing) setDraft(short);
  }, [short, editing]);

  const commit = (val: string) => {
    const trimmed = val.trim();
    if (trimmed && trimmed !== short) {
      onSave?.(trimmed);
    } else if (!trimmed && isOverridden) {
      onClear?.();
    }
    setEditing(false);
  };

  if (editing) {
    return (
      <span className="short-name-editor inline-flex items-center" onClick={(e) => e.stopPropagation()}>
        <input
          autoFocus
          value={draft}
          onFocus={(e) => e.target.select()}
          onChange={(e) => setDraft(e.target.value)}
          onClick={(e) => e.stopPropagation()}
          onBlur={() => commit(draft)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter' || ((e.metaKey || e.ctrlKey) && e.key === 'Enter')) {
              e.preventDefault();
              commit(draft);
            }
            if (e.key === 'Escape') {
              setDraft(short);
              setEditing(false);
            }
          }}
          placeholder={short || '修饰名'}
          style={{ width: `${Math.max((draft || short).length + 1.5, 4)}ch` }}
          className={`short-name-input max-w-[140px] rounded px-1 py-0 bg-surface-card border border-action-primary text-ink-primary outline-none shadow-sm ${
            textClassName || 'text-[11px] font-sans'
          }`}
        />
      </span>
    );
  }

  const defaultColorCls = isOverridden
    ? 'text-stage-return-fg font-semibold'
    : 'text-ink-secondary hover:text-ink-primary';

  return (
    <span
      className={`short-name-editor inline-flex items-center gap-0.5 group/short cursor-pointer rounded px-0.5 hover:bg-surface-subtle transition-colors ${className ?? ''}`}
      onClick={(e) => {
        if (disabled) return;
        e.stopPropagation();
        setEditing(true);
      }}
      title={
        isOverridden
          ? `修饰名称：${short}（已自定义，点击修改，点 × 恢复自动推导）`
          : `修饰名称：${short}（点击修改）`
      }
    >
      <span
        className={`whitespace-nowrap select-none underline decoration-dashed decoration-ink-faint/60 underline-offset-2 group-hover/short:decoration-action-primary ${
          textClassName || `text-[11px] font-sans ${defaultColorCls}`
        }`}
      >
        {short}
      </span>
      {isOverridden && !disabled && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onClear?.();
          }}
          className="text-ink-faint hover:text-stage-return-fg p-0.5 leading-none transition-colors rounded hover:bg-surface-base"
          title="恢复自动推导修饰名"
        >
          <X size={10} />
        </button>
      )}
    </span>
  );
}

// 可售量内联编辑器：只有存在云仓的颜色才渲染。
// 默认值 = 现货 + 在途 - 云仓（最低 0），点数字改成手动值，清空后回到自动算。
function SellableQtyEditor({
  value,
  isOverridden,
  onSave,
  onClear,
  disabled = false,
}: {
  value: number | string;
  isOverridden: boolean;
  onSave?: (val: string) => void;
  onClear?: () => void;
  disabled?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(String(value));

  useEffect(() => {
    if (!editing) setDraft(String(value));
  }, [value, editing]);

  const commit = (val: string) => {
    const trimmed = val.trim();
    if (trimmed && trimmed !== String(value)) {
      onSave?.(trimmed);
    } else if (!trimmed && isOverridden) {
      onClear?.();
    }
    setEditing(false);
  };

  if (editing) {
    return (
      <span className="inline-flex items-center" onClick={(e) => e.stopPropagation()}>
        <span className="text-[11px]">可售</span>
        <input
          autoFocus
          inputMode="numeric"
          value={draft}
          onFocus={(e) => e.target.select()}
          onChange={(e) => setDraft(e.target.value.replace(/[^\d.]/g, ''))}
          onClick={(e) => e.stopPropagation()}
          onBlur={() => commit(draft)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') {
              e.preventDefault();
              commit(draft);
            }
            if (e.key === 'Escape') {
              setDraft(String(value));
              setEditing(false);
            }
          }}
          style={{ width: `${Math.max(String(draft || value).length + 1, 3)}ch` }}
          className="rounded px-0.5 py-0 bg-surface-card border border-action-primary text-ink-primary outline-none shadow-sm text-[11px] font-sans"
        />
      </span>
    );
  }

  return (
    <span
      className={`inline-flex items-center gap-0.5 group/sellable rounded px-0.5 ${
        disabled ? '' : 'cursor-pointer hover:bg-surface-subtle transition-colors'
      }`}
      onClick={(e) => {
        if (disabled) return;
        e.stopPropagation();
        setEditing(true);
      }}
      title={
        isOverridden
          ? `可售量：${value}（已手动修改，点击改回自动计算：现货+在途-云仓）`
          : `可售量：${value}（现货+在途-云仓，点击可修改）`
      }
    >
      <span
        className={`whitespace-nowrap select-none underline decoration-dashed decoration-ink-faint/60 underline-offset-2 group-hover/sellable:decoration-action-primary text-[11px] ${
          isOverridden ? 'text-stage-return-fg font-semibold' : 'text-ink-secondary'
        }`}
      >
        可售{value}
      </span>
    </span>
  );
}

// 整行可点的「cost/ratio」编辑器：
// - 成本在前面（左），倍率在后面（右），整体在 cell 内居中
// - 点 row 任意位置（cost 数字 / "/" / ratio）都触发编辑
// - 编辑态：cost 变 input，text-center 对齐
function CostRatioRow({
  text, isOverridden, ratio, ratioClass, placeholder, onSave, onClear, prefix,
}: {
  text: string;
  isOverridden: boolean;
  ratio: string;
  ratioClass: string;
  placeholder: string;
  onSave: (v: string) => void;
  onClear: () => void;
  prefix?: ReactNode;
}) {
  const ref = useRef<{ startEdit: () => void }>(null);
  return (
    <div
      onClick={(e) => {
        // 避免点击 × 按钮或修饰名编辑器时触发整行编辑
        const target = e.target as HTMLElement;
        if (target.closest('button') || target.closest('.short-name-editor') || target.closest('input')) return;
        ref.current?.startEdit();
      }}
      className="group flex cursor-text items-center justify-center gap-1 rounded-sm hover:bg-surface-subtle"
    >
      {prefix && (typeof prefix === 'string' ? <span className="text-[11px] text-ink-secondary whitespace-nowrap select-none">{prefix}</span> : prefix)}
      <CostEditor
        ref={ref}
        value={text}
        isOverridden={isOverridden}
        placeholder={placeholder}
        kind="cost"
        onSave={onSave}
        onClear={onClear}
      />
      <span className="text-ink-faint">/</span>
      <span className={ratioClass}>{ratio}</span>
    </div>
  );
}

// 占单小于这个数视为噪音，库存单元格里不显示（用户口径：占单 1~14 件不用写出来）
const ORDER_BOOK_MIN_DISPLAY = 15;

const TYPE_COLOR: Record<string, string> = {
  // Marius（马总）= 自有品牌主盘，用品牌红突出，区别于其它彩色类型徽标
  马总直播货盘: 'bg-stage-return-fg text-white font-semibold',
  店播直播货盘: 'bg-tray-store text-white',
  IP直播货盘: 'bg-tray-ip text-white',
  达人货盘: 'bg-tray-talent text-white',
  渠道货盘: 'bg-tray-channel text-white',
};



// 倍率：售价 / 成本，显示 1 位小数；任一缺失返回空串
function ratioOf(price: string | number | undefined, cost: string | number | undefined): string {
  const p = Number(price ?? '');
  const c = Number(cost ?? '');
  if (!Number.isFinite(p) || !Number.isFinite(c) || c <= 0) return '';
  return (p / c).toFixed(1);
}

// 成本显示取整数（BI 源数据 159.6 / 142.13 等小数 → 显示 160 / 142）；编辑保存也用整数
function roundCost(raw: string | number | undefined): string {
  if (raw === undefined || raw === null || String(raw).trim() === '') return '';
  const n = Number(raw);
  if (!Number.isFinite(n)) return '';
  return String(Math.round(n));
}

// 把 "1599" / "999/1199" / "1599.5" 解析成首个有效正数；解析不到返回 0
function parsePriceNumber(raw: string | undefined | null): number {
  if (raw == null) return 0;
  const first = String(raw).split(/[\/，]/)[0].trim();
  const n = Number(first);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// 售价：手动 override 优先；否则走 BI priceNum / price 字符串
function effectivePrice(override: string | undefined, p: Product): number {
  if (override !== undefined && override !== '') return parsePriceNumber(override);
  if (p.priceNum && p.priceNum > 0) return p.priceNum;
  return parsePriceNumber(p.price);
}

// 马总价：手动 override 优先；否则走 BI mprice
function effectiveMprice(override: string | undefined, p: Product): number {
  if (override !== undefined && override !== '') return parsePriceNumber(override);
  return parsePriceNumber(p.mprice);
}

// 空字符串 override 一律当作没有 override：
// 以前清空售价输入框会把 "" 写进 priceOverrides，之后核价表补上价格也会被这个 "" 盖住，显示成空白。
function nonEmptyOverride(v: string | undefined): string | undefined {
  return v !== undefined && v.trim() !== '' ? v : undefined;
}

// BI 面料里只写了「羊毛/棉」这类材质词，没有仓库/色卡/米数等实质信息，对排货没帮助
// 这种短串里只渲染属性（material），product.material 已经承担展示，所以直接隐藏
const FABRIC_MATERIAL_NOISE = new Set([
  '羊毛', '棉', '醋酸', '真丝', '亚麻', '涤纶', '锦纶', '粘纤', '小香', '羊绒', '羊驼', '其他', '面料_其他', '辅料_其他',
]);
// BI 的「面料」字段有时直接存的是物料小类（面料_其他 / 辅料_其他 这类），不是面料名称
const FABRIC_CATEGORY_NOISE = /^\S+_其他$/;
function isFabricNoise(text: string | undefined | null): boolean {
  if (!text) return true;
  const trimmed = text.trim();
  if (!trimmed) return true;
  // 只含材质词（可能带「/」拼接）也视为噪音
  const parts = trimmed.split(/[\/,，\s]+/).filter(Boolean);
  if (parts.length > 0 && parts.every((s) => FABRIC_MATERIAL_NOISE.has(s) || FABRIC_CATEGORY_NOISE.test(s))) return true;
  // 长度太短（≤2）也按噪音处理
  if (trimmed.length <= 2) return true;
  return false;
}

// 面料文案清洗：上游仓库名 / 颜色字段偶尔会带进来孤立或成对的括号，
// 直接拼进「颜色N米仓库」文案后，每行末尾都会多个右括号。
function cleanFabricText(text: string): string {
  if (!text) return text;
  return text
    .split('\n')
    .map((line) => {
      let l = line
        // 去掉行尾成对括号（如 "200米（面料仓）"），允许括号后有空白
        .replace(/\s*[（(][^）)]*[）)]\s*$/g, '')
        // 去掉行尾孤立右括号（如 "200米面料仓)" / "无面料不翻单）"），允许括号后有空白
        .replace(/[）)]\s*$/g, '')
        .trim();
      // 将「xx无面料」统一规范为「xx无面料不翻单」
      if (l.includes('无面料') && !l.includes('不翻单')) {
        l = l.replace(/无面料/g, '无面料不翻单');
      }
      return l;
    })
    .filter(Boolean)
    .join('\n');
}

// 面料情况里手动隐藏的行（如「卡其灰0米面料仓」）：按整行文本精确匹配。
// 上游库存变了这一行文字就跟着变（0米 → 50米），隐藏自然失效、该颜色重新出现——
// 这正是想要的：隐藏的是「这一条 0 米的记录」，不是「这个颜色永远不显示」。
function applyHiddenFabricLines(base: string, hidden: string[] | undefined): string {
  if (!base || !hidden || hidden.length === 0) return base;
  const gone = new Set(hidden.map((s) => s.trim()).filter(Boolean));
  if (gone.size === 0) return base;
  return base
    .split('\n')
    .filter((line) => !gone.has(line.trim()))
    .join('\n');
}

// 是不是「0 米」那一行：卡其灰0米面料仓 → true，藏蓝178米面料仓 → false。
// 前面必须不是数字，否则 178米 / 10米 里的 0 会被误判。
function isZeroFabricLine(line: string): boolean {
  return /(?:^|[^0-9])0(?:\.0+)?\s*米/.test(line);
}

const LOOKS_PER_BAND = 8;

// 按鼠标坐标算坑位落点：拖拽期间页面会自动滚动，浏览器不保证给新露出来的元素派发
// dragover/drop，靠它自己的命中测试跨排就会丢事件。表头带 data-look-id / data-look-section，
// 这里直接问「这个坐标下面是谁」，插前/插后按落点在列内左右半边判断。
function lookHitAt(x: number, y: number): { sectionId: string; lookId: string; position: 'before' | 'after' } | null {
  if (x <= 0 || y <= 0 || x >= window.innerWidth || y >= window.innerHeight) return null;
  const th = document.elementFromPoint(x, y)?.closest('[data-look-id]') as HTMLElement | null;
  const lookId = th?.dataset.lookId;
  const sectionId = th?.dataset.lookSection;
  if (!th || !lookId || !sectionId) return null;
  const rect = th.getBoundingClientRect();
  return { sectionId, lookId, position: x < rect.left + rect.width / 2 ? 'before' : 'after' };
}

// ── 导出计划翻单量 + 不可翻单清单 ──
// Sheet 1「计划翻单量」按批次展开一行：与钉钉表 1:1 对齐
// - 只导出 fabric_Q 实际填过的批次（tray.plannedRestockItems + sampleRestockItems）；
//   BI「翻单量」兜底不导出——那是计划池数字、没有周期，混进表会被当成已确认翻单
// - 翻单周期：批次的 days（fabric_Q 填的 N 天之内）
// - 直播日期：Tray.date
// - 登记时间：Tray.updatedAt ?? Tray.createdAt
// CJS 包在不同打包器下 default/esModule 的形状不一样，这里统一兜一层，
// 免得导出按钮在生产环境因为取错导出而静默失败
async function loadXlsx() {
  const mod = await import('xlsx-js-style');
  const m = mod as unknown as { utils?: unknown; default?: { utils?: unknown } };
  return (m.utils ? mod : m.default) as typeof import('xlsx-js-style');
}

async function loadExcelJS() {
  type ExcelJSModule = typeof import('exceljs');
  const mod = await import('exceljs');
  const m = mod as unknown as { Workbook?: unknown; default?: ExcelJSModule };
  return (m.Workbook ? mod : m.default) as unknown as ExcelJSModule;
}

async function exportRestockExcel(
  t: Tray,
  byId: (pid: string) => Product, // Sheet 2 不可翻单的面料判定用
) {
  const XLSX = await loadXlsx();
  console.log('[exportRestockExcel] tray=', t.id, 'plannedRestockItems=', (t.plannedRestockItems || []).length);
  const wb = XLSX.utils.book_new();

  // 同一 pid 出现在多个坑位时只导出一次（避免批次被坑位放大成 N 行）
  // 同时给后端写入数据库（supabase rest_orders_planned / no_restock / sku_details）去重
  const emittedPids = new Set<string>();

  // Sheet 1: 计划翻单量（每批次一行，与钉钉一致）
  const restockRows: (string | number)[][] = [['款号', 'SKC', '计划翻单量', '翻单周期', '直播日期', '颜色', '登记时间']];
  const liveDate = t.date || '';
  const registeredAt = formatTimestamp(t.updatedAt || t.createdAt);

  // 把 tray.plannedRestockItems 按 pid 分组（样衣阶段翻单 sampleRestockItems 一并导出，颜色列会带驼色等）
  const itemsByPid: Record<string, Array<{ pdt: string; skc: string; color?: string; pieces: number; days: number }>> = {};
  for (const it of [...(t.plannedRestockItems || []), ...(t.sampleRestockItems || [])]) {
    if (!itemsByPid[it.pdt]) itemsByPid[it.pdt] = [];
    itemsByPid[it.pdt].push(it);
  }

  t.sections.forEach((s) =>
    s.looks.forEach((l) =>
      l.pids.forEach((pid) => {
        // 只导出货盘格子里（restockOverrides 文案）真实存在的批次：
        // plannedRestockItems 里可能残留历史批次，直接导会多出没填写的翻单行
        const restockOverride = (t.restockOverrides || {})[pid];
        const restockText = restockOverride !== undefined ? restockOverride : (byId(pid).restock ?? '');
        const items = filterRestockItemsByText(itemsByPid[pid] || [], restockText);
        if (items.length > 0) {
          // sales.html 同步过来的每批次 1 行（与钉钉 1:1 对齐）
          // 同一 pid 出现在多个坑位时只输出一次——避免批次被坑位放大重复
          if (emittedPids.has(pid)) return;
          emittedPids.add(pid);
          // 治本：按 (skc, pieces, days) 去重——旧 tray 里多次同步累积的同批次会在这里被丢掉
          const seenBatches = new Set<string>();
          items.forEach((it) => {
            const bk = `${String(it.skc).toLowerCase()}|${Number(it.pieces) || 0}|${Number(it.days) || 0}`;
            if (seenBatches.has(bk)) return;
            seenBatches.add(bk);
            restockRows.push([
              pid.toUpperCase(),
              String(it.skc).toUpperCase(),
              it.pieces,
              it.days > 0 ? `${it.days}天之内` : '',
              liveDate,
              it.color || '',
              registeredAt,
            ]);
          });
          return;
        }
      }),
    ),
  );
  const ws1 = XLSX.utils.aoa_to_sheet(restockRows);
  ws1['!cols'] = [{ wch: 12 }, { wch: 16 }, { wch: 12 }, { wch: 14 }, { wch: 12 }, { wch: 10 }, { wch: 20 }];
  XLSX.utils.book_append_sheet(wb, ws1, '计划翻单量');

  // Sheet 2: 不可翻单（按坑位列出 SKC）—— 同一款号同一 SKC 跨坑位只输一次
  // 用 effectiveNoRestockItems：BOM 补上后残留的「查无此款」占位（skc='-'）不再导出
  const noRestockItems = t.noRestockItems || [];
  const noRestockRows: (string | number)[][] = [['货盘', '版块', '坑位', '款号', 'SKC', '颜色', '面料']];
  const emittedSkus = new Set<string>();
  t.sections.forEach((s) =>
    s.looks.forEach((l, li) =>
      l.pids.forEach((pid) => {
        const p = byId(pid);
        const allItems = noRestockItems.filter((it) => it.pid.toLowerCase() === pid.toLowerCase());
        const ov0 = t.fabricOverrides?.[pid];
        const hasRealFabric = Boolean((ov0 ?? '').trim() || (!isFabricNoise(p.fabric) && (p.fabric ?? '').trim()));
        effectiveNoRestockItems(allItems, hasRealFabric).forEach((it) => {
          const key = `${it.pid.toLowerCase()} ${it.skc.toLowerCase()}`;
          if (emittedSkus.has(key)) return;
          emittedSkus.add(key);
          noRestockRows.push([t.name, s.label, `坑位${li + 1}`, it.pid.toUpperCase(), it.skc.toUpperCase(), it.color || '', it.fabric || '']);
        });
      }),
    ),
  );
  const ws2 = XLSX.utils.aoa_to_sheet(noRestockRows);
  ws2['!cols'] = [{ wch: 16 }, { wch: 8 }, { wch: 7 }, { wch: 8 }, { wch: 12 }, { wch: 8 }, { wch: 14 }];
  XLSX.utils.book_append_sheet(wb, ws2, '不可翻单');

  XLSX.writeFile(wb, `${t.name}-${t.date}-翻单清单.xlsx`);
  toast.success('已导出翻单清单（计划翻单量 + 不可翻单）');
}

// ── 导出款号维度 Excel ──
// 纯函数：接收 tray + 当前组件里的 byId 查表函数，避免模块级 byId 引用未定义
async function exportSkuExcel(
  t: Tray,
  byId: (pid: string) => Product,
  opts: {
    salesByPid?: TraySalesSnap;
    sampleColorsByPid?: Record<string, string[]>;
    skcsByPid?: Record<string, Array<{ code: string; color: string }>>;
  } = {},
) {
  const XLSX = await loadXlsx();
  // 列与货盘界面字段一一对应；所有可手动覆盖的字段（售价/翻单/面料/成本/尺码/颜色）都走与界面同口径的 override
  const header = ['货盘', '版块', '坑位', '款号', '名称', '小名', '颜色', '尺码', '售价', '售价注脚', '马总价', '马总成本', '马总倍率', '现货', '在途', '库存情况（主仓）', '翻单周期', '面料情况', '成本', '倍率', '成本注脚', '计划放量', '已下单放量', '货值', '直播当天销量', '累计销量'];
  const rows: (string | number)[][] = [header];
  const sales = opts.salesByPid || { daily: {}, cumulative: {} };
  const sampleColorsOf = (pid: string, p: Product) => opts.sampleColorsByPid?.[p.id] || opts.sampleColorsByPid?.[pid] || [];
  (t.sections || []).filter((s) => s.visible !== false).forEach((s) =>
    s.looks.forEach((l, li) =>
      l.pids.forEach((pid) => {
        const p = byId(pid);
        if (!p) return;
        const lookVisibleColors = t.colorOverrideByLook?.[l.id] !== undefined ? splitColorText(t.colorOverrideByLook[l.id]) : undefined;
        const sampleExtras = sampleColorsOf(pid, p).filter((c) => !p.colors.includes(c));
        const defaultColors = p.colors.concat(sampleExtras);
        // 单款坑位有颜色文案 override 时直接用覆盖文案；多款坑位各款仍按自己的颜色输出
        const colorText = l.pids.length === 1 && t.colorOverrideByLook?.[l.id] !== undefined
          ? t.colorOverrideByLook[l.id]
          : defaultColors.join(' / ');
        const sizeText = t.sizeRangeOverrides?.[pid] ?? p.sizeRange ?? '';
        const priceNum = effectivePrice(nonEmptyOverride(t.priceOverrides?.[pid]), p);
        const priceOut = priceNum > 0 ? priceNum : (p.price ?? '');
        const mpriceNum = effectiveMprice(nonEmptyOverride(t.mpriceOverrides?.[pid]), p);
        const mpriceOut = mpriceNum > 0 ? mpriceNum : '';
        const mcostRaw = t.mcostOverrides?.[pid] !== undefined ? t.mcostOverrides[pid] : '';
        const mcostText = roundCost(mcostRaw);
        const mcostRatio = Number.isFinite(Number(mcostRaw)) && Number(mcostRaw) > 0 && mpriceNum > 0 ? ratioOf(mpriceNum, mcostRaw) : '';
        const costRaw = t.costOverrides?.[pid] !== undefined ? t.costOverrides[pid] : (p.bomCost ?? '');
        const costText = roundCost(costRaw);
        const ratio = priceNum > 0 ? ratioOf(priceNum, costRaw) : '';
        const restockText = l.pids.length === 1
          ? restockCellText([p], t, l.restockShortNames)
          : (t.restockOverrides?.[pid] !== undefined ? t.restockOverrides[pid] : (p.restock ?? ''));
        const fabricText = fabricCellText(
          pid,
          p,
          t,
          lookVisibleColors,
          [...(p.colors || []), ...sampleColorsOf(pid, p)],
          opts.skcsByPid?.[String(pid).toLowerCase()] || opts.skcsByPid?.[pid] || [],
        );
        const stockText = stockCellText(p, undefined, lookVisibleColors, t.sellableOverrides, t.stockOverrides?.[pid]);
        const unitPrice = priceNum > 0 ? priceNum : p.priceNum;
        rows.push([
          t.name, s.label, `坑位${li + 1}`, pid.toUpperCase(), p.name,
          p.sub && p.sub !== '本' && p.sub.length > 1 ? p.sub : '',
          colorText, sizeText,
          priceOut, t.priceSuffixOverrides?.[pid] ?? '', mpriceOut, mcostText, mcostRatio,
          p.stockMain, p.inTransit, stockText,
          restockText, fabricText,
          costText, ratio, t.costSuffixOverrides?.[pid] ?? '',
          p.plannedQty, p.orderedQty, unitPrice * totalQty(p),
          (sales.daily || {})[p.id] ?? (sales.daily || {})[pid] ?? 0,
          (sales.cumulative || {})[p.id] ?? (sales.cumulative || {})[pid] ?? 0,
        ]);
      }),
    ),
  );
  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws['!cols'] = [{ wch: 16 }, { wch: 8 }, { wch: 7 }, { wch: 8 }, { wch: 26 }, { wch: 16 }, { wch: 14 }, { wch: 10 }, { wch: 8 }, { wch: 10 }, { wch: 8 }, { wch: 10 }, { wch: 9 }, { wch: 7 }, { wch: 7 }, { wch: 22 }, { wch: 22 }, { wch: 28 }, { wch: 8 }, { wch: 7 }, { wch: 10 }, { wch: 9 }, { wch: 11 }, { wch: 11 }, { wch: 11 }, { wch: 11 }];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '款号明细');
  XLSX.writeFile(wb, `${t.name}-${t.date}-款号明细.xlsx`);
  toast.success('已导出 Excel（款号维度，一行一款）');
}

// ── 导出和货盘布局一模一样的 Excel（行=版块+字段，列=坑位，横排，含图片）──
// 参考钉钉表格 10.7 周三 的版式：
//   版块行：黑底白字 30 号加粗，跨 9 列合并（A:I）
//   字段标签列：A 列，微软雅黑 20 号加粗；主推=黑字，搭配=红字；库存/翻单/面料 标签蓝底 #00B0F0
//   售价行数据：绿底 #92D04F 红字加粗；款号行数据：蓝底 #04B0F1 加粗
//   全部单元格细边框
//   主图行高 230 / 图片 180x224（对齐 HTML 货盘 h-56 w-[180px]）
//   主推版块字段：主图 / 商品名称 / 款号 / 尺码 / 售价 / 成本倍率 / 库存 / 翻单周期 / 面料 / 单耗 / 货值 / [已播完+ 当天销量 / 累计销量]
//   搭配版块字段：主图 / 商品名称 / 款号 / 尺码 / 售价 / 库存 / 货值
//   坑位超过 8 个：跟页面一样按 8 个一块（band）继续往下排，续块标题写「版块名（续）」，不能只导第一块
import type ExcelJS from 'exceljs';

interface TrayById { (pid: string): Product }
interface TraySalesSnap { daily: Record<string, number>; cumulative: Record<string, number> }

const SLOT_DATA_COLS = 8; // 每版块 8 个坑位；总列数 = 1 (标签) + 8 = 9 列 A..I
const IMG_BASE = API_ORIGIN; // 后端 /uploads 静态服务（主机名跟随页面来源，局域网可访问）
const FABRIC_BASE = '/fabric'; // 内置面料与翻单服务（同源免端口）
const THIN_BORDER: Partial<ExcelJS.Borders> = {
  top: { style: 'thin', color: { argb: 'FF000000' } },
  left: { style: 'thin', color: { argb: 'FF000000' } },
  bottom: { style: 'thin', color: { argb: 'FF000000' } },
  right: { style: 'thin', color: { argb: 'FF000000' } },
};

// ── Excel 行高自适应 ──
// 之前每行都是固定高度（款号 40 / 尺码 32 / 库存 70…），一坑多款时单元格里的多行文本
// （短名前缀 + 款号、多色库存）会被行高裁掉，最直观的就是「款号最后一行不见了」。
// 按单元格内容估算：显式换行拆段，再按列宽估算每段折成几行，取本行最高的那一格。
const EXCEL_COL_WIDTH = 26; // 与 ws.columns 的列宽一致
function cellPlainText(value: ExcelJS.CellValue): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'object' && 'richText' in value) {
    return ((value as ExcelJS.CellRichTextValue).richText || []).map((r) => r.text || '').join('');
  }
  return '';
}
// 半角宽度：中文/全角算 2，其余算 1（Excel 列宽按默认字体的字符数计）
function excelTextWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += (ch.codePointAt(0) ?? 0) > 0x2e7f ? 2 : 1;
  return width;
}
function fitExcelRowHeight(row: ExcelJS.Row, minHeight: number): void {
  let height = minHeight;
  for (let c = 1; c <= 1 + SLOT_DATA_COLS; c++) {
    const cell = row.getCell(c);
    const text = cellPlainText(cell.value);
    if (!text) continue;
    let size = typeof cell.font?.size === 'number' ? cell.font.size : 11;
    const v = cell.value as any;
    if (v && typeof v === 'object' && Array.isArray(v.richText)) {
      for (const run of v.richText) {
        if (typeof run?.font?.size === 'number') size = Math.max(size, run.font.size);
      }
    }
    // 列宽 26 ≈ 182px；12 号微软雅黑一行约 27 个半角字符，按字号等比缩放
    const perLine = Math.max(6, Math.floor((EXCEL_COL_WIDTH * 12.7) / size));
    const lines = text.split('\n').reduce((n, seg) => n + Math.max(1, Math.ceil(excelTextWidth(seg) / perLine)), 0);
    height = Math.max(height, Math.ceil(lines * size * 1.42 + 6));
  }
  // Excel 单行最大 409 磅
  row.height = Math.min(409, height);
}

// 把图片地址变成「导出时真的拉得到」的 URL。
// 关键：导出用 authenticatedFetch（credentials: 'include'），而 OSS / CDN 的 CORS 是
// Access-Control-Allow-Origin: *，带 credentials 的跨域请求会被浏览器直接判为 CORS 失败——
// 自传主图（marius.oss-cn-shanghai.aliyuncs.com）就这样成批空白，重试也没用。
// 所以远程图一律走同源 /api/image-proxy，跨域问题从根上消失。
function proxiedImageUrl(raw: string | null | undefined): string | null {
  const norm = normalizeImageUrl(raw);
  if (!norm) return null;
  if (/^https?:\/\//i.test(norm)) {
    return `${IMG_BASE}/api/image-proxy?url=${encodeURIComponent(norm)}`;
  }
  // 兜底：相对路径（合成款 / 旧数据）
  return IMG_BASE + (norm.startsWith('/') ? norm : '/uploads/' + norm);
}

// 款号 → 主图 URL：优先 look.userImgs?.[coverPid] / look.userImg（自传覆盖），再同坑位任意有图的款号
function pidImgUrl(look: { pids: string[]; cover?: string | null; userImg?: string | null; userImgs?: Record<string, string> }, byId: TrayById): string | null {
  const coverPid = getCoverPid(look);
  const uImg = (coverPid ? look.userImgs?.[coverPid] : null) ?? look.userImg;
  const userUrl = proxiedImageUrl(uImg);
  if (userUrl) return userUrl;
  // 主款没图时退到同坑位其它款号的图（多款套装里主款常是裤子/配件，缺图很常见）。
  // 以前只认 cover，主款没图整格就是空的，导出后一片空白。
  const candidates = [coverPid, ...look.pids.filter((pid) => pid !== coverPid)];
  const p = candidates.map((pid) => byId(pid)).find((x) => x?.img);
  if (!p?.img) return null;
  return proxiedImageUrl(String(p.img));
}

// 把远程图拉回来 → 缩到 200px 宽（保持比例）→ 返回 { buffer, ext, w, h }
// 用 wb.addImage 把图作为 floating drawing 写入 xlsx 的 xl/media/ 目录（独立 part，跟 cell 一起打包）
// editAs: 'oneCell'：图锚定到单元格、随单元格移动/复制/筛选
// 为什么不用 =IMAGE() 公式：WPS 的 IMAGE 函数只支持 http/https URL，不支持 data: URL（直接返回 #VALUE! / 空 cell）
const IMG_MAX_WIDTH = 200;
// 图片拉取：单次 12s 超时、失败再试一次。
// 以前是 8s 一次、失败静默丢弃——导出时 54 张图有十几张超时，文件里就剩一片空白主图。
const IMG_FETCH_TIMEOUT_MS = 12_000;
const IMG_FETCH_ATTEMPTS = 2;
async function fetchImg(url: string): Promise<{ buffer: ArrayBuffer; ext: 'jpeg' | 'png' | 'gif'; w: number; h: number } | null> {
  for (let attempt = 1; attempt <= IMG_FETCH_ATTEMPTS; attempt++) {
    const got = await fetchImgOnce(url);
    if (got) return got;
    if (attempt < IMG_FETCH_ATTEMPTS) await new Promise((r) => setTimeout(r, 500));
  }
  console.warn('[导出] 图片下载失败（已重试）:', url);
  return null;
}
async function fetchImgOnce(url: string): Promise<{ buffer: ArrayBuffer; ext: 'jpeg' | 'png' | 'gif'; w: number; h: number } | null> {
  try {
    const res = await authenticatedFetch(url, { signal: AbortSignal.timeout(IMG_FETCH_TIMEOUT_MS) });
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    let ext: 'jpeg' | 'png' | 'gif' = 'jpeg';
    if (ct.includes('png')) ext = 'png';
    else if (ct.includes('gif')) ext = 'gif';
    else {
      const b = new Uint8Array(buf);
      if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) ext = 'png';
      else if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) ext = 'gif';
    }
    const blob = new Blob([buf], { type: `image/${ext}` });
    const blobUrl = URL.createObjectURL(blob);
    try {
      const { naturalWidth: w, naturalHeight: h, outBuffer, outExt } = await new Promise<{ naturalWidth: number; naturalHeight: number; outBuffer: ArrayBuffer; outExt: 'jpeg' | 'png' | 'gif' }>((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
          const scale = img.naturalWidth > IMG_MAX_WIDTH ? IMG_MAX_WIDTH / img.naturalWidth : 1;
          const tw = Math.max(1, Math.round(img.naturalWidth * scale));
          const th = Math.max(1, Math.round(img.naturalHeight * scale));
          const canvas = document.createElement('canvas');
          canvas.width = tw; canvas.height = th;
          const ctx = canvas.getContext('2d');
          if (!ctx) return reject(new Error('canvas ctx null'));
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, tw, th);
          ctx.drawImage(img, 0, 0, tw, th);
          // GIF 保留原格式（保留动画），其它统一转 jpeg q=0.82 保留清晰度（addImage 不受 32K 字符限制）
          if (ext === 'gif') {
            canvas.toBlob((b) => {
              if (!b) return reject(new Error('toBlob null'));
              b.arrayBuffer().then((ab) => resolve({ naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight, outBuffer: ab, outExt: 'gif' }));
            }, 'image/gif');
          } else {
            canvas.toBlob((b) => {
              if (!b) return reject(new Error('toBlob null'));
              b.arrayBuffer().then((ab) => resolve({ naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight, outBuffer: ab, outExt: 'jpeg' }));
            }, 'image/jpeg', 0.82);
          }
        };
        img.onerror = () => reject(new Error('img decode failed'));
        img.src = blobUrl;
      });
      return { buffer: outBuffer, ext: outExt, w, h };
    } finally { URL.revokeObjectURL(blobUrl); }
  } catch { return null; }
}

// 成本/倍率 文本：手动 override > BI bomCost；倍率 = 售价 / 成本，跟 UI 显示口径一致
function costRatioText(pid: string, t: Tray, byId: TrayById, short?: string): string {
  const prefix = short ? `${short} ` : '';
  const p = byId(pid);
  const raw = t.costOverrides?.[pid] !== undefined ? t.costOverrides![pid] : (p.bomCost ?? '');
  const cost = roundCost(raw);
  const price = effectivePrice(t.priceOverrides?.[pid], p);
  const ratio = ratioOf(price, raw);
  if (!cost && !ratio) return '';
  // 注脚跟着成本/倍率一起导出（和售价注脚同口径）
  const suffix = t.costSuffixOverrides?.[pid];
  const body = `${cost || '—'}/${ratio || '—'}`;
  return `${prefix}${suffix ? `${body} ${suffix}` : body}`;
}

// 可售量 override 的存储键：款号（小写）+ 颜色
const sellableKey = (pid: string, color: string) => `${pid.toLowerCase().trim()}|${color.trim()}`;

// 库存情况（主仓）文本：跟 FIELDS.库存情况（主仓）.render 同款
// 领猫款用 p.stock 颜色聚合；BI 独有用 stockMain + inTransit；都没有则 '—'
function stockCellText(p: Product, short?: string, visibleColors?: string[], sellableOverrides?: Record<string, string>, stockOverride?: string): string {
  if (stockOverride !== undefined) return stockOverride;
  const prefix = short ? `${short} ` : '';
  const lines = p.stock ?? [];
  if (lines.length === 0) {
    if (!p.biOnly) return short ? `${short}：—` : '—';
    // 现货 0 不写「现货0」；只有现货时也不写「现货」两字
    const parts = stockFallbackParts(p.stockMain ?? 0, p.inTransit ?? 0);
    const body = parts.join(' · ') || '—';
    return short ? `${short}：${body}` : body;
  }
  // 颜色行里勾掉的颜色，库存里也不显示（与 renderStockForProduct 同口径）
  const parsed = pickEntriesByColors(lines.map((s) => parseStockLine(s, p.colors ?? [])), visibleColors);
  const byColor = new Map<string, { stock: number; inTransit: number; eta: string | null; cloud: number; orderBook: number }>();
  for (const e of parsed) {
    const k = e.color || '其他';
    const cur = byColor.get(k) || { stock: 0, inTransit: 0, eta: null, cloud: 0, orderBook: 0 };
    cur.stock = Math.max(cur.stock, e.stock);
    cur.inTransit = Math.max(cur.inTransit, e.inTransit);
    cur.cloud = Math.max(cur.cloud, e.cloud);
    cur.orderBook = Math.max(cur.orderBook, e.orderBook);
    if (e.eta && !cur.eta) cur.eta = e.eta;
    byColor.set(k, cur);
  }
  const entries = [...byColor.entries()];
  const partsList = stockCellPartsList(
    entries.map(([color, v]) => ({ ...v, sellable: sellableOverrides?.[sellableKey(p.id, color)] })),
    { orderBookMinDisplay: ORDER_BOOK_MIN_DISPLAY },
  );
  return entries.map(([color], i) => `${prefix}${color}：${partsList[i].join(' ') || '—'}`)
    .join('\n') || (short ? `${short}：—` : '—');
}

// 商品名称 单元格：复刻 FIELDS.商品名称.aggregateRender 的 3 行结构
// 行 1 小名(sub) + 行 2 主名(name) + 行 3 颜色(colors) 浅色字
// 用 exceljs richText 支持一格内多段不同样式
function nameCellRichText(ps: Product[], colorOverride?: string, sampleColorsByPid?: Record<string, string[]>, fgByColor?: Record<string, string>): ExcelJS.CellRichTextValue | string {
  if (ps.length === 0) return '';
  const uniqueNames = [...new Set(ps.map((p) => p.name).filter(Boolean))];
  const suitName = uniqueNames.find((n) => n.includes('/'));
  const nameLine = suitName ?? (uniqueNames.length > 1 ? uniqueNames.join(' / ') : uniqueNames[0] ?? '');
  const nameSet = new Set(uniqueNames);
  const subs = [
    ...new Set(
      ps
        .map((p) => p.sub)
        .filter((s) => s && s !== '本' && s.length > 1 && !nameSet.has(s)),
    ),
  ];
  // 颜色与卡片一致：大货颜色 + 样衣阶段颜色（黑巧/驼色等）
  const colorSet = new Set<string>();
  for (const p of ps) for (const c of (p.colors ?? [])) colorSet.add(c);
  for (const p of ps) for (const c of (sampleColorsByPid?.[p.id] ?? [])) colorSet.add(c);
  const defaultColors = [...colorSet].join(' / ');
  const colorText = colorOverride ?? defaultColors;
  const lines: ExcelJS.RichText[] = [];
  if (subs.length > 0) {
    lines.push({ text: subs.join(' / '), font: { name: '微软雅黑', size: 12, bold: true, color: { argb: 'FF1F2937' } } });
  }
  if (nameLine) {
    if (lines.length > 0) lines.push({ text: '\n', font: { name: '微软雅黑', size: 12, bold: true } });
    lines.push({ text: nameLine, font: { name: '微软雅黑', size: 12, bold: true, color: { argb: 'FF1F2937' } } });
  }
  if (colorText) {
    if (lines.length > 0) lines.push({ text: '\n', font: { name: '微软雅黑', size: 12, bold: true } });
    // 覆盖态用橙红字标记，提示这是手工改的；逐条设了字色的颜色再按自己的色值上色
    const isOverridden = colorOverride !== undefined && colorOverride !== defaultColors;
    const baseArgb = isOverridden ? 'FFDC2626' : 'FF6B7280';
    const segments = colorSegments(colorText, fgByColor);
    if (segments.length === 0) {
      lines.push({ text: colorText, font: { name: '微软雅黑', size: 11, color: { argb: baseArgb } } });
    } else {
      segments.forEach((seg, i) => {
        if (i > 0) lines.push({ text: ' / ', font: { name: '微软雅黑', size: 11, color: { argb: baseArgb } } });
        lines.push({ text: seg.text, font: { name: '微软雅黑', size: 11, color: { argb: hexToArgb(seg.color) || baseArgb } } });
      });
    }
  }
  if (lines.length === 0) return '';
  return { richText: lines };
}

// 无面料不翻单标记的有效集：优先具体 SKC 标记；
// 只剩「查无此款」占位（skc='-'）且该款已有真实面料文本时，占位作废（BOM 补上后旧占位会残留）。
function effectiveNoRestockItems(allItems: NoRestockItem[], hasRealFabric: boolean): NoRestockItem[] {
  const realItems = allItems.filter((it) => it.skc && it.skc !== '-');
  if (realItems.length > 0) return realItems;
  if (hasRealFabric) return [];
  return allItems;
}

// 面料情况文本：跟 FIELDS.面料情况.aggregateRender 同款
function fabricCellText(
  pid: string,
  p: Product,
  t: Tray,
  visibleColors?: string[],
  knownColors: string[] = [],
  skus: Array<{ code?: string; color?: string }> = [],
): string {
  const allItems = (t.noRestockItems || []).filter((it) => it.pid.toLowerCase() === pid.toLowerCase());
  const ov0 = t.fabricOverrides?.[pid];
  const hasRealFabric = Boolean((ov0 ?? '').trim() || (!isFabricNoise(p.fabric) && (p.fabric ?? '').trim()));
  const items = effectiveNoRestockItems(allItems, hasRealFabric);
  const noRestockLines = items.map((it) => {
    const c = (it.color || '').trim();
    if (!c || c === '-') return '无面料不翻单';
    return `${c}无面料不翻单`;
  });
  let base = '';
  if (t.fabricOverrides?.[pid] !== undefined) {
    base = t.fabricOverrides[pid];
  } else {
    base = isFabricNoise(p.fabric) ? '' : (p.fabric ?? '');
  }
  base = cleanFabricText(base);
  if (noRestockLines.length > 0) {
    const currentLines = base ? base.split('\n') : [];
    for (const nr of noRestockLines) {
      const nrColor = nr.replace(/无面料.*$/, '');
      const alreadyHas = currentLines.some((l) => {
        const trimmed = l.trim();
        if (trimmed === nr || trimmed.includes(nr) || nr.includes(trimmed)) return true;
        if (nrColor && trimmed.includes(nrColor) && trimmed.includes('无面料')) return true;
        if (!nrColor && trimmed.includes('无面料')) return true;
        return false;
      });
      if (!alreadyHas) {
        currentLines.push(nr);
      }
    }
    base = currentLines.join('\n');
  }
  // 界面上手动隐藏的行，导出时同样不出现（否则「界面干净、Excel 里又冒出来」）
  base = applyHiddenFabricLines(base, t.fabricHiddenLines?.[pid]);
  // 商品名称里只勾了部分色号时，面料行也只导出这些颜色（与界面同一口径）
  base = filterFabricTextByColors(base, visibleColors, knownColors, skus);
  const note = t.fabricNotes?.[pid] || '';
  let text = note ? `${base}\n※ ${note}` : base;
  text = cleanFabricText(text);
  return text;
}

// 翻单周期文本：跟 FIELDS.翻单周期.aggregateRender 同款
// 套装坑位（多款号）按整行去重、不带商品前缀；单款坑位保留短名前缀
function restockCellText(ps: Product[], t: Tray, lookShorts?: Record<string, string>): string {
  if (ps.length === 0) return '';
  const restockOverrides = t.restockOverrides || {};
  if (ps.length > 1) return suitRestockLines(ps, restockOverrides).join('\n');
  const shortNames = computeRestockShortNames(ps, lookShorts || t.restockShortNames);
  const p = ps[0];
  const raw = restockOverrides[p.id] ?? p.restock ?? '';
  const short = shortNames.get(p.id);
  const text = raw && short
    ? raw.split('\n').map((line) => (line.trim() ? `${short} ${line}` : line)).join('\n')
    : raw;
  if (!text) return '';
  const seen = new Set<string>();
  return text.split('\n').filter((line) => {
    if (!line.trim()) return true;
    if (seen.has(line)) return false;
    seen.add(line);
    return true;
  }).join('\n');
}

async function exportTrayLayoutExcel(
  t: Tray,
  byId: TrayById,
  salesByPid: TraySalesSnap,
  todayStr: string,
  sampleColorsByPid?: Record<string, string[]>,
  skcsByPid?: Record<string, Array<{ code: string; color: string }>>,
) {
  // 只有真正导出时才加载 exceljs（约 1MB），首屏不为它买单
  const ExcelJSWorkbook = await loadExcelJS();
  const visible = t.sections.filter((s) => s.visible);
  const isMazong = t.template === 'mazong';
  const hasSales = Object.values(salesByPid?.daily || {}).some((v) => v > 0) || Object.values(salesByPid?.cumulative || {}).some((v) => v > 0);
  const isAired = Boolean(t.date && t.date < todayStr && hasSales);

  type Look = typeof visible[0]['looks'][0];
  // 售价：多款号坑位带有短名前缀修饰
  const priceCellText = (l: Look): string => {
    const ps = l.pids.map(byId);
    const shortNames = ps.length > 1 ? computeRestockShortNames(ps, l.restockShortNames || t.restockShortNames) : new Map<string, string>();
    const vals = l.pids.map((p) => {
      const short = shortNames.get(p);
      const prefix = short ? `${short} ` : '';
      const v = effectivePrice(t.priceOverrides?.[p], byId(p));
      const base = v > 0 ? String(v) : (byId(p).price ?? '');
      const suffix = t.priceSuffixOverrides?.[p];
      const priceStr = suffix ? `${base} ${suffix}` : base;
      return `${prefix}${priceStr}`.trim();
    });
    if (ps.length > 1) {
      return vals.join('\n');
    }
    return vals[0] || '';
  };
  // 款号：多款号坑位带有短名前缀修饰（跟尺码 / 售价 口径一致）
  const codeCellText = (l: Look): string => {
    const ps = l.pids.map(byId);
    const shortNames = ps.length > 1 ? computeRestockShortNames(ps, l.restockShortNames || t.restockShortNames) : new Map<string, string>();
    return l.pids
      .map((p) => {
        const short = shortNames.get(p);
        return short ? `${short} ${p.toUpperCase()}` : p.toUpperCase();
      })
      .join('\n');
  };
  // labelRed=标签红字（搭配版块）；labelBlue=标签蓝底（库存/翻单/面料）；dataStyle=数据区整行样式
  type FieldRow = {
    label: string; height?: number;
    labelRed?: boolean; labelBlue?: boolean; img?: boolean;
    dataStyle?: 'priceGreen' | 'codeBlue';
    get: (look: Look) => ExcelJS.CellValue;
  };

  const mainRows: FieldRow[] = [
    { label: '主图', img: true, height: 224, get: () => '' },
    { label: '商品名称', height: 70, get: (l) => nameCellRichText(l.pids.map(byId), t.colorOverrideByLook?.[l.id], sampleColorsByPid, t.colorFgByLook?.[l.id]) },
    { label: '款号', height: 40, dataStyle: 'codeBlue', get: (l) => codeCellText(l) },
    { label: '尺码', height: 32, get: (l) => {
      const ps = l.pids.map(byId);
      const shortNames = ps.length > 1 ? computeRestockShortNames(ps, l.restockShortNames || t.restockShortNames) : new Map<string, string>();
      return l.pids.map((p) => {
        const val = t.sizeRangeOverrides?.[p] ?? byId(p)?.sizeRange ?? '';
        if (!val) return '';
        const short = shortNames.get(p);
        return short ? `${short}：${val}` : val;
      }).filter(Boolean).join('\n');
    } },
    { label: '售价', height: 45, dataStyle: 'priceGreen', get: (l) => priceCellText(l) },
    { label: '成本/倍率', height: 40, get: (l) => {
      const ps = l.pids.map(byId);
      const shortNames = ps.length > 1 ? computeRestockShortNames(ps, l.restockShortNames || t.restockShortNames) : new Map<string, string>();
      return l.pids.map((p) => costRatioText(p, t, byId, shortNames.get(p))).filter(Boolean).join('\n');
    } },
    { label: '库存情况(主仓)', labelBlue: true, height: 70, get: (l) => {
      const ps = l.pids.map(byId);
      const shortNames = ps.length > 1 ? computeRestockShortNames(ps, l.restockShortNames || t.restockShortNames) : new Map<string, string>();
      // 导出的库存表和颜色行走同一口径：勾掉的颜色不导出它的库存
      const visibleColors = t.colorOverrideByLook?.[l.id] ? splitColorText(t.colorOverrideByLook[l.id]) : undefined;
      return ps.map((p) => stockCellText(p, shortNames.get(p.id), visibleColors, t.sellableOverrides, t.stockOverrides?.[p.id])).join('\n');
    } },
    { label: '翻单周期\n（下单日开始计算）', labelBlue: true, height: 60, get: (l) => restockCellText(l.pids.map(byId), t, l.restockShortNames) },
    {
      label: '面料情况',
      labelBlue: true,
      height: 80,
      get: (l) => {
        // 商品名称里勾选的颜色同样约束导出：只导出勾上的颜色
        const visibleColors = t.colorOverrideByLook?.[l.id] ? splitColorText(t.colorOverrideByLook[l.id]) : undefined;
        const rawBlocks = l.pids.map((p) => {
          const prod = byId(p);
          return fabricCellText(p, prod, t, visibleColors, [...(prod?.colors || []), ...(sampleColorsByPid?.[p] || [])], skcsByPid?.[p.toLowerCase()] || skcsByPid?.[p] || []);
        }).filter(Boolean);
        const seen = new Set<string>();
        const seenNoRestockColors = new Set<string>();
        const out: string[] = [];
        for (const block of rawBlocks) {
          for (const line of block.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed || seen.has(trimmed)) continue;
            if (trimmed.includes('无面料')) {
              const colorPrefix = trimmed.replace(/无面料.*$/, '');
              if (colorPrefix && seenNoRestockColors.has(colorPrefix)) continue;
              if (colorPrefix) seenNoRestockColors.add(colorPrefix);
              else if (seenNoRestockColors.has('__ALL__')) continue;
              else seenNoRestockColors.add('__ALL__');
            }
            seen.add(trimmed);
            out.push(trimmed);
          }
        }
        return out.join('\n');
      },
    },
  ];
  if (isAired) {
    // 跟 UI 顺序一致：面料情况 → 直播当天销量 → 累计销量
    mainRows.splice(9, 0,
      { label: '直播当天销量', height: 35, get: (l) => { const total = l.pids.reduce((s, p) => s + ((salesByPid.daily || {})[p] || 0), 0); return total > 0 ? `${total} 件` : ''; } },
      { label: '累计销量', height: 35, get: (l) => { const total = l.pids.reduce((s, p) => s + ((salesByPid.cumulative || {})[p] || 0), 0); return total > 0 ? `${total} 件` : ''; } },
    );
  }
  // 搭配版块跟主推一样导出全部字段：界面上搭配版块同样显示 成本/倍率、翻单周期、面料情况，
  // 之前只导 6 行（主图/商品名称/款号/尺码/售价/库存），导出文件比界面少三行数据。
  // 标签统一改成红字（搭配款在界面里就是红标签）。
  const subRows: FieldRow[] = mainRows.map((f) => ({ ...f, labelRed: true }));

  const isMainSection = (label: string) => {
    if (!isMazong) return true;
    return !/搭配/.test(label);
  };

  // 用 exceljs 构建
  const wb = new ExcelJSWorkbook.Workbook();
  const ws = wb.addWorksheet('货盘');
  // 列宽：标签 26，坑位 26（Excel 列宽单位 ≈ 7px/单位 → 26 ≈ 182px，刚好容纳 180px 图）
  ws.columns = [{ width: 26 }, ...Array(SLOT_DATA_COLS).fill({ width: 26 })];

  let curRow = 1;
  const imgCellsToFetch: { row: number; col: number; url: string }[] = [];

  for (const s of visible) {
    // 界面里一个版块超过 8 个坑位会换到下一块（band）；导出必须同样分块，
    // 否则第 9 个坑位往后的款号 / 售价 / 库存等信息会整块丢失。
    const lookBands: (typeof s.looks)[] = [];
    for (let i = 0; i < s.looks.length; i += SLOT_DATA_COLS) {
      lookBands.push(s.looks.slice(i, i + SLOT_DATA_COLS));
    }
    // 没有坑位的版块也保留表头 + 空行（与原来一致）
    if (lookBands.length === 0) lookBands.push([]);

    for (let bi = 0; bi < lookBands.length; bi++) {
      const band = lookBands[bi];
      // ── 版块行：黑底白字 30 号加粗，跨 9 列合并，整行黑底 + 边框 ──
      const sectionRow = ws.getRow(curRow);
      sectionRow.height = 55;
      for (let c = 1; c <= 1 + SLOT_DATA_COLS; c++) {
        const cell = sectionRow.getCell(c);
        cell.border = THIN_BORDER;
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF000000' } };
        if (c === 1) {
          cell.value = bi === 0 ? s.label : `${s.label}（续）`;
          cell.font = { name: '微软雅黑', size: 30, bold: true, color: { argb: 'FFFFFFFF' } };
          cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
        }
      }
      ws.mergeCells(curRow, 1, curRow, 1 + SLOT_DATA_COLS);
      curRow++;

      const rows = isMainSection(s.label) ? mainRows : subRows;
      for (const f of rows) {
        const r = ws.getRow(curRow);

        // 标签列
        const labelCell = r.getCell(1);
        labelCell.value = f.label;
        labelCell.font = {
          name: '微软雅黑', size: 20, bold: true,
          color: { argb: f.labelRed ? 'FFFF0000' : 'FF000000' },
        };
        if (f.labelBlue) {
          labelCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF00B0F0' } };
        }
        labelCell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
        labelCell.border = THIN_BORDER;

        // 数据列
        for (let i = 0; i < SLOT_DATA_COLS; i++) {
          const look = band[i];
          const cell = r.getCell(i + 2);
          cell.border = THIN_BORDER;
          cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
          if (!look) continue;
          const v = f.get(look);
          if (v !== '' && v !== null && v !== undefined) cell.value = v as ExcelJS.CellValue;
          if (f.dataStyle === 'priceGreen') {
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF92D04F' } };
            cell.font = { name: '微软雅黑', size: 14, bold: true, color: { argb: 'FFFF0000' } };
          } else if (f.dataStyle === 'codeBlue' || f.label === '款号') {
            const bg = t.codeBgColorByLook?.[look.id] || look.codeBgColor;
            const fg = t.codeFgColorByLook?.[look.id] || look.codeFgColor;
            if (bg === 'yellow') {
              cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFF00' } };
            } else if (bg === 'blue') {
              cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF04B0F1' } };
            } else {
              delete (cell as any).fill;
            }
            const fontColor = fg === 'red' ? 'FFFF0000' : 'FF000000';
            cell.font = { name: '微软雅黑', size: 14, bold: true, color: { argb: fontColor } };
          } else if (!f.img) {
            cell.font = { name: '微软雅黑', size: 12 };
          }
          if (f.img) {
            const url = pidImgUrl(look, byId);
            if (url) imgCellsToFetch.push({ row: curRow, col: i + 2, url });
          }
        }
        // 写完全行单元格后再按内容撑高，避免多行文本（款号/售价/库存…）被固定行高裁掉
        fitExcelRowHeight(r, f.height ?? 35);
        curRow++;
      }
    }
  }

  // 并发拉图片（限制并发 4，避免浏览器卡住）
  toast.info('正在嵌入图片…');
  const CONC = 4;
  type Fetched = { row: number; col: number; buffer: ArrayBuffer; ext: 'jpeg' | 'png' | 'gif'; w: number; h: number };
  const fetched: Fetched[] = [];
  for (let i = 0; i < imgCellsToFetch.length; i += CONC) {
    const batch = imgCellsToFetch.slice(i, i + CONC);
    const r = await Promise.all(batch.map(async (ic) => ({ ...ic, data: await fetchImg(ic.url) })));
    for (const x of r) {
      if (x.data) fetched.push({ row: x.row, col: x.col, buffer: x.data.buffer, ext: x.data.ext, w: x.data.w, h: x.data.h });
    }
  }

  // 拉失败的图要让人看见：以前静默跳过，导出后只能发现「主图一片空白」，不知道是没图还是没拉到
  const failedImgCount = imgCellsToFetch.length - fetched.length;
  if (failedImgCount > 0) {
    toast.warning(`${failedImgCount} 张主图下载失败已跳过（其余内容不受影响，可稍后重新导出）`);
  }

  // 1) 主图行：固定行高 168pt（约 224px），与 HTML 货盘 h-32 w-24（128×96 比例）一致
  //    所有主图格同一高度，cover 拉伸铺满（与 HTML object-cover 同效果）
  const MAIN_IMG_ROW_HEIGHT_PT = 168;
  for (const { row } of fetched) {
    ws.getRow(row).height = MAIN_IMG_ROW_HEIGHT_PT;
  }

  // 2) 用 wb.addImage 把图作为 floating drawing 铺满整个单元格（editAs: 'oneCell'）
  //    - 图作为 xlsx 内部 part（xl/media/）随 xlsx 一起打包，WPS/Excel 都直接显示
  //    - tl/br 对角 = 单元格对角：图被 cover 拉伸到格子大小，填满不留白
  //    - editAs: 'oneCell'：图跟着单元格走（移动/复制/筛选时整图一起走）
  for (const { row, col, buffer, ext } of fetched) {
    const imgId = wb.addImage({ buffer, extension: ext });
    ws.addImage(imgId, {
      tl: { col: col - 1, row: row - 1 } as any,
      br: { col, row } as any,
      editAs: 'oneCell',
    } as any);
  }

  // 生成并下载
  const buf = await wb.xlsx.writeBuffer();
  const blob = new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${t.name}-${t.date}-货盘.xlsx`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(a.href);
  toast.success('已导出 Excel（货盘布局，含图片）');
}

// AI 指令解析：把自然语言转成结构化过滤条件
// 支持：品类 / 温度带 / 角色(引流/利润/库存) / 现货/在途/大库存 / 清仓 / 拉新 / 转化 / 退货 / 价格带 / AI top
interface AiFilter { type: string; label: string; value: string }

// 品类别名映射：前端关键词 → BI「产品分类(到款式)」实际值
// 多个 BI 值用 || 分隔，applyAiFilters 里 split 处理
// 注意：风衣 / 卫衣 / 棉衣 / 羽绒 / 鞋靴 / 套装 等 BI 里没有对应值，不做映射
const CATEGORY_ALIASES: Record<string, string[]> = {
  '大衣': ['大衣'],
  '针织': ['针织衫'],
  'T恤': ['T恤'],
  '裤装': ['休闲裤', '牛仔裤'],
  '外套': ['短外套'],
  '夹克': ['短外套'],
  '半裙': ['半身裙'],
  '背心': ['背心/吊带'],
  '马甲': ['马夹/马夹裙'],
  '小香': ['小香风'],
  '西装': ['西装'],
  '衬衫': ['衬衫'],
  '连衣裙': ['连衣裙'],
  '皮草': ['皮草'],
  '配饰': ['配饰'],
  '帽子': ['配饰'],
  '围巾': ['配饰'],
};

// 打标 / 分类字段关键词映射：用户说的词 → Product 字段名（不是 BI 列名）→ 期望值
interface TagKeyword { pattern: RegExp; field: string; expect: string | string[]; label: string; value: string }
const TAG_KEYWORDS: TagKeyword[] = [
  { pattern: /有效款|有效/, field: 'tagValid', expect: '有效', label: '有效款', value: '有效' },
  { pattern: /无效款|无效/, field: 'tagValid', expect: '无效', label: '有效款', value: '无效' },
  { pattern: /红榜/, field: 'tagRedBlack', expect: '红榜', label: '红黑榜', value: '红榜' },
  { pattern: /黑榜/, field: 'tagRedBlack', expect: '黑榜', label: '红黑榜', value: '黑榜' },
  { pattern: /退货高|退货风险/, field: 'tagReturnPostShip', expect: '高', label: '退货风险', value: '高' },
  { pattern: /退货低|少退货/, field: 'tagReturnPostShip', expect: '其他', label: '退货风险', value: '低' },
  { pattern: /退货监控|被监控/, field: 'tagReturn15d', expect: '监控', label: '15天退货率', value: '监控' },
  { pattern: /有动销|在售/, field: 'tagSales30d', expect: '30天有动销', label: '30天动销', value: '有动销' },
  { pattern: /无动销|滞销/, field: 'tagSales30d', expect: '30天无动销', label: '30天动销', value: '无动销' },
  { pattern: /高售罄/, field: 'tagSoldOut', expect: '高售罄', label: '售罄率', value: '高售罄' },
  { pattern: /低售罄/, field: 'tagSoldOut', expect: '低售罄', label: '售罄率', value: '低售罄' },
  { pattern: /绿灯|主推款/, field: 'tagGreenLight', expect: '是', label: '绿灯款', value: '是' },
  // 季节
  { pattern: /夏季|夏天|\b夏\b/, field: 'season', expect: '夏', label: '季节', value: '夏' },
  { pattern: /冬季|冬天|\b冬\b/, field: 'season', expect: '冬', label: '季节', value: '冬' },
  { pattern: /春季|春天|\b春\b/, field: 'season', expect: '春', label: '季节', value: '春' },
  { pattern: /秋季|秋天|\b秋\b/, field: 'season', expect: '秋', label: '季节', value: '秋' },
  // 版型
  { pattern: /修身/, field: 'fit', expect: '修身', label: '版型', value: '修身' },
  { pattern: /宽松/, field: 'fit', expect: '宽松', label: '版型', value: '宽松' },
  { pattern: /合体/, field: 'fit', expect: '合体', label: '版型', value: '合体' },
  { pattern: /廓形/, field: 'fit', expect: '廓形', label: '版型', value: '廓形' },
  { pattern: /阔腿/, field: 'fit', expect: '阔腿', label: '版型', value: '阔腿' },
  { pattern: /直筒/, field: 'fit', expect: '直筒', label: '版型', value: '直筒' },
  // 物料小类
  { pattern: /羊毛/, field: 'material', expect: '羊毛', label: '面料', value: '羊毛' },
  { pattern: /\b棉\b|纯棉/, field: 'material', expect: '棉', label: '面料', value: '棉' },
  { pattern: /真丝/, field: 'material', expect: '真丝', label: '面料', value: '真丝' },
  { pattern: /亚麻/, field: 'material', expect: '亚麻', label: '面料', value: '亚麻' },
  { pattern: /醋酸/, field: 'material', expect: '醋酸', label: '面料', value: '醋酸' },
  { pattern: /羊绒/, field: 'material', expect: '羊绒', label: '面料', value: '羊绒' },
  // 库存区间
  { pattern: /深库存|库深|库存200以上|200以上/, field: 'stockBand', expect: ['200-500', '500-1000', '1000以上'], label: '库存区间', value: '200以上' },
  { pattern: /库存100以上|100以上库存/, field: 'stockBand', expect: ['100-200', '200-500', '500-1000', '1000以上'], label: '库存区间', value: '100以上' },
  // 库存判定
  { pattern: /紧缺|库存稀缺|卖得快/, field: 'stockTurnover', expect: ['周转0-15天，库存稀缺', '周转15-30天，库存不足'], label: '库存周转', value: '紧缺' },
  { pattern: /冗余|库存多|滞销库存/, field: 'stockTurnover', expect: ['无周转，库存冗余', '周转>60天，库存冗余'], label: '库存周转', value: '冗余' },
];

// 名称兜底关键词：BI 没有对应品类值的，搜到时按「名称包含」匹配（风衣 / 卫衣 等）
const TITLE_FALLBACK_KEYWORDS = ['风衣', '卫衣', '棉衣', '羽绒', '皮衣', '鞋靴', '套装'];

// 可选品类（用于「品类专场」按钮展开的选择项）
const CATEGORY_PICKER_OPTIONS = ['大衣', '针织', 'T恤', '裤装', '外套', '半裙', '背心', '马甲', '小香', '西装', '衬衫', '连衣裙', '皮草', '配饰'];

// 场景快捷指令：点击按钮直接填入指令 + 自动发送
const SCENARIO_PRESETS: Array<{ label: string; directive: string; expandable?: boolean }> = [
  { label: '大场冲业绩', directive: '大库存 高转化 红榜' },
  { label: '稳场日常', directive: '红榜 大库存 退货低' },
  { label: '新品测款', directive: 'top 有动销 有效款' },
  { label: '清库存', directive: '冗余 无动销 低价' },
  { label: '拉新', directive: '拉新 低价 大库存' },
  { label: '品类专场', directive: '', expandable: true },
  { label: '节日大促', directive: '大库存 top 高转化' },
];

function parseAiDirective(q: string): AiFilter[] {
  const s = q.trim();
  if (!s) return [];
  const filters: AiFilter[] = [];

  // 品类：用别名映射表匹配（前端关键词 → BI 实际值，多个 BI 值用 || 分隔）
  for (const [alias, biValues] of Object.entries(CATEGORY_ALIASES)) {
    if (s.includes(alias)) {
      filters.push({ type: 'category', label: '品类', value: biValues.join('||') });
      break;
    }
  }

  // 打标 / 分类字段关键词（版本 / 季节 / 面料 / 库存周转 等）
  for (const kw of TAG_KEYWORDS) {
    if (kw.pattern.test(s)) {
      const expect = Array.isArray(kw.expect) ? kw.expect.join('||') : kw.expect;
      filters.push({ type: 'tag', label: kw.label, value: `${kw.field}=${expect}` });
    }
  }

  // 名称兜底关键词（BI 里没有对应品类的，比如风衣/卫衣）→ 按名称 substring 匹配
  for (const kw of TITLE_FALLBACK_KEYWORDS) {
    if (s.includes(kw)) {
      filters.push({ type: 'titleMatch', label: '名称含', value: kw });
      break;
    }
  }

  // 温度带：匹配 "0~12" / "0-12°C" / "10~20度"
  const tempMatch = s.match(/(\d+)[~\-](\d+)\s*[°度C]?/);
  if (tempMatch) filters.push({ type: 'tempBand', label: '温度', value: `${tempMatch[1]}~${tempMatch[2]}°C` });

  // 角色：「库存」单独出现，或「清仓」；排除「大库存/库存多/库存充足」等库存相关短语
  if (/引流|流量/.test(s)) filters.push({ type: 'role', label: '角色', value: '引流' });
  if (/利润|高毛利|赚钱/.test(s)) filters.push({ type: 'role', label: '角色', value: '利润' });
  if (/清仓/.test(s)) {
    filters.push({ type: 'role', label: '角色', value: '库存' });
  } else if (/库存/.test(s) && !/大库存|库存多|库存充足|总库存大|清库存/.test(s)) {
    filters.push({ type: 'role', label: '角色', value: '库存' });
  }

  // 库存相关：大库存 = 现货多（用户看到的"现货"）；总库存大 = 现货+在途；其余按字面
  if (/现货充足|现货多|大量现货/.test(s)) filters.push({ type: 'stockMain', label: '现货', value: '≥50' });
  if (/在途充足|在途多/.test(s)) filters.push({ type: 'inTransit', label: '在途', value: '≥50' });
  if (/大库存/.test(s)) {
    filters.push({ type: 'stockMain', label: '现货', value: '≥100' });
  } else if (/库存多|库存充足/.test(s)) {
    filters.push({ type: 'stockMain', label: '现货', value: '≥50' });
  } else if (/总库存大/.test(s)) {
    filters.push({ type: 'totalStock', label: '总库存', value: '≥100' });
  } else if (/清仓|清库存/.test(s)) {
    filters.push({ type: 'clearance', label: '清仓', value: '是' });
  } else if (/库存/.test(s)) {
    filters.push({ type: 'role', label: '角色', value: '库存' });
  }

  // 指标（值用定性描述；实际阈值在 applyAiFilters 里按当前候选池动态取前/后 30%，避免 BI 数据稀疏时 0 结果）
  if (/拉新|新客/.test(s)) filters.push({ type: 'newBuyer', label: '新买家', value: '靠前' });
  if (/高转化|转化好|转化高/.test(s)) filters.push({ type: 'conversion', label: '转化率', value: '靠前' });
  if (/退货低|低退货/.test(s)) filters.push({ type: 'returnRate', label: '退货率', value: '靠后' });

  // 价格带
  if (/高价|高端/.test(s)) filters.push({ type: 'priceBand', label: '价格带', value: '高' });
  if (/中价/.test(s)) filters.push({ type: 'priceBand', label: '价格带', value: '中' });
  if (/低价|平价|便宜/.test(s)) filters.push({ type: 'priceBand', label: '价格带', value: '低' });

  // AI 推荐
  if (/top|主推|重点|AI推荐/.test(s)) filters.push({ type: 'ai', label: 'AI推荐', value: 'TOP' });

  return filters;
}

function matchTempBand(qValue: string, pTempBand: string): boolean {
  const m = qValue.match(/(\d+)~(\d+)/);
  const pm = pTempBand.match(/(\d+)~(\d+)/);
  if (!m || !pm) return false;
  const [qMin, qMax] = [Number(m[1]), Number(m[2])];
  const [pMin, pMax] = [Number(pm[1]), Number(pm[2])];
  return pMax >= qMin && pMin <= qMax;
}

function parseThreshold(value: string): number {
  const num = Number(value.replace(/[^0-9.]/g, ''));
  return value.includes('%') ? num / 100 : num;
}

// 按当前候选池取指标前/后 30% 阈值：数据稀疏时也能给出结果，不用硬阈值把结果卡死
function getMetricThreshold(list: Product[], metric: 'newBuyer' | 'conversion' | 'returnRate', tail: 'top' | 'bottom'): number {
  const values = list.map((p) => p[metric]).filter((v) => Number.isFinite(v));
  if (values.length === 0) return tail === 'top' ? 0 : Infinity;
  values.sort((a, b) => a - b);
  const idx = Math.floor(values.length * (tail === 'top' ? 0.7 : 0.3));
  return values[Math.min(idx, values.length - 1)];
}

function applyAiFilters(list: Product[], filters: AiFilter[]): Product[] {
  // 指标类过滤使用动态阈值（基于当前候选池）
  const metricThresholds: Record<string, number> = {};
  for (const f of filters) {
    if (f.type === 'newBuyer') metricThresholds.newBuyer = getMetricThreshold(list, 'newBuyer', 'top');
    if (f.type === 'conversion') metricThresholds.conversion = getMetricThreshold(list, 'conversion', 'top');
    if (f.type === 'returnRate') metricThresholds.returnRate = getMetricThreshold(list, 'returnRate', 'bottom');
  }

  return list.filter((p) => filters.every((f) => {
    switch (f.type) {
      case 'category': return f.value.split('||').includes(p.category);
      case 'tempBand': return matchTempBand(f.value, p.tempBand);
      case 'role': return p.roles.includes(f.value as RoleTag);
      case 'stockMain': return p.stockMain >= parseThreshold(f.value);
      case 'inTransit': return p.inTransit >= parseThreshold(f.value);
      case 'totalStock': return p.stockMain + p.inTransit >= parseThreshold(f.value);
      case 'clearance': return p.roles.includes('库存') && p.stockMain + p.inTransit < 100;
      case 'newBuyer': return p.newBuyer >= (metricThresholds.newBuyer ?? 0);
      case 'conversion': return p.conversion >= (metricThresholds.conversion ?? 0);
      case 'returnRate': return p.returnRate <= (metricThresholds.returnRate ?? Infinity);
      case 'priceBand': return p.priceBand === f.value;
      case 'ai': return p.ai === 'top' || p.tagGreenLight === '是';
      case 'tag': {
        // f.value 格式：「field=expected1||expected2」
        const eqIdx = f.value.indexOf('=');
        if (eqIdx === -1) return true;
        const field = f.value.slice(0, eqIdx);
        const expects = f.value.slice(eqIdx + 1).split('||');
        const actual = (p as any)[field];
        return actual !== undefined && expects.includes(actual);
      }
      case 'titleMatch': {
        // 名称 / 小名 / 款号 包含关键词
        return (p.name || '').includes(f.value) || (p.sub || '').includes(f.value) || p.id.toUpperCase().includes(f.value.toUpperCase());
      }
      default: return true;
    }
  }));
}

// ── 坑位选款面板（右侧）：人给指令 → AI 推荐 → 人选主款 → 套装勾选 → 确认 ──
function LookPicker({
  sectionLabel, mode, initialCustomProducts, onConfirm, onClose,
}: {
  sectionLabel: string;
  mode: 'new' | 'append';
  initialCustomProducts?: Record<string, CustomProduct>;
  onConfirm: (pids: string[], customItems?: Array<{ id: string; name: string; colors?: string[] }>) => void;
  onClose: () => void;
}) {
  const [directive, setDirective] = useState('');
  const [sent, setSent] = useState('');
  const [pidSearch, setPidSearch] = useState('');
  const [sampleHits, setSampleHits] = useState<Product[]>([]);
  // 批量选择：第一个是主款（用于 AI 套装匹配），其余是同坑位的搭配款
  const [selected, setSelected] = useState<string[]>([]);
  // 「品类专场」按钮展开状态：点击展开品类选择
  const [showCategoryPicker, setShowCategoryPicker] = useState(false);
  // 自定义不在库款输入行（支持一坑多款，款号、品名与自定义颜色）
  const [customRows, setCustomRows] = useState<Array<{ id: string; name: string; colors: string }>>([
    { id: '', name: '', colors: '' },
  ]);
  const [showCustomForm, setShowCustomForm] = useState(false);
  const [customItems, setCustomItems] = useState<Array<{ id: string; name: string; colors?: string[] }>>([]);

  const PRODUCTS = useProducts();
  const byId = useProductsById();

  const updateCustomRow = (idx: number, field: 'id' | 'name' | 'colors', value: string) => {
    setCustomRows((prev) => prev.map((r, i) => (i === idx ? { ...r, [field]: value } : r)));
  };

  const removeCustomRow = (idx: number) => {
    setCustomRows((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleAddCustomRows = () => {
    const valid = customRows.filter((r) => r.id.trim().length > 0);
    if (valid.length === 0) {
      toast.error('请至少填写一个款号');
      return;
    }
    const toAddCustom: Array<{ id: string; name: string; colors?: string[] }> = [];
    const toAddPids: string[] = [];
    for (const row of valid) {
      const pid = row.id.trim().toUpperCase();
      const existingProduct = PRODUCTS.find((p) => p.id.toUpperCase() === pid);
      if (existingProduct) {
        toast.success(`款号「${pid}」已在商品库中（${existingProduct.name}），已直接关联！`);
        toAddPids.push(existingProduct.id);
      } else {
        const name = row.name.trim() || pid;
        const colorsArr = row.colors
          ? row.colors.split(/[/,，、\s]+/).map((c) => c.trim()).filter(Boolean)
          : [];
        toAddCustom.push({ id: pid, name, colors: colorsArr });
        toAddPids.push(pid);
      }
    }
    if (toAddCustom.length > 0) {
      setCustomItems((prev) => {
        const map = new Map(prev.map((c) => [c.id.toUpperCase(), c]));
        for (const item of toAddCustom) map.set(item.id.toUpperCase(), item);
        return [...map.values()];
      });
    }
    setSelected((prev) => [...new Set([...prev, ...toAddPids])]);
    setCustomRows([{ id: '', name: '', colors: '' }]);
    toast.success(`已加入 ${valid.length} 个款号到待选列表`);
  };

  const getProduct = (pid: string): Product => {
    const lower = pid.toLowerCase();
    const existing = PRODUCTS.find((p) => p.id.toLowerCase() === lower);
    if (existing) return existing;
    const custom = customItems.find((c) => c.id.toLowerCase() === lower) || initialCustomProducts?.[lower];
    if (custom) {
      const empty = byId(pid);
      return {
        ...empty,
        id: custom.id || pid,
        name: custom.name || empty.name,
        colors: custom.colors || empty.colors,
        isCustom: true,
      };
    }
    return byId(pid);
  };
  // 预估剩余库存（BI 剩余库存卡片，按款号索引；候选款/搭配款列表展示用）
  // 后端冷缓存时首个请求可能 503，这里失败自动重试几次，避免整页一直缺预估剩余
  const [remainingMap, setRemainingMap] = useState<Map<string, RemainingGroup>>(new Map());
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let tries = 0;
    const load = async () => {
      try {
        const r = await fetchRemainingInventory({ limit: 7000 });
        if (!alive) return;
        if (!r.items || r.items.length === 0) throw new Error('empty');
        setRemainingMap(new Map(r.items.map((it) => [it.styleCode.toLowerCase(), it])));
      } catch {
        if (!alive) return;
        tries += 1;
        if (tries < 4) timer = setTimeout(load, tries * 15000);
      }
    };
    load();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, []);

  const main = selected[0] ?? null;
  const mates = selected.slice(1);

  // 款号搜索在本地 PRODUCTS 没命中时，去 /api/samples 兜底查样衣阶段
  // （未转大货款号如 ME15FW015 只在样衣端存在）
  // 支持空格 / 逗号分隔多个款号：「ME05FF067 ME09FF139」→ 命中其中任一即纳入候选
  useEffect(() => {
    const tokens = pidSearch.trim().split(/[\s,]+/).filter(Boolean);
    // 只对"看起来是款号"的输入触发（避免每输入一个中文都查一次）
    const onlyCodeLike = tokens.length > 0 && tokens.every((t) => t.length >= 3 && !/[一-龥]/.test(t));
    if (!onlyCodeLike) {
      setSampleHits([]);
      return;
    }
    const upperTokens = tokens.map((t) => t.toUpperCase());
    // 逐个款号检查：只把本地没命中的 token 拿去查样衣（避免一个命中拖累另一个）
    const missingTokens = upperTokens.filter(
      (t) =>
        !PRODUCTS.some(
          (p) =>
            p.id.toUpperCase().includes(t) ||
            p.name.toLowerCase().includes(t.toLowerCase()) ||
            String(p.sub || '').toLowerCase().includes(t.toLowerCase()),
        ),
    );
    if (missingTokens.length === 0) {
      setSampleHits([]);
      return;
    }
    let cancelled = false;
    Promise.all(missingTokens.map((t) => fetchSamplesByCodes([t]).then((r) => r.items ?? []).catch(() => [])))
      .then((arr) => { if (!cancelled) setSampleHits(arr.flat()); })
      .catch(() => { if (!cancelled) setSampleHits([]); });
    return () => { cancelled = true; };
  }, [pidSearch, PRODUCTS]);

  const pool = useMemo(() => {
    let list = [...PRODUCTS];
    // 款号 / 名称 / 小名搜索（实时过滤，无需点发送）
    // 空格 / 逗号分隔多个关键词时，命中任一即纳入候选
    const tokens = pidSearch.trim().split(/[\s,]+/).filter(Boolean);
    if (tokens.length > 0) {
      const uppers = tokens.map((t) => t.toUpperCase());
      const lowers = tokens.map((t) => t.toLowerCase());
      list = list.filter(
        (p) =>
          uppers.some((t) => p.id.toUpperCase().includes(t)) ||
          lowers.some((t) => p.name.toLowerCase().includes(t)) ||
          lowers.some((t) => String(p.sub || '').toLowerCase().includes(t)),
      );
    }
    // AI 指令（叠加在款号搜索之上）
    const q = sent.trim();
    if (q) {
      // 说明：曾把 sent 里的英文 token 当作款号搜索（兼容旧用法），但导致 "top 有动销 有效款" 这种指令里的 "top"
      // 被拿去跑 p.id.includes('TOP')，款号里没人叫 TOP 直接把结果集清空。款号/名称搜索统一走 pidSearch，这里只跑 AI 解析
      const aiFilters = parseAiDirective(q);
      if (aiFilters.length > 0) {
        let filtered = applyAiFilters(list, aiFilters);
        // 角色过滤无命中时（BI 角色标签可能未打），移除角色条件并按业务代理指标排序
        if (filtered.length === 0 && aiFilters.some((f) => f.type === 'role')) {
          const nonRoleFilters = aiFilters.filter((f) => f.type !== 'role');
          filtered = nonRoleFilters.length > 0 ? applyAiFilters(list, nonRoleFilters) : [...list];
          if (/利润|高毛利|赚钱/.test(q)) {
            filtered.sort((a, b) => b.priceNum - a.priceNum);
          } else if (/引流|流量/.test(q)) {
            filtered.sort((a, b) => b.conversion - a.conversion || b.stockMain - a.stockMain);
          } else if (/库存|清仓/.test(q)) {
            filtered.sort((a, b) => (b.stockMain + b.inTransit) - (a.stockMain + a.inTransit));
          }
        }
        list = filtered;
      } else if (/^[A-Za-z0-9_-]{4,15}$/.test(q)) {
        // 用户直接在 AI 指令框输入款号（如 ME15FW033）时，作为款号搜索兜底匹配
        const upperQ = q.toUpperCase();
        list = list.filter(
          (p) =>
            p.id.toUpperCase().includes(upperQ) ||
            p.name.toLowerCase().includes(q.toLowerCase()) ||
            String(p.sub || '').toLowerCase().includes(q.toLowerCase()),
        );
      }
    }
    // 排序：根据 AI 指令意图，把最相关的维度放在最前面
    return list.sort((a, b) => {
      if (/大库存|现货/.test(q)) return b.stockMain - a.stockMain;
      if (/在途/.test(q)) return b.inTransit - a.inTransit;
      if (/总库存大/.test(q)) return (b.stockMain + b.inTransit) - (a.stockMain + a.inTransit);
      if (/高转化|转化/.test(q)) return b.conversion - a.conversion;
      if (/拉新|新客/.test(q)) return b.newBuyer - a.newBuyer;
      if (/退货/.test(q)) return a.returnRate - b.returnRate;
      if (/利润|高毛利|赚钱/.test(q)) return b.priceNum - a.priceNum;
      if (/引流|流量/.test(q)) return b.conversion - a.conversion || b.stockMain - a.stockMain;
      if (/库存|清仓/.test(q)) return (b.stockMain + b.inTransit) - (a.stockMain + a.inTransit);
      // 默认：AI top 优先，然后转化率
      return (b.ai === 'top' ? 1 : 0) - (a.ai === 'top' ? 1 : 0) || b.conversion - a.conversion;
    }).slice(0, 12);
  }, [sent, pidSearch, PRODUCTS]);

  const aiFilters = useMemo(() => parseAiDirective(sent), [sent]);

  // 样衣兜底结果：本地无命中时，附加到候选池尾部
  const finalPool = useMemo(() => {
    const pidQ = pidSearch.trim();
    if (!pidQ || sampleHits.length === 0) return pool;
    const seen = new Set(pool.map((p) => p.id));
    return [...pool, ...sampleHits.filter((p) => !seen.has(p.id))];
  }, [pool, sampleHits, pidSearch]);

  const candidates = main ? matchCandidates(main) : [];

  return (
    <div className="fixed inset-0 z-50">
      <div className="absolute inset-0 bg-black/20" onClick={onClose} />
      <div role="dialog" aria-modal="true" aria-label="坑位选款" className="product-picker absolute right-0 top-0 flex h-full w-[440px] flex-col border-l border-edge bg-surface-card">
        <div className="flex items-center justify-between border-b border-edge-muted px-5 py-4">
          <div>
            <div className="text-[14px] font-bold">坑位选款 · {sectionLabel}</div>
            <div className="mt-0.5 text-[11px] text-ink-muted">{mode === 'new' ? '新建一个坑位（Look）' : '向当前坑位追加款号'}</div>
          </div>
          <button onClick={onClose} aria-label="关闭选款" className="rounded-md p-1.5 hover:bg-surface-subtle"><X size={16} /></button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4">
          <div className="text-[11px] font-medium text-ink-muted">1 · 给 AI 下达筛选指令</div>
          <div className="mt-2 flex items-center gap-2 rounded-md border border-edge-strong px-3 py-2 focus-within:border-edge">
            <Search size={13} className="text-ink-muted" />
            <input
              value={directive}
              onChange={(e) => {
                const v = e.target.value;
                setDirective(v);
                if (!v.trim()) setSent('');
              }}
              onKeyDown={(e) => e.key === 'Enter' && (setSent(directive), setSelected([]))}
              placeholder='如"大衣 0~12°C 现货充足" / "清仓" / "大库存"'
              className="w-full bg-transparent text-[12.5px] outline-none"
            />
            <button
              onClick={() => { setSent(directive); setSelected([]); }}
              className="rounded bg-action-primary p-1.5 text-white hover:bg-action-primary-hover"
            >
              <Send size={12} />
            </button>
          </div>
          {/* 场景快捷指令：点击直接填入 + 自动发送；hover 显示完整指令 */}
          <div className="mt-2 flex flex-wrap gap-1.5">
            {SCENARIO_PRESETS.map((p) => (
              <button
                key={p.label}
                onClick={() => {
                  if (p.expandable) {
                    setShowCategoryPicker((v) => !v);
                  } else {
                    setDirective(p.directive);
                    setSent(p.directive);
                    setSelected([]);
                    setShowCategoryPicker(false);
                  }
                }}
                className={`rounded-full border px-2.5 py-1 text-[10.5px] transition-colors ${
                  p.expandable && showCategoryPicker
                    ? 'border-action-primary bg-action-primary/10 text-action-primary'
                    : 'border-edge bg-surface-subtle text-ink-secondary hover:border-action-primary hover:bg-action-primary/10 hover:text-action-primary'
                }`}
                title={p.directive || '点击选择品类'}
              >
                {p.label}
                {p.expandable && <span className="ml-1 text-[9px]">{showCategoryPicker ? '▴' : '▾'}</span>}
              </button>
            ))}
          </div>
          {/* 「品类专场」展开后：品类选择 */}
          {showCategoryPicker && (
            <div className="mt-2 flex flex-wrap gap-1.5 rounded-md border border-dashed border-edge-muted p-2">
              {CATEGORY_PICKER_OPTIONS.map((cat) => (
                <button
                  key={cat}
                  onClick={() => {
                    const d = `${cat} 现货充足`;
                    setDirective(d);
                    setSent(d);
                    setSelected([]);
                    setShowCategoryPicker(false);
                  }}
                  className="rounded-full border border-edge bg-surface-card px-2.5 py-1 text-[10.5px] text-ink-primary hover:border-action-primary hover:bg-action-primary/10 hover:text-action-primary"
                >
                  {cat}
                </button>
              ))}
            </div>
          )}
          {aiFilters.length > 0 && (
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <span className="text-[10px] text-ink-muted">AI 理解为：</span>
              {aiFilters.map((f, i) => (
                <span key={i} className="rounded-full bg-surface-subtle px-2 py-0.5 text-[10px] text-ink-secondary">
                  {f.label} · {f.value}
                </span>
              ))}
            </div>
          )}

          {/* 按款号 / 名称 / 小名直接搜：实时过滤，与 AI 指令可叠加 */}
          <div className="mt-3 text-[11px] font-medium text-ink-muted">或按款号 / 名称 / 小名直接搜</div>
          <div className="mt-2 flex items-center gap-2 rounded-md border border-edge-strong px-3 py-2 focus-within:border-edge">
            <Search size={13} className="text-ink-muted" />
            <input
              value={pidSearch}
              onChange={(e) => { setPidSearch(e.target.value); setSelected([]); }}
              placeholder="如 ME01DW020 / 羊毛大衣 / 机场大衣（空格分隔可批量筛）"
              className="w-full bg-transparent text-[12.5px] outline-none"
            />
            {pidSearch && (
              <button onClick={() => setPidSearch('')} className="text-ink-muted hover:text-ink-primary" title="清空">
                <X size={12} />
              </button>
            )}
          </div>

          {/* ➕ 添加不在库自定义款面板（支持一坑多款） */}
          <div className="mt-3 rounded-lg border border-dashed border-amber-300 bg-amber-50/40 p-3 dark:border-amber-700/60 dark:bg-amber-950/20">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-amber-900 dark:text-amber-200">
                <PlusCircle size={13} className="text-amber-600 dark:text-amber-400" />
                <span>添加不在库自定义款</span>
                <span className="rounded bg-amber-200/70 px-1.5 py-0.2 text-[9px] font-normal text-amber-900 dark:bg-amber-900/50 dark:text-amber-200">
                  支持多款
                </span>
              </div>
              <button
                type="button"
                onClick={() => setShowCustomForm((v) => !v)}
                className="text-[11px] font-medium text-amber-700 hover:text-amber-900 dark:text-amber-300 dark:hover:text-amber-100 flex items-center gap-0.5"
              >
                {showCustomForm ? '收起填写 ▴' : '展开填写 ▾'}
              </button>
            </div>

            {showCustomForm && (
              <div className="mt-2.5 space-y-2">
                <div className="text-[10px] text-amber-800/80 dark:text-amber-300/80 leading-relaxed">
                  填写未入库款号、品名及自定义颜色，一个坑位支持添加多个款。后续同步商品库时，若款号一致将自动更新对应真实数据。
                </div>
                {customRows.map((row, idx) => (
                  <div key={idx} className="rounded border border-amber-200/90 dark:border-amber-800/60 bg-surface-card p-2 space-y-1.5 shadow-xs">
                    <div className="flex items-center gap-1.5">
                      <div className="w-[120px] shrink-0">
                        <input
                          value={row.id}
                          onChange={(e) => updateCustomRow(idx, 'id', e.target.value)}
                          placeholder="款号 如 ME26DW01"
                          className="w-full rounded border border-amber-300 dark:border-amber-700 bg-transparent px-2 py-1 text-[11px] font-mono uppercase outline-none focus:border-action-primary"
                        />
                      </div>
                      <div className="flex-1 min-w-0">
                        <input
                          value={row.name}
                          onChange={(e) => updateCustomRow(idx, 'name', e.target.value)}
                          placeholder="商品名称 如 羊绒西装"
                          className="w-full rounded border border-amber-300 dark:border-amber-700 bg-transparent px-2 py-1 text-[11px] outline-none focus:border-action-primary"
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') handleAddCustomRows();
                          }}
                        />
                      </div>
                      {customRows.length > 1 && (
                        <button
                          type="button"
                          onClick={() => removeCustomRow(idx)}
                          className="rounded p-1 text-ink-muted hover:text-action-danger-fg"
                          title="删除此款"
                        >
                          <X size={12} />
                        </button>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <span className="text-[10px] text-ink-muted shrink-0">颜色：</span>
                      <input
                        value={row.colors}
                        onChange={(e) => updateCustomRow(idx, 'colors', e.target.value)}
                        placeholder="如 黑色 / 驼色 / 灰（斜杠或空格分隔）"
                        className="flex-1 rounded border border-edge-strong bg-transparent px-2 py-0.5 text-[11px] outline-none focus:border-action-primary"
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') handleAddCustomRows();
                        }}
                      />
                    </div>
                  </div>
                ))}
                <div className="flex items-center justify-between pt-1">
                  <button
                    type="button"
                    onClick={() => setCustomRows((r) => [...r, { id: '', name: '', colors: '' }])}
                    className="flex items-center gap-1 text-[10.5px] font-medium text-amber-700 hover:text-amber-900 dark:text-amber-300"
                  >
                    <Plus size={11} /> 增加一款
                  </button>
                  <button
                    type="button"
                    onClick={handleAddCustomRows}
                    className="rounded bg-action-primary px-3 py-1 text-[11px] font-medium text-white hover:bg-action-primary-hover shadow-sm"
                  >
                    加入本坑位选款
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="mt-5 flex items-center gap-1.5 text-[11px] font-medium text-ink-muted">
            <Bot size={12} /> 2 · 候选款（{finalPool.length + customItems.length} 款，勾选多款同入一坑位，首选为主款）
          </div>
          <div className="mt-2 space-y-2">
            {customItems.length > 0 && (
              <div className="space-y-1.5 pb-1">
                <div className="flex items-center justify-between text-[10.5px] font-medium text-amber-800 dark:text-amber-300">
                  <span className="flex items-center gap-1">
                    <Sparkles size={11} /> 已添加不在库自定义款（{customItems.length} 款）
                  </span>
                  <span className="text-[9.5px] text-ink-muted">后期同步商品库自动更新</span>
                </div>
                {customItems.map((c, idx) => {
                  const isMain = selected[0] === c.id;
                  const isOn = selected.includes(c.id);
                  return (
                    <div
                      key={c.id}
                      className={`flex items-center justify-between rounded-md border p-2 text-left transition-colors ${
                        isOn
                          ? 'border-amber-400/80 bg-amber-50/70 dark:border-amber-700 dark:bg-amber-950/30'
                          : 'border-edge opacity-60'
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <button
                          type="button"
                          onClick={() => setSelected((s) => (isOn ? s.filter((x) => x !== c.id) : [...s, c.id]))}
                          className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-sm border ${
                            isOn ? 'border-amber-600 bg-amber-600 text-white' : 'border-ink-faint'
                          }`}
                          title={isOn ? '取消选入坑位' : '选入坑位'}
                        >
                          {isOn && <Check size={10} />}
                        </button>
                        <div className="flex h-12 w-10 shrink-0 items-center justify-center rounded-sm bg-amber-100 text-[10px] font-medium text-amber-800 dark:bg-amber-900/50 dark:text-amber-200">
                          自定义
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-[12.5px] font-semibold text-ink-primary">{c.name}</span>
                            <span className="rounded bg-amber-200/80 px-1.5 py-0.2 text-[9px] font-medium text-amber-900 dark:bg-amber-900/60 dark:text-amber-200">
                              不在库
                            </span>
                            {isMain && (
                              <span className="rounded bg-action-primary px-1.5 py-0.2 text-[9px] font-semibold text-white">
                                主款
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[10.5px]">
                            <span className="font-semibold uppercase text-ink-secondary">{c.id}</span>
                            {c.colors && c.colors.length > 0 && (
                              <span className="font-normal font-sans text-ink-muted">
                                · {c.colors.join(' / ')}
                              </span>
                            )}
                          </div>
                          <div className="text-[10px] text-ink-muted">
                            待同步商品库 · 同步后自动更新真实数据
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setCustomItems((list) => list.filter((_, i) => i !== idx));
                          setSelected((s) => s.filter((x) => x !== c.id));
                        }}
                        className="rounded p-1 text-ink-muted hover:bg-surface-subtle hover:text-action-danger-fg"
                        title="删除此自定义款"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
            {finalPool.map((p) => {
              const isOn = selected.includes(p.id);
              const isMain = selected[0] === p.id;
              return (
                <button
                  key={p.id}
                  onClick={() => setSelected((s) => (isOn ? s.filter((x) => x !== p.id) : [...s, p.id]))}
                  className={`flex w-full items-center gap-3 rounded-md border p-2 text-left transition-colors ${
                    isOn ? 'border-edge bg-surface-subtle' : 'border-edge hover:border-edge'
                  }`}
                >
                  <span className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-sm border ${isOn ? 'border-edge bg-action-primary text-white' : 'border-ink-faint'}`}>
                    {isOn && <Check size={10} />}
                  </span>
                  <SafeImg src={p.img} alt={p.name} pid={p.id} className="h-14 w-12 rounded-sm object-cover" fallbackText="无图" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[12.5px] font-semibold">{p.name}</span>
                      {p.ai === 'top' && <Sparkles size={11} className="shrink-0 text-stage-peak-fg" />}
                      {(p as any).stage === 'sample' && (
                        <span className="shrink-0 rounded-sm bg-amber-100 px-1.5 py-0.5 text-[9px] font-semibold text-amber-700">样衣</span>
                      )}
                      {isMain && (
                        <span className="shrink-0 rounded-sm bg-action-primary px-1.5 py-0.5 text-[9px] font-semibold text-white">主款</span>
                      )}
                    </div>
                    <div className="mt-0.5 font-mono text-[10px] uppercase text-ink-muted">{p.id}</div>
                    <div className="mt-0.5 text-[10.5px] leading-4 text-ink-muted">
                      {p.category} · ¥{p.price} · 现货 {p.stockMain}{p.inTransit > 0 && ` · 在途 ${p.inTransit}`} · 转化 {(p.conversion * 100).toFixed(1)}%
                      {(() => { const r = remainingMap.get(p.id.toLowerCase()); return r ? ` · 预估剩余 ${Math.round(r.totals.estimate).toLocaleString()}` : ''; })()}
                    </div>
                  </div>
                </button>
              );
            })}
            {finalPool.length === 0 && (
              <div className="rounded-md border border-dashed border-edge-muted px-3 py-4 text-center text-[11px] text-ink-muted space-y-2">
                <div>暂无匹配款式，试试换一组关键词</div>
                {pidSearch.trim() && (
                  <div>
                    <button
                      type="button"
                      onClick={() => {
                        setShowCustomForm(true);
                        setCustomRows([{ id: pidSearch.trim().toUpperCase(), name: '', colors: '' }]);
                      }}
                      className="inline-flex items-center gap-1 rounded bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-700 dark:text-amber-300 hover:bg-amber-500/20 border border-amber-300 dark:border-amber-700"
                    >
                      <Plus size={12} />
                      「${pidSearch.trim().toUpperCase()}」不在库？点此添加为自定义款
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {main && mode === 'new' && candidates.length > 0 && (
            <>
              <div className="mt-5 text-[11px] font-medium text-ink-muted">
                3 · 套装搭配：系统已找出与「{getProduct(main).name}」成套的款号，勾选并入同一坑位
              </div>
              <div className="mt-2 space-y-2">
                {candidates.map((pid) => {
                  const p = byId(pid);
                  const on = mates.includes(pid);
                  return (
                    <button
                      key={pid}
                      onClick={() => setSelected((s) => (on ? s.filter((x) => x !== pid) : [...s, pid]))}
                      className={`flex w-full items-center gap-3 rounded-md border p-2 text-left transition-colors ${
                        on ? 'border-edge bg-surface-subtle' : 'border-edge hover:border-edge'
                      }`}
                    >
                      <span className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-sm border ${on ? 'border-edge bg-action-primary text-white' : 'border-ink-faint'}`}>
                        {on && <Check size={10} />}
                      </span>
                      <SafeImg src={p.img} alt={p.name} pid={p.id} className="h-12 w-10 rounded-sm object-cover" fallbackText="无图" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[12.5px] font-semibold">{p.name}</div>
                        <div className="mt-0.5 font-mono text-[10px] uppercase text-ink-muted">{p.id}</div>
                        <div className="mt-0.5 text-[10.5px] text-ink-muted">
                          {p.category} · ¥{p.price} · 现货 {p.stockMain}{p.inTransit > 0 && ` · 在途 ${p.inTransit}`}
                          {(() => { const r = remainingMap.get(p.id.toLowerCase()); return r ? ` · 预估剩余 ${Math.round(r.totals.estimate).toLocaleString()}` : ''; })()}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>

        <div className="border-t border-edge-muted px-5 py-4">
          <button
            disabled={selected.length === 0}
            onClick={() => {
              const activeCustoms = customItems.filter((c) => selected.includes(c.id));
              onConfirm(selected, activeCustoms);
              toast.success(`已${mode === 'new' ? '放入' : '追加到'}「${sectionLabel}」（${selected.length} 个款号）`);
              onClose();
            }}
            className="w-full rounded-md bg-action-primary py-2.5 text-[13px] font-medium text-white hover:bg-action-primary-hover disabled:opacity-30"
          >
            {mode === 'new' ? `确认放入（${selected.length} 个款号）` : `确认追加到坑位（${selected.length} 个款号）`}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Excel 版式的字段行（行=字段，列=坑位，排版参考用户货盘表）──
interface FieldRenderCtx {
  sectionId: string;
  lookId: string;
  pid: string;
  fabricOverride?: string;
  fabricOverrides?: Record<string, string>; // 整个 look 所有 pid 的面料 override（aggregate 用）
  fabricNotes?: Record<string, string>; // 整个 look 所有 pid 的面料注脚（追加在末尾，aggregate 用）
  fabricHiddenLines?: Record<string, string[]>; // 整个 look 所有 pid 的手动隐藏面料行（aggregate 用）
  onHideFabricLine?: (pid: string, line: string) => void;
  onHideFabricLines?: (items: { pid: string; line: string }[]) => void; // 一次隐藏多条（「隐藏 0 米」）
  onRestoreFabricLines?: (pid: string) => void;
  // 一个坑位多个款号时必须一次写完：多次 upd 都基于同一份 tray 快照，后一次会把前一次盖掉
  onClearFabricAll?: (pids: string[]) => void;
  restockOverrides?: Record<string, string>; // 整个 look 所有 pid 的翻单 override（aggregate 用）
  restockShortNames?: Record<string, string>; // 翻单行前缀手动覆盖（Look.restockShortNames 透传）
  noRestockItems?: NoRestockItem[]; // SKC 维度无面料不翻单标记（含颜色/面料信息）
  skcsByCode?: Record<string, Array<{ code: string; color: string }>>;
  salesByPid?: { daily: Record<string, number>; cumulative: Record<string, number> }; // 已播完货盘销量快照
  onPickFabric?: (pid: string) => void;
  onClearFabric?: (pid: string) => void;
  onSaveFabricNote?: (pid: string, value: string) => void;
  onClearFabricNote?: (pid: string) => void;
  onPickRestock?: (lookId: string) => void;
  // 售价 / 马总价 override：单款号模式传当前 pid 的值；多款号模式走下方 *_Overrides map
  priceOverride?: string;
  mpriceOverride?: string;
  priceOverrides?: Record<string, string>; // 整个 look 所有 pid 的售价 override（多款号用）
  priceSuffixOverrides?: Record<string, string>; // 整个 look 所有 pid 的售价注脚 override（多款号用）
  priceSuffixOverride?: string;
  onSavePriceSuffix?: (pid: string, value: string) => void;
  costSuffixOverrides?: Record<string, string>; // 整个 look 所有 pid 的成本/倍率注脚 override（多款号用）
  onSaveCostSuffix?: (pid: string, value: string) => void;
  mpriceOverrides?: Record<string, string>; // 整个 look 所有 pid 的马总价 override（多款号用）
  codeSuffixOverrides?: Record<string, string>; // 整个 look 所有 pid 的款号注脚 override（多款号用）
  costOverrides?: Record<string, string>; // 整个 look 所有 pid 的成本 override（多款号用）
  mcostOverrides?: Record<string, string>; // 整个 look 所有 pid 的马总成本 override（多款号用）
  onSavePrice?: (pid: string, value: string) => void;
  onClearPrice?: (pid: string) => void;
  onSaveMprice?: (pid: string, value: string) => void;
  onClearMprice?: (pid: string) => void;
  costOverride?: string;
  mcostOverride?: string;
  onSaveCost?: (pid: string, value: string) => void;
  onClearCost?: (pid: string) => void;
  onSaveMcost?: (pid: string, value: string) => void;
  onClearMcost?: (pid: string) => void;
  stockOverrides?: Record<string, string>;
  onSaveStock?: (pid: string, value: string) => void;
  onClearStock?: (pid: string) => void;
  onSaveRestockOverride?: (pid: string, value: string) => void;
  onClearRestockOverride?: (pid: string) => void;
  onSaveFabricOverride?: (pid: string, value: string) => void;
  onClearFabricOverride?: (pid: string) => void;
  onSaveCustomName?: (pid: string, value: string) => void;
  codeSuffixOverride?: string;
  onSaveCodeSuffix?: (pid: string, value: string) => void;
  sizeRangeOverride?: string;
  sizeRangeOverrides?: Record<string, string>;
  onSaveSizeRange?: (pid: string, value: string) => void;
  onClearSizeRange?: (pid: string) => void;
  // 颜色文案 override：per-look（整行覆盖 pid.colors union）
  colorOverride?: string;
  // 颜色字色：颜色名 → #rrggbb（商品名称下面那行颜色逐条上色）
  colorFgByColor?: Record<string, string>;
  // 样衣阶段颜色（黑巧/驼色等未转大货色）：pid → colorName[]，卡片颜色行追加展示
  sampleColorsByPid?: Record<string, string[]>;
  onSaveColor?: (lookId: string, value: string) => void;
  onClearColor?: (lookId: string) => void;
  onOpenColorTextPicker?: () => void; // 点击颜色行：打开按色号勾选的弹窗
  allPids?: string[];
  // 销量注脚：仅「已播完」的货盘（tray.date < 今天）才传日期；否则 null
  pastDate?: string | null;
  readOnly?: boolean;
  onSaveRestockShortName?: (pid: string, value: string) => void;
  onClearRestockShortName?: (pid: string) => void;
  sellableOverrides?: Record<string, string>; // 可售量手动编辑（`pid|颜色` → 数字），只对有云仓的颜色生效
  onSaveSellable?: (pid: string, color: string, value: string) => void;
  onClearSellable?: (pid: string, color: string) => void;
  codeBgColor?: string; // lookId 的款号格子背景颜色（yellow / blue / none）
  codeFgColor?: string; // lookId 的款号字体颜色（red / black）
  onOpenColorPicker?: () => void;
  onSaveCodeBgColor?: (color: string) => void;
  onSaveCodeFgColor?: (color: string) => void;
}
interface FieldRow {
  label: string;
  labelCls?: string; // 标签格样式
  rowCls?: string;   // 整行底色
  show: (tpl: Tray['template']) => boolean;
  aggregate?: boolean; // 跨款号合并渲染（一格只渲一次，不按款号纵向堆叠）
  render: (p: Product, tpl: Tray['template'], ctx: FieldRenderCtx) => ReactNode;
  aggregateRender?: (ps: Product[], tpl: Tray['template'], ctx: FieldRenderCtx) => ReactNode;
}

const RED = 'text-action-danger-fg';
const BLUE = 'text-action-link';

// 多款号坑位的产品短名（翻单行前缀），如：
//   圆领针织套衫/V领针织套衫         → 圆领/V领
//   羊绒收脚口针织裤/羊绒连帽针织开衫     → 针织裤/开衫
//   水溶羊毛针织背心/水溶羊毛圆领打底衫   → 背心/打底衫
//   撞色羽绒服/撞色羽绒马甲           → 羽绒服/马甲
// 做法：按词典把产品名切成「修饰词/品类词」段 → 去掉所有款共有的段 →
// 再去修饰词、保留品类词；全被去光则保留去共有段之后的剩余部分。
// （纯按位置剥公共前后缀不可靠：圆领/V领 只差首字，位置后缀会把「领」也剥掉）
// overrides 是坑位上手动指定的前缀（坑位多图管理弹窗里维护），优先于自动推导。
const SHORT_NAME_MODIFIERS = new Set([
  '水溶羊毛', '美丽诺羊毛', '精纺羊毛', '山羊绒', '马海毛', '桑蚕丝', '长绒棉', '羊绒', '羊毛', '纯棉', '全棉',
  '撞色', '拼接', '印花', '字母', '提花', '条纹', '绣花', '镂空', '系带', '荷叶边',
  '收脚口', '收口', '束脚', '连帽', '带帽',
  '圆领', 'V领', 'v领', 'U领', 'u领', '高领', '半高领', '翻领', '立领', '娃娃领', 'POLO领', 'Polo领', 'polo领',
  '针织', '羽绒',
]);
// 分词词典：修饰词 + 常见品类词，按长度降序做最长匹配；未命中字符并入「描述段」
const SHORT_NAME_VOCAB = [
  ...SHORT_NAME_MODIFIERS,
  '针织套衫', '针织裤', '针织裙', '打底衫', '羽绒服', '羽绒马甲',
  '连衣裙', '半身裙', '小香风', '长袖', '短袖',
  '外套', '大衣', '风衣', '马甲', '背心', '开衫', '套衫', '卫衣', '衬衫', '短裙', '长裤', '短裤', '裤', '裙', '衫', 'T恤', '西装', '针织衫',
].sort((a, b) => b.length - a.length);
// 品类词集合：在词典里但不是修饰词的，用于「只保留品类词」过滤
const SHORT_NAME_CATEGORIES = new Set(SHORT_NAME_VOCAB.filter((w) => !SHORT_NAME_MODIFIERS.has(w)));

function segmentShortName(name: string): string[] {
  const segs: string[] = [];
  let i = 0;
  let buf = '';
  while (i < name.length) {
    const hit = SHORT_NAME_VOCAB.find((w) => name.startsWith(w, i));
    if (hit) {
      if (buf) { segs.push(buf); buf = ''; }
      segs.push(hit);
      i += hit.length;
    } else {
      buf += name[i];
      i += 1;
    }
  }
  if (buf) segs.push(buf);
  return segs;
}

function computeRestockShortNames(ps: Product[], overrides?: Record<string, string>): Map<string, string> {
  const m = new Map<string, string>();
  if (ps.length < 2) return m;
  let names = ps.map((p) => (p.name || '').trim());
  // BI/领猫经常把套装名写在其中一个款的 name 里（如「休闲连帽卫衣 / 毛边休闲直筒卫裤」），
  // 也可能各款 name 单独写、页面显示时再拼成「休闲连帽卫衣 / 毛边休闲直筒卫裤」。
  // 用套装名拆开后分别推导 short name，否则「卫裤」会被简化成「裤」。
  const uniqueNames = [...new Set(names.filter(Boolean))];
  let suitName = names.find((n) => n.includes('/'));
  if (!suitName && uniqueNames.length > 1) {
    const joined = uniqueNames.join(' / ');
    const candidateParts = joined.split('/').map((s) => s.trim()).filter(Boolean);
    if (candidateParts.length >= ps.length) suitName = joined;
  }
  if (suitName) {
    const parts = suitName.split('/').map((s) => s.trim()).filter(Boolean);
    if (parts.length >= ps.length) {
      names = names.map((orig, i) => parts[i] || orig);
    }
  }
  if (new Set(names).size < 2 || names.some((n) => !n)) return m;
  const ov = overrides || {};
  const ovLower = new Map(Object.keys(ov).map((k) => [k.toLowerCase(), ov[k]]));
  const segList = names.map(segmentShortName);
  // 所有款都出现的段 = 共有段（每款去掉一次）
  const common = new Set(
    segList[0].filter((s) => segList.every((segs) => segs.includes(s))),
  );
  for (let i = 0; i < ps.length; i++) {
    const p = ps[i];
    const manual = ovLower.get(p.id.toLowerCase());
    if (manual) {
      m.set(p.id, manual);
      continue;
    }
    const rest = segList[i].filter((s) => !common.has(s));
    // 只保留品类词（松弛感叠穿长袖 → 长袖）；若一个品类词都没剩（圆领/V领 只有领型差异），
    // 回退保留去共有段后的剩余部分；如果 rest 也为空（极简短款通勤西装 vs 极简短款通勤西装/裤，
    // 西装/裤都被剥光），回退到原 segments 里最后一个品类词（如「极简短款通勤西装」→「西装」）
    const kept = rest.filter((s) => SHORT_NAME_CATEGORIES.has(s));
    // 剥去前后残留的非文字字符（领猫产品名常用 "机场大衣-短款" 这种 "-" 连接写法，
    // "-" 不在 SHORT_NAME_VOCAB 里，会被整段塞进 rest 一起 join 出来 → "-短款"）
    const trimJunk = (s: string) => s.replace(/^[^一-龥a-zA-Z0-9]+|[^一-龥a-zA-Z0-9]+$/g, '');
    let short: string;
    if (kept.length) {
      short = trimJunk(kept.join(''));
    } else if (rest.length) {
      short = trimJunk(rest.join(''));
    } else {
      const lastCategory = [...segList[i]].reverse().find((s) => SHORT_NAME_CATEGORIES.has(s));
      short = trimJunk(lastCategory || '');
    }
    m.set(p.id, short || names[i]);
  }
  return m;
}

// 可售量：有云仓的颜色才显示，值可手工改（按 颜色 取 / 存 override）
type SellableCellOpts = {
  getOverride?: (color: string) => string | undefined;
  onSave?: (color: string, value: string) => void;
  onClear?: (color: string) => void;
  readOnly?: boolean;
};

function sellableOpts(ctx: FieldRenderCtx, pid: string): SellableCellOpts {
  return {
    getOverride: (color) => ctx.sellableOverrides?.[sellableKey(pid, color)],
    onSave: (color, value) => ctx.onSaveSellable?.(pid, color, value),
    onClear: (color) => ctx.onClearSellable?.(pid, color),
    readOnly: ctx.readOnly,
  };
}

function renderStockForProduct(
  p: Product,
  short?: string,
  shortNode?: ReactNode,
  visibleColors?: string[],
  sellable?: SellableCellOpts,
): ReactNode {
  const prefix = short ? `${short} ` : '';
  const stockLines = p.stock ?? [];
  if (stockLines.length === 0) {
    // 领猫款（biOnly=false/undefined）：领猫里没库存数据 → 显示 —
    if (!p.biOnly) {
      return (
        <div className="w-full text-center text-[10.5px] text-ink-faint leading-5 flex items-center justify-center gap-0.5">
          {shortNode ? <>{shortNode}<span>：—</span></> : (short ? `${short}：—` : '—')}
        </div>
      );
    }
    // BI 独有款（biOnly=true）：用 BI/款式卡的 stockMain 展示；现货 0 不写「现货0」
    // 只有现货时用纯数字，和有在途的款共用 stockFallbackParts 口径
    const parts = stockFallbackParts(p.stockMain ?? 0, p.inTransit ?? 0);
    const body = parts.join(' · ') || '—';
    return (
      <div className="w-full text-center text-ink-primary text-[11px] leading-5 flex items-center justify-center gap-0.5">
        {shortNode ? <>{shortNode}<span>：{body}</span></> : (short ? `${short}：${body}` : body)}
      </div>
    );
  }
  // 颜色行里勾掉的颜色，库存里也不显示
  const parsed = pickEntriesByColors(stockLines.map((s) => parseStockLine(s, p.colors ?? [])), visibleColors);
  // 按颜色聚合（每色内可能有 现货/在途/交期/占单）
  const byColor = new Map<string, { stock: number; inTransit: number; eta: string | null; cloud: number; orderBook: number }>();
  for (const e of parsed) {
    const key = e.color || '其他';
    const cur = byColor.get(key) || { stock: 0, inTransit: 0, eta: null, cloud: 0, orderBook: 0 };
    cur.stock = Math.max(cur.stock, e.stock);
    cur.inTransit = Math.max(cur.inTransit, e.inTransit);
    cur.cloud = Math.max(cur.cloud, e.cloud);
    cur.orderBook = Math.max(cur.orderBook, e.orderBook);
    if (e.eta && !cur.eta) cur.eta = e.eta;
    byColor.set(key, cur);
  }
  // 现货为 0 时不写「现货0」；整款只有现货时省掉「现货」两字，
  // 有在途/交期/占单时整个款都保留标签（同一格里数字多，不标会分不清）
  const entries = [...byColor.entries()];
  // 可售量单独渲染（要能点开编辑），所以这里先不拼进文本
  const partsList = stockCellPartsList(entries.map(([, v]) => v), {
    orderBookMinDisplay: ORDER_BOOK_MIN_DISPLAY,
    includeSellable: false,
  });
  const lines = entries.map(([color, v], i) => {
    const override = sellable?.getOverride?.(color);
    const hasCloud = (v.cloud ?? 0) > 0;
    return {
      color,
      restText: `${color}：${partsList[i].join(' ') || '—'}`,
      sellableValue: hasCloud ? (override ?? String(sellableQty(v.stock, v.inTransit, v.cloud ?? 0))) : null,
      sellableOverridden: hasCloud && override !== undefined && override !== '',
    };
  });
  return (
    <div className="w-full text-center text-ink-primary leading-5 space-y-0.5">
      {lines.map((l) => (
        <div key={l.color} className="text-[11px] flex items-center justify-center gap-0.5">
          {shortNode ? (
            <>
              {shortNode}
              <span>{l.restText}</span>
            </>
          ) : (
            <span>{prefix}{l.restText}</span>
          )}
          {l.sellableValue !== null && (
            <SellableQtyEditor
              value={l.sellableValue}
              isOverridden={l.sellableOverridden}
              disabled={sellable?.readOnly}
              onSave={(v) => sellable?.onSave?.(l.color, v)}
              onClear={() => sellable?.onClear?.(l.color)}
            />
          )}
        </div>
      ))}
    </div>
  );
}

const FIELDS: FieldRow[] = [
  {
    label: '商品名称',
    show: () => true,
    aggregate: true, // 多款号时合并展示
    render: (p, _tpl, ctx) => (
      <>
        {p.sub && p.sub !== '本' && p.sub.length > 1 && <div className="text-[12.5px] font-semibold leading-5">{p.sub}</div>}
        <div className="text-[12.5px] font-semibold leading-5 flex items-center justify-center gap-1">
          {p.isCustom ? (
            <EditableTextCell
              value={p.name}
              onSave={(v) => { if (v) ctx.onSaveCustomName?.(p.id, v); }}
              placeholder="点击录入商品名称"
              multiline={false}
              disabled={ctx.readOnly}
              textClassName="text-[12.5px] font-semibold leading-5"
              title="编辑自定义款商品名称"
            />
          ) : (
            <span>{p.name}</span>
          )}
          {p.isCustom && (
            <span className="shrink-0 rounded bg-amber-100 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300 px-1 py-0.2 text-[9px] font-normal" title="未在库自定义款 · 后期同步商品库后自动更新">
              未入库
            </span>
          )}
        </div>
        <div className="mt-0.5 text-[11.5px] leading-4 text-ink-secondary">
          {(() => {
            const extras = (ctx.sampleColorsByPid?.[p.id] || []).filter((c) => !p.colors.includes(c));
            return p.colors.concat(extras).join(' / ');
          })()}
        </div>
      </>
    ),
    aggregateRender: (ps, _tpl, ctx) => {
      // 名称：去重后用「 / 」拼接；优先取含 / 的套装组合名（如「羊绒连帽开衫/裤」）
      const uniqueNames = [...new Set(ps.map((p) => p.name).filter(Boolean))];
      const suitName = uniqueNames.find((n) => n.includes('/'));
      const nameLine = suitName ?? (uniqueNames.length > 1 ? uniqueNames.join(' / ') : uniqueNames[0] ?? '');
      // 小名：去重 + 过滤「本」等占位符，同时过滤掉跟产品名重复的内容
      // （领猫 smName 有时跟 pdtName 相同，会跟第二行商品名称重复）
      const nameSet = new Set(uniqueNames);
      const subs = [
        ...new Set(
          ps
            .map((p) => p.sub)
            .filter((s) => s && s !== '本' && s.length > 1 && !nameSet.has(s)),
        ),
      ];
      // 颜色：跨款号去重后 / 拼接；样衣阶段颜色（黑巧/驼色等）追加在后；per-look override（colorOverrideByLook[lookId]）优先
      const defaultColors = defaultColorText(ps, ctx.sampleColorsByPid);
      const colorText = ctx.colorOverride ?? defaultColors;
      const hasCustom = ps.some((p) => p.isCustom);
      return (
        <>
          {subs.length > 0 && <div className="text-[12.5px] font-semibold leading-5">{subs.join(' / ')}</div>}
          <div className="text-[12.5px] font-semibold leading-5 flex items-center justify-center gap-1">
            {ps.length === 1 && ps[0].isCustom ? (
              <EditableTextCell
                value={ps[0].name}
                onSave={(v) => { if (v) ctx.onSaveCustomName?.(ps[0].id, v); }}
                placeholder="点击录入商品名称"
                multiline={false}
                disabled={ctx.readOnly}
                textClassName="text-[12.5px] font-semibold leading-5"
                title="编辑自定义款商品名称"
              />
            ) : (
              <span>{nameLine}</span>
            )}
            {hasCustom && (
              <span className="shrink-0 rounded bg-amber-100 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300 px-1 py-0.2 text-[9px] font-normal" title="未在库自定义款 · 后期同步商品库后自动更新">
                未入库
              </span>
            )}
          </div>
          {(defaultColors || ctx.colorOverride) && (
            <div className="mt-0.5 text-[11.5px] leading-4 text-center">
              <ColorLineEditor
                value={colorText}
                defaultText={defaultColors}
                fgByColor={ctx.colorFgByColor}
                onSave={(v) => ctx.onSaveColor?.(ctx.lookId, v)}
                onClear={() => ctx.onClearColor?.(ctx.lookId)}
                onOpenPicker={ctx.onOpenColorTextPicker}
              />
            </div>
          )}
        </>
      );
    },
  },
  {
    label: '款号',
    rowCls: 'bg-surface-card',
    show: () => true,
    aggregate: true, // 多款号时合并展示
    render: (p, _tpl, ctx) => {
      const isRed = ctx.codeFgColor === 'red';
      const fgColorCls = isRed ? 'text-[#dc2626] font-bold' : 'text-ink-primary font-semibold';
      return (
        <div className="text-center relative w-full">
          {/* 桌面端悬停调色板图标：放在左侧，绝不遮挡右侧注脚 */}
          {!ctx.readOnly && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                ctx.onOpenColorPicker?.();
              }}
              className="absolute left-1 top-1/2 -translate-y-1/2 p-1 rounded text-ink-faint hover:text-ink-primary hover:bg-black/5 dark:hover:bg-white/10 opacity-0 group-hover/cell:opacity-100 transition-opacity hidden sm:block cursor-pointer print:hidden"
              title="设置款号格子颜色（黄色/蓝色/红字）"
            >
              <Palette size={11} />
            </button>
          )}
          <span className="group relative inline-flex items-center justify-center">
            {/* 点击款号文本本身：电脑与手机触控均可直接调出配色弹窗 */}
            <span
              onClick={() => {
                if (!ctx.readOnly) ctx.onOpenColorPicker?.();
              }}
              className={`font-mono text-[12px] ${fgColorCls} ${
                !ctx.readOnly ? 'cursor-pointer hover:opacity-80 active:scale-95 transition-all' : ''
              }`}
              title={!ctx.readOnly ? '点击设置款号格子颜色（黄色/蓝色/红字）' : undefined}
            >
              {p.id.toUpperCase()}
            </span>
            <span className="absolute left-full top-1/2 -translate-y-1/2 ml-1.5 whitespace-nowrap select-none z-10">
              <CodeSuffixEditor
                value={ctx.codeSuffixOverride ?? ''}
                onSave={(v) => ctx.onSaveCodeSuffix?.(ctx.pid, v)}
              />
            </span>
          </span>
        </div>
      );
    },
    aggregateRender: (ps, _tpl, ctx) => {
      // 保留坑位里款号的添加顺序（与售价、名称行顺序一致）
      const isRed = ctx.codeFgColor === 'red';
      const fgColorCls = isRed ? 'text-[#dc2626] font-bold' : 'text-ink-primary font-semibold';
      // 多款号：款号前面也带产品短名前缀（跟尺码 / 售价 行同一口径）
      const shortNames = ps.length > 1 ? computeRestockShortNames(ps, ctx.restockShortNames) : new Map<string, string>();
      return (
        <div className="space-y-0.5 relative w-full">
          {/* 桌面端悬停调色板图标：放在左侧，绝不遮挡右侧注脚 */}
          {!ctx.readOnly && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                ctx.onOpenColorPicker?.();
              }}
              className="absolute left-1 top-1/2 -translate-y-1/2 p-1 rounded text-ink-faint hover:text-ink-primary hover:bg-black/5 dark:hover:bg-white/10 opacity-0 group-hover/cell:opacity-100 transition-opacity hidden sm:block cursor-pointer print:hidden"
              title="设置款号格子颜色（黄色/蓝色/红字）"
            >
              <Palette size={11} />
            </button>
          )}
          {ps.map((p) => {
            const short = shortNames.get(p.id);
            const isShortOverridden = Boolean(getShortOverride(ctx.restockShortNames, p.id));
            return (
              <div key={p.id} className="text-center leading-5">
                <span className="group relative inline-flex items-center justify-center gap-1">
                  {short && (
                    <ShortNameEditor
                      short={short}
                      isOverridden={isShortOverridden}
                      disabled={ctx.readOnly}
                      onSave={(v) => ctx.onSaveRestockShortName?.(p.id, v)}
                      onClear={() => ctx.onClearRestockShortName?.(p.id)}
                    />
                  )}
                  <span
                    onClick={() => {
                      if (!ctx.readOnly) ctx.onOpenColorPicker?.();
                    }}
                    className={`font-mono text-[12px] ${fgColorCls} ${
                      !ctx.readOnly ? 'cursor-pointer hover:opacity-80 active:scale-95 transition-all' : ''
                    }`}
                    title={!ctx.readOnly ? '点击设置款号格子颜色（黄色/蓝色/红字）' : undefined}
                  >
                    {p.id.toUpperCase()}
                  </span>
                  <span className="absolute left-full top-1/2 -translate-y-1/2 ml-1.5 whitespace-nowrap select-none z-10">
                    <CodeSuffixEditor
                      value={ctx.codeSuffixOverrides?.[p.id] ?? ''}
                      onSave={(v) => ctx.onSaveCodeSuffix?.(p.id, v)}
                    />
                  </span>
                </span>
              </div>
            );
          })}
        </div>
      );
    },
  },
  {
    label: '尺码',
    show: () => true,
    aggregate: true, // 多款号合并展示：各款独立显示并支持编辑
    render: (p, _tpl, ctx) => {
      const ov = ctx.sizeRangeOverride ?? (p.id ? ctx.sizeRangeOverrides?.[p.id] : undefined);
      const effectiveSize = ov !== undefined ? ov : (p.sizeRange || '');
      const isOverridden = ov !== undefined && ov !== (p.sizeRange || '');
      return (
        <SizeEditor
          value={effectiveSize}
          isOverridden={isOverridden}
          onSave={(v) => ctx.onSaveSizeRange?.(p.id, v)}
          onClear={() => ctx.onClearSizeRange?.(p.id)}
        />
      );
    },
    aggregateRender: (ps, _tpl, ctx) => {
      // 单款号：直接显示尺码编辑器
      if (ps.length === 1) {
        const p = ps[0];
        const ov = ctx.sizeRangeOverrides?.[p.id];
        const effectiveSize = ov !== undefined ? ov : (p.sizeRange || '');
        const isOverridden = ov !== undefined && ov !== (p.sizeRange || '');
        return (
          <SizeEditor
            value={effectiveSize}
            isOverridden={isOverridden}
            onSave={(v) => ctx.onSaveSizeRange?.(p.id, v)}
            onClear={() => ctx.onClearSizeRange?.(p.id)}
          />
        );
      }
      // 多款号：各款独立显示「产品短名：尺码」并支持编辑（款号不再显示）
      const shortNames = computeRestockShortNames(ps, ctx.restockShortNames);
      return (
        <div className="space-y-1 text-[12px] text-ink-primary">
          {ps.map((p) => {
            const short = shortNames.get(p.id) || p.id.toUpperCase();
            const ov = ctx.sizeRangeOverrides?.[p.id];
            const effectiveSize = ov !== undefined ? ov : (p.sizeRange || '');
            const isOverridden = ov !== undefined && ov !== (p.sizeRange || '');
            const isShortOverridden = Boolean(getShortOverride(ctx.restockShortNames, p.id));
            return (
              <div key={p.id} className="flex items-center justify-center gap-1 font-mono">
                <ShortNameEditor
                  short={short}
                  isOverridden={isShortOverridden}
                  disabled={ctx.readOnly}
                  onSave={(v) => ctx.onSaveRestockShortName?.(p.id, v)}
                  onClear={() => ctx.onClearRestockShortName?.(p.id)}
                />
                <span className="text-ink-faint">：</span>
                <SizeEditor
                  value={effectiveSize}
                  isOverridden={isOverridden}
                  onSave={(v) => ctx.onSaveSizeRange?.(p.id, v)}
                  onClear={() => ctx.onClearSizeRange?.(p.id)}
                />
              </div>
            );
          })}
        </div>
      );
    },
  },
  {
    label: '售价',
    rowCls: 'bg-excel-price',
    show: () => true,
    aggregate: true, // 多款号时合并展示（每款独立可编辑）
    render: (p, tpl, ctx) => {
      const priceOv = nonEmptyOverride(ctx.priceOverride);
      const mpriceOv = nonEmptyOverride(ctx.mpriceOverride);
      const text = priceOv !== undefined ? priceOv : p.price;
      const isOverridden = priceOv !== undefined && priceOv !== (p.price ?? '');
      const mText = mpriceOv !== undefined ? mpriceOv : (p.mprice ?? '');
      const mOverridden = mpriceOv !== undefined && mpriceOv !== (p.mprice ?? '');
      return (
        <>
          <div className="text-center">
            <div className="group/price group relative inline-flex items-center justify-center">
              <PriceEditor
                value={text}
                isOverridden={isOverridden}
                placeholder={p.price ? '' : '待定价'}
                kind="price"
                onSave={(v) => ctx.onSavePrice?.(ctx.pid, v)}
                onClear={() => ctx.onClearPrice?.(ctx.pid)}
              />
              <span className="absolute left-full top-1/2 -translate-y-1/2 ml-1.5 whitespace-nowrap select-none z-20">
                <PriceSuffixEditor
                  value={ctx.priceSuffixOverride ?? ''}
                  onSave={(v) => ctx.onSavePriceSuffix?.(ctx.pid, v)}
                />
              </span>
            </div>
          </div>
          {p.priceNote && !isOverridden && <span className={`ml-1 text-[10px] ${RED}`}>{p.priceNote}</span>}
          {tpl === 'mazong' && (p.mprice || nonEmptyOverride(ctx.mpriceOverride) !== undefined || p.isCustom) && (
            <div className="mt-0.5">
              <PriceEditor
                value={mText}
                isOverridden={mOverridden}
                placeholder="马总价"
                kind="mprice"
                onSave={(v) => ctx.onSaveMprice?.(ctx.pid, v)}
                onClear={() => ctx.onClearMprice?.(ctx.pid)}
              />
            </div>
          )}
        </>
      );
    },
    aggregateRender: (ps, tpl, ctx) => {
      // 多款号：每个款号独立可编辑，当多款时附带产品短名前缀
      const shortNames = ps.length > 1 ? computeRestockShortNames(ps, ctx.restockShortNames) : new Map<string, string>();
      return (
        <>
          {ps.map((p) => {
            const short = shortNames.get(p.id);
            const isShortOverridden = Boolean(getShortOverride(ctx.restockShortNames, p.id));
            const ov = nonEmptyOverride(ctx.priceOverrides?.[p.id]);
            const text = ov !== undefined ? ov : p.price;
            const isOverridden = ov !== undefined && ov !== (p.price ?? '');
            return (
              <div key={p.id} className="text-center leading-5">
                <div className="group/price group relative inline-flex items-center justify-center gap-1">
                  {short && (
                    <ShortNameEditor
                      short={short}
                      isOverridden={isShortOverridden}
                      disabled={ctx.readOnly}
                      onSave={(v) => ctx.onSaveRestockShortName?.(p.id, v)}
                      onClear={() => ctx.onClearRestockShortName?.(p.id)}
                    />
                  )}
                  <PriceEditor
                    value={text}
                    isOverridden={isOverridden}
                    placeholder={p.price ? '' : '待定价'}
                    kind="price"
                    onSave={(v) => ctx.onSavePrice?.(p.id, v)}
                    onClear={() => ctx.onClearPrice?.(p.id)}
                  />
                  <span className="absolute left-full top-1/2 -translate-y-1/2 ml-1.5 whitespace-nowrap select-none z-20">
                    <PriceSuffixEditor
                      value={ctx.priceSuffixOverrides?.[p.id] ?? ''}
                      onSave={(v) => ctx.onSavePriceSuffix?.(p.id, v)}
                    />
                  </span>
                </div>
              </div>
            );
          })}
          {tpl === 'mazong' && ps.some((p) => p.mprice || nonEmptyOverride(ctx.mpriceOverrides?.[p.id]) !== undefined || p.isCustom) && (
            <div className="mt-1 border-t border-edge-muted" />
          )}
          {tpl === 'mazong' && ps.map((p) => {
            const short = shortNames.get(p.id);
            const isShortOverridden = Boolean(getShortOverride(ctx.restockShortNames, p.id));
            const ov = nonEmptyOverride(ctx.mpriceOverrides?.[p.id]);
            const hasM = p.mprice || ov !== undefined || p.isCustom;
            if (!hasM) return null;
            const text = ov !== undefined ? ov : (p.mprice ?? '');
            const isOverridden = ov !== undefined && ov !== (p.mprice ?? '');
            return (
              <div key={p.id} className="leading-5 text-center">
                <div className="inline-flex items-center justify-center gap-1">
                  {short && (
                    <ShortNameEditor
                      short={short}
                      isOverridden={isShortOverridden}
                      disabled={ctx.readOnly}
                      onSave={(v) => ctx.onSaveRestockShortName?.(p.id, v)}
                      onClear={() => ctx.onClearRestockShortName?.(p.id)}
                    />
                  )}
                  <PriceEditor
                    value={text}
                    isOverridden={isOverridden}
                    placeholder="马总价"
                    kind="mprice"
                    onSave={(v) => ctx.onSaveMprice?.(p.id, v)}
                    onClear={() => ctx.onClearMprice?.(p.id)}
                  />
                </div>
              </div>
            );
          })}
        </>
      );
    },
  },
  {
    label: '成本/倍率',
    show: () => true,
    aggregate: true, // 多款号时合并展示（每款独立可编辑）
    // 成本：BOM bom商品成本（BI ETL）；倍率 = 售价 / 成本，显示 1 位小数
    // 整行（cost + "/" + ratio）都可点击编辑，跟售价行 UX 一致
    render: (p, tpl, ctx) => {
      const raw = ctx.costOverride !== undefined ? ctx.costOverride : (p.bomCost ?? '');
      const text = roundCost(raw);
      const isOverridden = ctx.costOverride !== undefined && ctx.costOverride !== (p.bomCost ?? '');
      // 倍率：手动售价 override 优先（BI 没拉到价时尤其重要）；没有 override 再走 BI 价
      const priceNum = effectivePrice(ctx.priceOverride, p);
      const ratio = priceNum > 0 ? ratioOf(priceNum, raw) : '';
      const mcostText = roundCost(ctx.mcostOverride ?? '');
      const mcostRaw = ctx.mcostOverride !== undefined ? ctx.mcostOverride : '';
      const mpriceNum = effectiveMprice(ctx.mpriceOverride, p);
      const mcostRatio = (Number.isFinite(Number(mcostRaw)) && Number(mcostRaw) > 0 && mpriceNum > 0)
        ? ratioOf(mpriceNum, mcostRaw)
        : '';
      return (
        <div className="group/cost relative leading-5">
          <CostRatioRow
            text={text}
            isOverridden={isOverridden}
            ratio={ratio || '—'}
            ratioClass={ratio ? 'text-ink-primary' : 'text-ink-faint'}
            placeholder={p.bomCost ? '' : '待录成本'}
            onSave={(v) => ctx.onSaveCost?.(ctx.pid, v)}
            onClear={() => ctx.onClearCost?.(ctx.pid)}
          />
          <span className="absolute left-full top-1 whitespace-nowrap select-none z-20 ml-1.5">
            <CostSuffixEditor
              value={ctx.costSuffixOverrides?.[ctx.pid] ?? ''}
              onSave={(v) => ctx.onSaveCostSuffix?.(ctx.pid, v)}
            />
          </span>
          {tpl === 'mazong' && (
            <div className="mt-0.5">
              <CostEditor
                value={mcostText}
                isOverridden={ctx.mcostOverride !== undefined && ctx.mcostOverride !== ''}
                placeholder="马总成本"
                kind="mcost"
                onSave={(v) => ctx.onSaveMcost?.(ctx.pid, v)}
                onClear={() => ctx.onClearMcost?.(ctx.pid)}
              />
              <span className="ml-1 text-ink-faint">/</span>
              <span className={mcostRatio ? 'text-ink-primary' : 'text-ink-faint'}>{mcostRatio || '—'}</span>
            </div>
          )}
        </div>
      );
    },
    aggregateRender: (ps, tpl, ctx) => {
      const shortNames = ps.length > 1 ? computeRestockShortNames(ps, ctx.restockShortNames) : new Map<string, string>();
      return (
        <>
          {ps.map((p) => {
            const short = shortNames.get(p.id);
            const isShortOverridden = Boolean(getShortOverride(ctx.restockShortNames, p.id));
            const raw = ctx.costOverrides?.[p.id];
            const rawVal = raw !== undefined ? raw : (p.bomCost ?? '');
            const text = roundCost(rawVal);
            const isOverridden = raw !== undefined && raw !== (p.bomCost ?? '');
            // 倍率：手动售价 override 优先；BI 未拉价时尤其关键
            const priceNum = effectivePrice(ctx.priceOverrides?.[p.id], p);
            const ratio = priceNum > 0 ? ratioOf(priceNum, rawVal) : '';
            return (
              <div key={p.id} className="group/cost relative leading-5">
                <CostRatioRow
                  prefix={short ? (
                    <ShortNameEditor
                      short={short}
                      isOverridden={isShortOverridden}
                      disabled={ctx.readOnly}
                      onSave={(v) => ctx.onSaveRestockShortName?.(p.id, v)}
                      onClear={() => ctx.onClearRestockShortName?.(p.id)}
                    />
                  ) : undefined}
                  text={text}
                  isOverridden={isOverridden}
                  ratio={ratio || '—'}
                  ratioClass={ratio ? 'text-ink-primary' : 'text-ink-faint'}
                  placeholder={p.bomCost ? '' : '待录成本'}
                  onSave={(v) => ctx.onSaveCost?.(p.id, v)}
                  onClear={() => ctx.onClearCost?.(p.id)}
                />
                <span className="absolute left-full top-0 whitespace-nowrap select-none z-20 ml-1.5">
                  <CostSuffixEditor
                    value={ctx.costSuffixOverrides?.[p.id] ?? ''}
                    onSave={(v) => ctx.onSaveCostSuffix?.(p.id, v)}
                  />
                </span>
              </div>
            );
          })}
          {tpl === 'mazong' && ps.some((p) => p.mprice || ctx.mcostOverrides?.[p.id] !== undefined) && (
            <div className="mt-1 border-t border-edge-muted" />
          )}
          {tpl === 'mazong' && ps.map((p) => {
            const short = shortNames.get(p.id);
            const isShortOverridden = Boolean(getShortOverride(ctx.restockShortNames, p.id));
            const ov = ctx.mcostOverrides?.[p.id];
            const mpriceOv = nonEmptyOverride(ctx.mpriceOverrides?.[p.id]);
            const hasM = p.mprice || ov !== undefined || mpriceOv !== undefined;
            if (!hasM) return null;
            const text = roundCost(ov !== undefined ? ov : '');
            const isOverridden = ov !== undefined && ov !== '';
            const mpriceNum = effectiveMprice(mpriceOv, p);
            const ratio = (ov !== undefined && Number(ov) > 0 && mpriceNum > 0) ? ratioOf(mpriceNum, ov) : '';
            return (
              <div key={p.id} className="leading-5">
                <div className="flex items-center justify-center gap-1">
                  {short && (
                    <ShortNameEditor
                      short={short}
                      isOverridden={isShortOverridden}
                      disabled={ctx.readOnly}
                      onSave={(v) => ctx.onSaveRestockShortName?.(p.id, v)}
                      onClear={() => ctx.onClearRestockShortName?.(p.id)}
                    />
                  )}
                  <CostEditor
                    value={text}
                    isOverridden={isOverridden}
                    placeholder="马总成本"
                    kind="mcost"
                    onSave={(v) => ctx.onSaveMcost?.(p.id, v)}
                    onClear={() => ctx.onClearMcost?.(p.id)}
                  />
                  <span className="text-ink-faint">/</span>
                  <span className={ratio ? 'text-ink-primary' : 'text-ink-faint'}>{ratio || '—'}</span>
                </div>
              </div>
            );
          })}
        </>
      );
    },
  },
  {
    label: '库存情况（主仓）',
    show: () => true,
    aggregate: true,
    render: (p, _tpl, ctx) => {
      const ov = ctx.stockOverrides?.[p.id];
      if (ov !== undefined || p.isCustom) {
        return (
          <EditableTextCell
            value={ov ?? ''}
            isOverridden={ov !== undefined}
            onSave={(v) => ctx.onSaveStock?.(p.id, v)}
            onClear={() => ctx.onClearStock?.(p.id)}
            placeholder="点击录入库存"
            textClassName="text-[11px] leading-5 text-ink-primary"
            className="w-full min-h-[28px]"
            disabled={ctx.readOnly}
            title="编辑库存情况（主仓）"
          />
        );
      }
      return renderStockForProduct(p, undefined, undefined, undefined, sellableOpts(ctx, p.id));
    },
    aggregateRender: (ps, _tpl, ctx) => {
      // 颜色行里勾掉的颜色，对应库存也隐藏（没设颜色 override 时显示全部）
      const visibleColors = ctx.colorOverride ? splitColorText(ctx.colorOverride) : undefined;
      const stockNode = (p: Product, short?: string, shortNode?: ReactNode): ReactNode => {
        const ov = ctx.stockOverrides?.[p.id];
        if (ov !== undefined || p.isCustom) {
          return (
            <div className="flex w-full items-start justify-center gap-1">
              {shortNode}
              <EditableTextCell
                value={ov ?? ''}
                isOverridden={ov !== undefined}
                onSave={(v) => ctx.onSaveStock?.(p.id, v)}
                onClear={() => ctx.onClearStock?.(p.id)}
                placeholder="点击录入库存"
                textClassName="text-[11px] leading-5 text-ink-primary"
                className="min-w-0 flex-1"
                disabled={ctx.readOnly}
                title="编辑库存情况（主仓）"
              />
            </div>
          );
        }
        return (
          <EditableTextCell
            value=""
            display={renderStockForProduct(p, short, shortNode, visibleColors, sellableOpts(ctx, p.id))}
            onSave={(v) => ctx.onSaveStock?.(p.id, v)}
            textClassName=""
            className="w-full"
            clickToEdit={false}
            disabled={ctx.readOnly}
            title="手动编辑库存情况（主仓）"
          />
        );
      };
      if (ps.length === 1) return stockNode(ps[0]);
      const shortNames = computeRestockShortNames(ps, ctx.restockShortNames);
      return (
        <div className="w-full text-center text-ink-primary leading-5 space-y-1">
          {ps.map((p) => {
            const short = shortNames.get(p.id);
            const isShortOverridden = Boolean(getShortOverride(ctx.restockShortNames, p.id));
            const shortNode = short ? (
              <ShortNameEditor
                short={short}
                isOverridden={isShortOverridden}
                disabled={ctx.readOnly}
                onSave={(v) => ctx.onSaveRestockShortName?.(p.id, v)}
                onClear={() => ctx.onClearRestockShortName?.(p.id)}
              />
            ) : null;
            return <div key={p.id}>{stockNode(p, short, shortNode)}</div>;
          })}
        </div>
      );
    },
  },
  {
    label: '翻单周期（下单日开始计算）',
    labelCls: BLUE,
    show: (t) => t !== 'talent',
    aggregate: true,
    render: (p) => <div className={`${RED} text-[12.5px] font-bold w-full leading-snug whitespace-pre-line`}>{p.restock}</div>,
    aggregateRender: (ps, _tpl, ctx) => {
      // 自定义款（领猫/BI 里没有的款）：服务端查不到翻单数据，直接格子内手填
      if (ps.every((p) => p.isCustom)) {
        return (
          <div className="w-full space-y-0.5">
            {ps.map((p) => (
              <EditableTextCell
                key={p.id}
                value={ctx.restockOverrides?.[p.id] ?? p.restock ?? ''}
                isOverridden={ctx.restockOverrides?.[p.id] !== undefined}
                onSave={(v) => ctx.onSaveRestockOverride?.(p.id, v)}
                onClear={() => ctx.onClearRestockOverride?.(p.id)}
                placeholder="点击录入翻单周期"
                textClassName={`${RED} text-[12.5px] font-bold w-full leading-snug [word-break:keep-all]`}
                className="w-full min-h-[28px]"
                disabled={ctx.readOnly}
                title="编辑翻单周期"
              />
            ))}
          </div>
        );
      }
      const pids = ps.map((p) => p.id);
      const restockOverrides = ctx.restockOverrides || {};
      const shortNames = computeRestockShortNames(ps, ctx.restockShortNames);
      // 套装坑位（一个坑位挂多个款号）：针织裤和开衫收到的是同一批「颜色 件数 天数」记录，
      // 每个款号各回一份，加上商品前缀就变成成倍重复行。所以套装按整行去重，只显示颜色 + 翻单信息。
      const suitMode = ps.length > 1;
      let visibleRows: { pid: string; text: string }[];
      if (suitMode) {
        visibleRows = suitRestockLines(ps, restockOverrides).map((text, i) => ({ pid: `suit-${i}`, text }));
      } else {
        const p = ps[0];
        const raw = restockOverrides[p.id] ?? p.restock ?? '';
        const short = shortNames.get(p.id);
        let text = raw && short
          ? raw.split('\n').map((line) => (line.trim() ? `${short} ${line}` : line)).join('\n')
          : raw;
        // 行内去重：上游回传的文案可能同一色出现两行（如 SKC 重复），显示时合并
        if (text) {
          const seen = new Set<string>();
          text = text.split('\n').filter((line) => {
            if (!line.trim()) return true;
            if (seen.has(line)) return false;
            seen.add(line);
            return true;
          }).join('\n');
        }
        visibleRows = text ? [{ pid: p.id, text }] : [];
      }
      const hasAnyContent = visibleRows.length > 0;
      return (
        <div
          className="group relative w-full min-h-[28px] flex items-center justify-center text-center cursor-pointer"
          onClick={() => ctx.onPickRestock?.(ctx.lookId)}
          title={hasAnyContent ? `编辑翻单（${pids.map((p) => p.toUpperCase()).join('、')}）` : `查询翻单（${pids.map((p) => p.toUpperCase()).join('、')}）`}
        >
          <div className={`${RED} leading-5 w-full text-center`}>
            {hasAnyContent ? visibleRows.map(({ pid, text }) => {
              const lines = text.split('\n');
              return (
                <div key={pid} className="text-[12.5px] font-bold mb-1 last:mb-0 text-center">
                  {lines.map((line, lineIdx) => {
                    if (!line.trim()) return <div key={lineIdx} className="h-4" />;
                    let matchedPid: string | null = null;
                    let matchedShort: string = '';
                    if (!suitMode) {
                      for (const p of ps) {
                        const s = shortNames.get(p.id);
                        if (s && line.startsWith(s)) {
                          if (s.length > matchedShort.length) {
                            matchedShort = s;
                            matchedPid = p.id;
                          }
                        }
                      }
                    }
                    if (matchedPid && matchedShort) {
                      const rest = line.slice(matchedShort.length).trim();
                      const tokens = rest ? rest.split(/\s+/) : [];
                      const isShortOverridden = Boolean(getShortOverride(ctx.restockShortNames, matchedPid));
                      return (
                        <div key={lineIdx} className="text-[12.5px] font-bold leading-snug mb-1 last:mb-0 text-center [word-break:keep-all]">
                          <span className="inline-block align-baseline mr-1">
                            <ShortNameEditor
                              short={matchedShort}
                              isOverridden={isShortOverridden}
                              disabled={ctx.readOnly}
                              onSave={(v) => ctx.onSaveRestockShortName?.(matchedPid!, v)}
                              onClear={() => ctx.onClearRestockShortName?.(matchedPid!)}
                              className="text-action-danger-fg"
                              textClassName={`text-[12.5px] font-bold ${isShortOverridden ? 'text-stage-return-fg' : 'text-action-danger-fg'}`}
                            />
                          </span>
                          {tokens.map((tok, ti) => (
                            <span key={ti} className="inline-block whitespace-nowrap mx-0.5 align-baseline">
                              {tok}
                            </span>
                          ))}
                        </div>
                      );
                    }
                    const tokens = line.trim().split(/\s+/);
                    return (
                      <div key={lineIdx} className="text-[12.5px] font-bold leading-snug mb-1 last:mb-0 text-center [word-break:keep-all]">
                        {tokens.map((tok, ti) => (
                          <span key={ti} className="inline-block whitespace-nowrap mx-0.5 align-baseline">
                            {tok}
                          </span>
                        ))}
                      </div>
                    );
                  })}
                </div>
              );
            }) : (
              <div className="text-[11px] leading-5 whitespace-pre-line text-ink-faint min-h-[20px] text-center" />
            )}
          </div>
          <div className="tray-cell-action absolute inset-y-0 right-0 z-10 flex items-center gap-0.5 pr-1 print:hidden opacity-0 transition-opacity group-hover/cell:opacity-100 group-hover:opacity-100">
            <button
              onClick={(e) => {
                e.stopPropagation();
                ctx.onPickRestock?.(ctx.lookId);
              }}
              className="rounded-md p-1.5 text-ink-faint hover:bg-surface-subtle hover:text-ink-primary transition-colors"
              title={hasAnyContent ? `编辑翻单（${pids.map((p) => p.toUpperCase()).join('、')}）` : `查询翻单（${pids.map((p) => p.toUpperCase()).join('、')}）`}
            >
              {hasAnyContent ? <Pencil size={12} /> : <Search size={12} />}
            </button>
          </div>
        </div>
      );
    },
  },
  {
    label: '面料情况',
    labelCls: BLUE,
    show: (t) => t !== 'talent',
    aggregate: true,
    render: (p, _t, ctx) => {
      // 单 pid 兜底（理论上不会再走到，因为面料情况已 aggregate）
      const allItems = (ctx.noRestockItems || []).filter((it) => it.pid.toLowerCase() === ctx.pid.toLowerCase());
      const hasRealFabric = Boolean(
        (ctx.fabricOverride ?? '').trim() || (!isFabricNoise(p.fabric) && (p.fabric ?? '').trim()),
      );
      const items = effectiveNoRestockItems(allItems, hasRealFabric);
      const noRestockLines = items.map((it) => {
        const c = (it.color || '').trim();
        if (!c || c === '-') return '无面料不翻单';
        return `${c}无面料不翻单`;
      });
      let base = '';
      if (ctx.fabricOverride !== undefined) {
        base = ctx.fabricOverride;
      } else {
        base = isFabricNoise(p.fabric) ? '' : (p.fabric ?? '');
        const note = (ctx.fabricNotes || {})[ctx.pid];
        if (note) base = [base, note].filter(Boolean).join('\n');
      }
      base = cleanFabricText(base);
      if (noRestockLines.length > 0) {
        const currentLines = base ? base.split('\n') : [];
        for (const nr of noRestockLines) {
          const nrColor = nr.replace(/无面料.*$/, '');
          const alreadyHas = currentLines.some((l) => {
            const trimmed = l.trim();
            if (trimmed === nr || trimmed.includes(nr) || nr.includes(trimmed)) return true;
            if (nrColor && trimmed.includes(nrColor) && trimmed.includes('无面料')) return true;
            if (!nrColor && trimmed.includes('无面料')) return true;
            return false;
          });
          if (!alreadyHas) {
            currentLines.push(nr);
          }
        }
        base = currentLines.join('\n');
      }
      // 手动隐藏的面料行同样不再显示（与 aggregateRender / 导出同一口径）
      const text = cleanFabricText(applyHiddenFabricLines(base, ctx.fabricHiddenLines?.[ctx.pid]));
      return (
        <div className={`${BLUE} w-full leading-4 whitespace-pre-line`}>{text || <span className="text-ink-faint">—</span>}</div>
      );
    },
    aggregateRender: (ps, _tpl, ctx) => {
      // 自定义款（领猫/BI 里没有的款）：面料查询查不到，直接格子内手填
      if (ps.every((p) => p.isCustom)) {
        return (
          <div className="w-full space-y-0.5">
            {ps.map((p) => {
              const ov = ctx.fabricOverrides?.[p.id];
              return (
                <EditableTextCell
                  key={p.id}
                  value={ov !== undefined ? ov : (p.fabric ?? '')}
                  isOverridden={ov !== undefined}
                  onSave={(v) => ctx.onSaveFabricOverride?.(p.id, v)}
                  onClear={() => ctx.onClearFabricOverride?.(p.id)}
                  placeholder="点击录入面料情况"
                  textClassName={`${BLUE} w-full leading-4`}
                  className="w-full min-h-[28px]"
                  disabled={ctx.readOnly}
                  title="编辑面料情况"
                />
              );
            })}
          </div>
        );
      }
      // 一格内按 pid 堆叠；每个 pid 的文本/注脚/清除按钮独立；只有一个放大镜（一次性搜所有 pid）
      const pids = ps.map((p) => p.id);
      const fabricOverrides = ctx.fabricOverrides || {};
      const fabricNotes = ctx.fabricNotes || {};
      const fabricHidden = ctx.fabricHiddenLines || {};
      const noRestockItems = ctx.noRestockItems || [];
      const rows = ps.map((p) => {
        const pid = p.id;
        const allItems = noRestockItems.filter((it) => it.pid.toLowerCase() === pid.toLowerCase());
        const hasRealFabric = Boolean(
          (fabricOverrides[pid] ?? '').trim() || (!isFabricNoise(p.fabric) && (p.fabric ?? '').trim()),
        );
        const items = effectiveNoRestockItems(allItems, hasRealFabric);
        const noRestockLines = items.map((it) => {
          const c = (it.color || '').trim();
          if (!c || c === '-') return '无面料不翻单';
          return `${c}无面料不翻单`;
        });
        const hasNoRestock = noRestockLines.length > 0;
        let base = '';
        let note = '';
        if (fabricOverrides[pid] !== undefined) {
          base = fabricOverrides[pid];
        } else {
          // BI 自带面料里只写「羊毛/棉」这种材质词时视为噪音，不展示
          base = isFabricNoise(p.fabric) ? '' : (p.fabric ?? '');
        }
        base = cleanFabricText(base);
        if (hasNoRestock) {
          const currentLines = base ? base.split('\n') : [];
          for (const nr of noRestockLines) {
            const nrColor = nr.replace(/无面料.*$/, '');
            const alreadyHas = currentLines.some((l) => {
              const trimmed = l.trim();
              if (trimmed === nr || trimmed.includes(nr) || nr.includes(trimmed)) return true;
              if (nrColor && trimmed.includes(nrColor) && trimmed.includes('无面料')) return true;
              if (!nrColor && trimmed.includes('无面料')) return true;
              return false;
            });
            if (!alreadyHas) {
              currentLines.push(nr);
            }
          }
          base = currentLines.join('\n');
        }
        // 手动隐藏的面料行（比如 0 米的颜色）不再显示，导出走 fabricCellText 同一口径
        const hiddenCount = (fabricHidden[pid] || []).length;
        base = applyHiddenFabricLines(base, fabricHidden[pid]);
        note = fabricNotes[pid] || '';
        const hasNote = note.trim().length > 0;
        const text = hasNote ? `${base}\n※ ${note}` : base;
        return { pid, text, base, note, hasNote, hiddenCount, hasNoRestock: hasNoRestock || base.includes('无面料') };
      });
      // 同一坑位内跨款号去重：若多款号共用相同面料，已展示过的面料行不再重复展示；
      // 同时同一坑位内同一颜色的「无面料不翻单」只展示一次，不重复展示
      const seenFabricLines = new Set<string>();
      const seenNoRestockColors = new Set<string>();
      const dedupedRows = rows.map((r) => {
        if (!r.base) return r;
        const filteredLines = r.base
          .split('\n')
          .filter((line) => {
            const trimmed = line.trim();
            if (!trimmed) return false;
            if (seenFabricLines.has(trimmed)) return false;
            if (trimmed.includes('无面料')) {
              const colorPrefix = trimmed.replace(/无面料.*$/, '');
              if (colorPrefix && seenNoRestockColors.has(colorPrefix)) return false;
              if (colorPrefix) seenNoRestockColors.add(colorPrefix);
              else if (seenNoRestockColors.has('__ALL__')) return false;
              else seenNoRestockColors.add('__ALL__');
            }
            seenFabricLines.add(trimmed);
            return true;
          });
        const newBase = filteredLines.join('\n');
        const newText = r.hasNote ? (newBase ? `${newBase}\n※ ${r.note}` : `※ ${r.note}`) : newBase;
        return {
          ...r,
          base: newBase,
          text: newText,
        };
      });
      // 商品名称里只勾了部分色号：面料行也只留勾上的颜色（与其他字段同一份颜色筛选）
      const fabricVisibleColors = ctx.colorOverride ? splitColorText(ctx.colorOverride) : undefined;
      const coloredRows = fabricVisibleColors && fabricVisibleColors.length > 0
        ? dedupedRows.map((r) => {
            const prod = ps.find((x) => x.id === r.pid);
            const known = [...(prod?.colors || []), ...(ctx.sampleColorsByPid?.[r.pid] || [])];
            const skus = ctx.skcsByCode?.[r.pid.toLowerCase()] || ctx.skcsByCode?.[r.pid] || [];
            const base = filterFabricTextByColors(r.base, fabricVisibleColors, known, skus);
            const text = r.hasNote ? (base ? `${base}\n※ ${r.note}` : `※ ${r.note}`) : base;
            return { ...r, base, text };
          })
        : dedupedRows;
      // 整行都被隐藏、又没注脚时本来会整条消失，连「恢复」都没得点；所以有隐藏的行要留着
      const visibleRows = coloredRows.filter((r) => r.text || r.hiddenCount > 0);
      const hasAnyContent = visibleRows.length > 0;
      // 当前还显示着的「0 米」行：一键隐藏按钮用（一次写完，不会像逐个 upd 那样互相覆盖）
      const zeroLines = visibleRows.flatMap((r) =>
        r.base
          .split('\n')
          .filter((line) => line.trim() && isZeroFabricLine(line))
          .map((line) => ({ pid: r.pid, line })),
      );
      return (
        <div
          className="group relative w-full min-h-[28px] flex flex-col items-center justify-center text-center cursor-pointer"
          onClick={() => ctx.onPickFabric?.(ctx.pid)}
          title={hasAnyContent ? `编辑面料（${pids.map((p) => p.toUpperCase()).join('、')}）` : `查询面料（${pids.map((p) => p.toUpperCase()).join('、')}）`}
        >
          <div className="w-full text-center space-y-0.5">
            {hasAnyContent ? visibleRows.map(({ pid, base, hasNote, note, hiddenCount }) => (
              <div key={pid} className="group/row w-full text-center">
                {base && (
                  <div className="w-full text-center">
                    {base.split('\n').map((line, li) => {
                      const isNoFabricLine = line.includes('无面料');
                      return (
                        <div
                          key={li}
                          className={`group/line relative flex w-full items-center justify-center text-[13px] leading-5 font-normal ${isNoFabricLine ? RED : BLUE}`}
                        >
                          <span>{line}</span>
                          {/* 手动隐藏单行（0 米的颜色最常见）：只在这一行悬停时出现在左侧，不挤压文字 */}
                          {ctx.onHideFabricLine && (
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                ctx.onHideFabricLine?.(pid, line);
                              }}
                              className="absolute left-0 top-1/2 -translate-y-1/2 rounded px-1 text-[10px] font-normal text-ink-faint opacity-0 transition-opacity hover:bg-action-danger/10 hover:text-action-danger-fg group-hover/line:opacity-100 print:hidden"
                              title={`隐藏这一行：「${line}」（款式/库存变化后会自动重新出现）`}
                            >
                              ✕
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
                {hasNote ? (
                  <div
                    onClick={(e) => {
                      e.stopPropagation();
                      const v = window.prompt(`编辑款号 ${pid.toUpperCase()} 的面料注脚（留空删除）`, note);
                      if (v === null) return;
                      const trimmed = v.trim();
                      if (!trimmed) ctx.onClearFabricNote?.(pid);
                      else ctx.onSaveFabricNote?.(pid, trimmed);
                    }}
                    className="group/note mt-0.5 inline-flex items-center justify-center cursor-text whitespace-pre-line rounded italic text-[11px] text-ink-muted hover:bg-surface-subtle hover:text-ink-primary px-1 text-center"
                    title="点击编辑 / 留空删除"
                  >
                    <span>※ {note}</span>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        ctx.onClearFabricNote?.(pid);
                      }}
                      className="ml-1 hidden rounded px-1 text-[10px] text-ink-faint hover:bg-action-danger/10 hover:text-action-danger-fg group-hover/note:inline"
                      title="删除注脚"
                    >
                      ✕
                    </button>
                  </div>
                ) : (
                  ctx.onSaveFabricNote && (
                    <div className="mt-0.5 flex items-center justify-center print:hidden">
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          const v = window.prompt(`为款号 ${pid.toUpperCase()} 添加面料注脚`, '');
                          if (v == null) return;
                          const trimmed = v.trim();
                          if (!trimmed) return;
                          ctx.onSaveFabricNote?.(pid, trimmed);
                        }}
                        className="hidden group-hover/cell:inline-flex group-hover/row:inline-flex items-center justify-center rounded px-1.5 py-0.5 text-[10.5px] font-medium text-ink-secondary bg-surface-card/90 hover:bg-surface-card hover:text-ink-primary border border-dashed border-edge-strong shadow-2xs transition-colors cursor-pointer"
                        title={visibleRows.length > 1 ? `为款号 ${pid.toUpperCase()} 添加面料注脚` : '添加面料注脚'}
                      >
                        ＋注脚
                      </button>
                    </div>
                  )
                )}
                {/* 有隐藏行时留一个恢复入口：否则隐藏完就再也找不回来了 */}
                {hiddenCount > 0 && ctx.onRestoreFabricLines && (
                  <div className="mt-0.5 flex items-center justify-center print:hidden">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        ctx.onRestoreFabricLines?.(pid);
                      }}
                      className="rounded px-1.5 py-0.5 text-[10.5px] text-ink-faint hover:bg-surface-subtle hover:text-ink-primary transition-colors"
                      title={`把款号 ${pid.toUpperCase()} 手动隐藏的 ${hiddenCount} 行面料放回来`}
                    >
                      已隐藏 {hiddenCount} 条 · 恢复
                    </button>
                  </div>
                )}
              </div>
            )) : (
              <div className={`${BLUE} w-full text-[11px] leading-5 whitespace-pre-line text-ink-faint min-h-[20px] text-center`} />
            )}
          </div>
          <div className="tray-cell-action absolute inset-y-0 right-0 z-10 flex items-center gap-0.5 pr-1 print:hidden opacity-0 transition-opacity group-hover/cell:opacity-100 group-hover:opacity-100">
            {zeroLines.length > 0 && ctx.onHideFabricLines && (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  ctx.onHideFabricLines?.(zeroLines);
                }}
                className="rounded-md px-1 py-0.5 text-[10px] font-semibold text-ink-faint hover:bg-surface-subtle hover:text-ink-primary transition-colors"
                title={`隐藏 ${zeroLines.length} 条「0 米」面料记录（库存有货后自动出现）`}
              >
                <span className="inline-flex items-center gap-0.5">
                  <EyeOff size={11} />
                  0米
                </span>
              </button>
            )}
            {hasAnyContent && ctx.onClearFabricAll && (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  // 必须一次写完：pids.forEach + upd 每次都是同一份 tray 快照，后一次会把前一次盖掉
                  ctx.onClearFabricAll?.(pids);
                }}
                className="rounded-md p-1.5 text-ink-faint hover:bg-action-danger/10 hover:text-action-danger-fg transition-colors"
                title={`隐藏整个坑位的面料信息（${pids.map((p) => p.toUpperCase()).join('、')}）`}
              >
                <X size={12} />
              </button>
            )}
            <button
              onClick={(e) => {
                e.stopPropagation();
                ctx.onPickFabric?.(ctx.pid);
              }}
              className="rounded-md p-1.5 text-ink-faint hover:bg-surface-subtle hover:text-ink-primary transition-colors"
              title={hasAnyContent ? `编辑面料（${pids.map((p) => p.toUpperCase()).join('、')}）` : `查询面料（${pids.map((p) => p.toUpperCase()).join('、')}）`}
            >
              {hasAnyContent ? <Pencil size={12} /> : <Search size={12} />}
            </button>
          </div>
        </div>
      );
    },
  },
  {
    label: '直播当天销量',
    labelCls: 'text-action-primary',
    show: (t) => t !== 'talent',
    aggregate: true,
    aggregateRender: (ps, _tpl, ctx) => {
      // 未播完（future / today）显示占位符
      if (!ctx.pastDate) {
        return <span className="text-ink-faint text-[12px]" title="直播尚未结束，播完后次日自动统计当天销量">—</span>;
      }
      const total = ps.reduce((sum, p) => sum + ((ctx.salesByPid?.daily || {})[p.id] || 0), 0);
      if (total === 0) return <span className="text-ink-muted text-[12px]">0 件</span>;
      return (
        <span className="text-action-primary" title={`直播当天 (${ctx.pastDate}) 销量`}>
          <strong className="font-semibold">{total}</strong> 件
        </span>
      );
    },
    render: (p, _t, ctx) => {
      if (!ctx.pastDate) {
        return <span className="text-ink-faint text-[12px]">—</span>;
      }
      const qty = (ctx.salesByPid?.daily || {})[p.id] || 0;
      if (qty === 0) return <span className="text-ink-muted text-[12px]">0 件</span>;
      return <span className="text-action-primary"><strong className="font-semibold">{qty}</strong> 件</span>;
    },
  },
  {
    label: '累计销量',
    labelCls: 'text-ink-secondary',
    show: (t) => t !== 'talent',
    aggregate: true,
    aggregateRender: (ps, _tpl, ctx) => {
      if (!ctx.pastDate) {
        return <span className="text-ink-faint text-[12px]" title="直播尚未结束，播完后自动统计累计销量">—</span>;
      }
      const total = ps.reduce((sum, p) => sum + ((ctx.salesByPid?.cumulative || {})[p.id] || 0), 0);
      if (total === 0) return <span className="text-ink-muted text-[12px]">0 件</span>;
      return (
        <span className="text-ink-secondary" title="累计总销量（款级，来自 BI 宽表）">
          <strong className="font-semibold">{total}</strong> 件
        </span>
      );
    },
    render: (p, _t, ctx) => {
      if (!ctx.pastDate) {
        return <span className="text-ink-faint text-[12px]">—</span>;
      }
      const qty = (ctx.salesByPid?.cumulative || {})[p.id] || 0;
      if (qty === 0) return <span className="text-ink-muted text-[12px]">0 件</span>;
      return <span className="text-ink-secondary"><strong className="font-semibold">{qty}</strong> 件</span>;
    },
  },
];

// ── 删除款号弹窗：允许用户选择并删除坑位中的单个或多个款号 ──
function DeletePidDialog({
  target,
  tray,
  fullByIdWithSize,
  onClose,
  onRemoveSingle,
  onRemoveMultiple,
  onDeleteLook,
}: {
  target: { sectionId: string; lookId: string; lookIdx: number };
  tray: Tray;
  fullByIdWithSize: (id: string) => Product;
  onClose: () => void;
  onRemoveSingle: (sectionId: string, lookId: string, pid: string) => void;
  onRemoveMultiple: (sectionId: string, lookId: string, pids: string[]) => void;
  onDeleteLook: (sectionId: string, lookId: string) => void;
}) {
  const section = tray.sections.find((x) => x.id === target.sectionId);
  const look = section?.looks.find((y) => y.id === target.lookId);
  const [selectedPids, setSelectedPids] = useState<string[]>([]);

  if (!section || !look) return null;

  const handleToggleSelect = (pid: string) => {
    setSelectedPids((prev) =>
      prev.includes(pid) ? prev.filter((p) => p !== pid) : [...prev, pid]
    );
  };

  const handleToggleAll = () => {
    if (selectedPids.length === look.pids.length) {
      setSelectedPids([]);
    } else {
      setSelectedPids([...look.pids]);
    }
  };

  const handleDeleteSingle = (pid: string) => {
    if (look.pids.length <= 1) {
      toast.error('当前坑位仅剩 1 个款号，坑位至少保留 1 款；如需清空请直接「删除坑位」');
      return;
    }
    onRemoveSingle(target.sectionId, target.lookId, pid);
    setSelectedPids((prev) => prev.filter((p) => p !== pid));
  };

  const handleBatchDelete = () => {
    if (selectedPids.length === 0) return;
    if (selectedPids.length === look.pids.length) {
      if (window.confirm('您勾选了当前坑位的所有款号，继续将直接删除整个坑位。是否确认？')) {
        onDeleteLook(target.sectionId, target.lookId);
        onClose();
      }
      return;
    }
    onRemoveMultiple(target.sectionId, target.lookId, selectedPids);
    setSelectedPids([]);
  };

  const handleDeleteEntireLook = () => {
    if (window.confirm('确定要删除整个坑位吗？')) {
      onDeleteLook(target.sectionId, target.lookId);
      onClose();
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 backdrop-blur-[1px]" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="删除款号"
        className="delete-pid-dialog relative w-[min(540px,96vw)] max-h-[85vh] flex flex-col rounded-lg border border-edge bg-surface-card shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 标题栏 */}
        <div className="flex items-center justify-between border-b border-edge px-5 py-3.5">
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-[14px] font-bold text-ink-primary">删除款号</h3>
              <span className="rounded bg-surface-subtle px-2 py-0.5 text-[11px] font-medium text-ink-muted">
                坑位 {target.lookIdx + 1}
              </span>
              <span className="text-[11px] text-ink-faint">
                {section.label} · 共 {look.pids.length} 款
              </span>
            </div>
            <p className="mt-1 text-[11px] text-ink-muted">
              选择需要从该坑位中移除的款号（支持单款直接移除或勾选批量删除）
            </p>
          </div>
          <button
            onClick={onClose}
            aria-label="关闭"
            className="rounded-md p-1.5 text-ink-muted hover:bg-surface-subtle hover:text-ink-primary transition-colors"
          >
            <X size={15} />
          </button>
        </div>

        {/* 款号列表 */}
        <div className="flex-1 overflow-y-auto p-4 space-y-2.5 max-h-[50vh]">
          {look.pids.length <= 1 && (
            <div className="rounded-md border border-amber-500/20 bg-amber-500/10 p-3 text-[11.5px] text-amber-700 dark:text-amber-400">
              💡 当前坑位仅剩 1 个款号。根据货盘规则，每个坑位必须至少保留 1 款；如不需要此坑位，请直接点击下方「删除整个坑位」。
            </div>
          )}
          {look.pids.map((pid) => {
            const p = fullByIdWithSize(pid);
            const isSelected = selectedPids.includes(pid);
            const isCover = getCoverPid(look) === pid;
            return (
              <div
                key={pid}
                onClick={() => handleToggleSelect(pid)}
                className={`group flex items-center gap-3 rounded-lg border p-2.5 transition-colors cursor-pointer ${
                  isSelected
                    ? 'border-action-danger/50 bg-action-danger/5'
                    : 'border-edge bg-surface-base hover:border-edge-strong'
                }`}
              >
                <input
                  type="checkbox"
                  checked={isSelected}
                  onChange={() => {}}
                  className="h-4 w-4 rounded border-edge text-action-danger focus:ring-action-danger cursor-pointer"
                />
                <SafeImg
                  src={p.img}
                  alt={p.name}
                  pid={pid}
                  fallbackText="无图"
                  className="h-14 w-12 flex-shrink-0 rounded object-cover border border-edge bg-surface-muted"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[13px] font-bold text-ink-primary">
                      {pid.toUpperCase()}
                    </span>
                    {isCover && (
                      <span className="rounded bg-action-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-action-primary">
                        当前主图
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 truncate text-[12px] text-ink-secondary" title={p.name}>
                    {p.name || '未命名商品'}
                  </div>
                  <div className="mt-0.5 truncate text-[11px] text-ink-muted" title={p.colors?.join(' / ') || ''}>
                    {p.colors?.join(' / ') || '无颜色属性'}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleDeleteSingle(pid);
                  }}
                  disabled={look.pids.length <= 1}
                  className={`flex items-center gap-1 rounded-md px-2.5 py-1.5 text-[11px] font-medium transition-colors ${
                    look.pids.length <= 1
                      ? 'cursor-not-allowed opacity-40 text-ink-faint border border-edge'
                      : 'border border-action-danger/30 bg-action-danger/5 text-action-danger hover:bg-action-danger hover:text-white'
                  }`}
                  title={look.pids.length <= 1 ? '坑位至少保留 1 款' : '从坑位移除此款号'}
                >
                  <Trash2 size={12} />
                  移除
                </button>
              </div>
            );
          })}
        </div>

        {/* 底部操作栏 */}
        <div className="flex items-center justify-between border-t border-edge bg-surface-card px-5 py-3">
          <div className="flex items-center gap-3">
            {look.pids.length > 1 && (
              <>
                <button
                  type="button"
                  onClick={handleToggleAll}
                  className="text-[11.5px] font-medium text-ink-muted hover:text-ink-primary underline underline-offset-2"
                >
                  {selectedPids.length === look.pids.length ? '取消全选' : '全选'}
                </button>
                <span className="text-[11.5px] text-ink-faint">
                  已选 {selectedPids.length} / {look.pids.length} 款
                </span>
              </>
            )}
          </div>
          <div className="flex items-center gap-2">
            {selectedPids.length > 0 && (
              <button
                type="button"
                onClick={handleBatchDelete}
                className="flex items-center gap-1.5 rounded-md bg-action-danger px-3 py-1.5 text-[12px] font-medium text-white hover:bg-action-danger-hover shadow-sm"
              >
                <Trash2 size={12} />
                删除选中款号 ({selectedPids.length})
              </button>
            )}
            {look.pids.length <= 1 && (
              <button
                type="button"
                onClick={handleDeleteEntireLook}
                className="flex items-center gap-1.5 rounded-md border border-action-danger/40 bg-action-danger/10 px-3 py-1.5 text-[12px] font-medium text-action-danger hover:bg-action-danger hover:text-white transition-colors"
              >
                <Trash2 size={12} />
                删除整个坑位
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-edge-strong px-4 py-1.5 text-[12px] font-medium text-ink-primary hover:border-edge hover:bg-surface-subtle"
            >
              完成
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ── 坑位多图管理弹窗：所有款式均支持上传/更换/清除独立自传主图、切换主图、编辑翻单前缀 ──
function CoverMenuDialog({
  target,
  tray,
  fullByIdWithSize,
  readOnly = false,
  onClose,
  onSetCover,
  onSetPidUserImg,
  onSetRestockShortName,
  onRemovePid,
}: {
  target: { sectionId: string; lookId: string };
  tray: Tray;
  fullByIdWithSize: (id: string) => Product;
  readOnly?: boolean;
  onClose: () => void;
  onSetCover: (sectionId: string, lookId: string, pid: string) => void;
  onSetPidUserImg: (sectionId: string, lookId: string, pid: string, url: string | null) => void;
  onSetRestockShortName: (sectionId: string, lookId: string, pid: string, val: string) => void;
  onRemovePid: (sectionId: string, lookId: string, pid: string) => void;
}) {
  const section = tray.sections.find((x) => x.id === target.sectionId);
  const look = section?.looks.find((y) => y.id === target.lookId);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // 使用 ref 保存待上传的款号，彻底避免异步 setState 闭包丢失 PID 的问题
  const uploadingPidRef = useRef<string | null>(null);

  if (!section || !look) return null;

  const activeCoverPid = getCoverPid(look);
  const autoShorts = computeRestockShortNames(look.pids.map(fullByIdWithSize));
  const isMulti = look.pids.length > 1;
  const [selectedPid, setSelectedPid] = useState<string>(activeCoverPid);
  const currentPid = (look.pids.includes(selectedPid) ? selectedPid : activeCoverPid) || look.pids[0] || '';
  const currentPidUserImg = normalizeImageUrl(look.userImgs?.[currentPid] ?? (currentPid === look.cover ? look.userImg : null));

  const triggerUpload = (pid?: string) => {
    if (readOnly) {
      toast.error('当前账号只有查看权限，不能上传或修改主图');
      return;
    }
    const targetPid = (pid && pid.trim()) || currentPid || activeCoverPid || look.pids[0] || '';
    if (!targetPid) {
      toast.error('未找到对应款号，无法上传主图');
      return;
    }
    uploadingPidRef.current = targetPid;
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
      fileInputRef.current.click();
    }
  };

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    if (readOnly) {
      toast.error('当前账号只有查看权限，不能上传主图');
      return;
    }
    const file = e.target.files?.[0];
    e.target.value = '';
    const pid = (uploadingPidRef.current && uploadingPidRef.current.trim()) || currentPid || activeCoverPid || look.pids[0] || '';
    uploadingPidRef.current = null;
    if (!file) return;
    if (!pid) {
      toast.error('未指定款式款号，无法上传主图');
      return;
    }
    // 宽松检测：兼容没有标准 MIME 或 application/octet-stream 但扩展名为图片的场景
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    const isImage = file.type.startsWith('image/') || ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif', 'gif'].includes(ext);
    if (!isImage) {
      toast.error('请选择图片文件（jpg/png/webp 等格式）');
      return;
    }
    const toastId = toast.loading(`正在上传款号 ${pid.toUpperCase()} 主图…`);
    try {
      const url = await uploadImage(file, (status) => {
        toast.loading(status, { id: toastId });
      });
      onSetPidUserImg(target.sectionId, target.lookId, pid, url);
      toast.success(`款号 ${pid.toUpperCase()} 自传主图已更新`, { id: toastId });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[handleFileChange] 上传失败:', err);
      toast.error(`上传失败：${msg}`, { id: toastId });
    }
  };

  const handleRemoveUserImg = (pid?: string) => {
    if (readOnly) {
      toast.error('当前账号只有查看权限，不能清除自传图');
      return;
    }
    const targetPid = (pid && pid.trim()) || currentPid || activeCoverPid || look.pids[0] || '';
    if (!targetPid) return;
    onSetPidUserImg(target.sectionId, target.lookId, targetPid, null);
    toast.success(`已清除款号 ${targetPid.toUpperCase()} 的自传图，回退到原商品图`);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3">
      <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" onClick={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="坑位多图管理"
        className={`cover-dialog relative flex flex-col max-h-[90vh] overflow-hidden rounded-xl border border-edge bg-surface-card shadow-2xl ${
          isMulti ? 'w-[720px] max-w-[95vw]' : 'w-[440px] max-w-[95vw]'
        }`}
      >
        {/* 标题栏 */}
        <div className="flex items-center justify-between border-b border-edge px-5 py-3.5 bg-surface-base">
          <div>
            <div className="flex items-center gap-2">
              <Camera size={15} className="text-action-primary" />
              <div className="text-[14px] font-bold text-ink-primary">坑位主图与多图管理</div>
            </div>
            <div className="mt-0.5 text-[11px] text-ink-muted">
              「{section.label}」{isMulti ? `共 ${look.pids.length} 个款号 · 所有款式均支持独立上传主图` : `款号 ${look.pids[0].toUpperCase()} · 支持上传自传主图`}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭多图管理"
            className="rounded-md p-1.5 text-ink-muted hover:bg-surface-subtle hover:text-ink-primary transition-colors"
          >
            <X size={15} />
          </button>
        </div>

        {/* 隐藏的文件上传 input */}
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={handleFileChange}
        />

        {/* 款式列表卡片网格 */}
        <div className="flex-1 overflow-y-auto p-5">
          <div className={`grid gap-3.5 ${isMulti ? 'grid-cols-2 sm:grid-cols-3 md:grid-cols-4' : 'grid-cols-1'}`}>
            {look.pids.map((pid) => {
              const p = fullByIdWithSize(pid);
              const isCover = activeCoverPid === pid;
              const isSelected = isMulti && currentPid === pid;
              const pidUserImg = normalizeImageUrl(look.userImgs?.[pid] ?? (isCover ? look.userImg : null));
              const displayImg = pidUserImg ?? p.img;
              return (
                <div
                  key={pid}
                  onClick={() => {
                    if (isMulti) {
                      setSelectedPid(pid);
                    }
                  }}
                  className={`group relative flex flex-col rounded-lg border p-2.5 transition-all bg-surface-card ${
                    isMulti ? 'cursor-pointer' : ''
                  } ${
                    isSelected
                      ? 'border-action-primary ring-2 ring-action-primary/40 shadow-sm'
                      : isCover
                      ? 'border-action-primary/70 ring-1 ring-action-primary/20 shadow-sm'
                      : 'border-edge hover:border-edge-strong shadow-[0_1px_3px_rgba(0,0,0,0.04)]'
                  }`}
                >
                  {/* 图片缩略区 */}
                  <div
                    onClick={(e) => {
                      if (!readOnly && !isMulti) {
                        e.stopPropagation();
                        triggerUpload(pid);
                      }
                    }}
                    title={!readOnly ? (!isMulti ? '点击上传/更换主图' : undefined) : undefined}
                    className={`relative aspect-[3/4] w-full overflow-hidden rounded bg-surface-subtle ${
                      !readOnly && !isMulti ? 'cursor-pointer hover:opacity-95 transition-opacity' : ''
                    }`}
                  >
                    <SafeImg
                      src={displayImg}
                      alt={p.name}
                      pid={pid}
                      fallbackText="无图"
                      className="h-full w-full object-cover"
                    />

                    {/* 自传标记 */}
                    {pidUserImg && (
                      <span
                        title="已使用用户自传主图"
                        className="absolute left-1.5 top-1.5 rounded bg-stage-success-fg px-1 py-0.2 text-[9px] font-semibold text-white shadow-sm pointer-events-none"
                      >
                        自传
                      </span>
                    )}

                    {/* 主图/选中标记 */}
                    {isCover ? (
                      <span className="absolute right-1.5 top-1.5 rounded bg-action-primary px-1.5 py-0.5 text-[9.5px] font-bold text-white shadow-sm pointer-events-none">
                        当前主图
                      </span>
                    ) : isSelected ? (
                      <span className="absolute right-1.5 top-1.5 rounded bg-surface-subtle border border-action-primary/40 text-action-primary px-1.5 py-0.5 text-[9.5px] font-medium shadow-sm pointer-events-none">
                        已选定
                      </span>
                    ) : null}
                  </div>

                  {/* 款号信息 */}
                  <div className="mt-2 flex items-center justify-between text-[11.5px]">
                    <span className="font-mono font-bold text-ink-primary truncate" title={pid.toUpperCase()}>
                      {pid.toUpperCase()}
                    </span>
                    {p.name && (
                      <span className="truncate text-ink-muted text-[10.5px] max-w-[120px]" title={p.name}>
                        {p.name}
                      </span>
                    )}
                  </div>

                  {/* 一坑多款时：非主图卡片提供设为主图按钮 */}
                  {isMulti && !readOnly && !isCover && (
                    <div className="mt-1.5">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSetCover(target.sectionId, target.lookId, pid);
                          setSelectedPid(pid);
                          toast.success(`已将 ${pid.toUpperCase()} 设为主图`);
                        }}
                        className="w-full rounded border border-edge-strong py-1 text-[11px] font-medium text-ink-secondary hover:border-action-primary hover:text-action-primary transition-colors whitespace-nowrap"
                        title="设为坑位封面主图"
                      >
                        设为主图
                      </button>
                    </div>
                  )}

                  {/* 短名前缀设置（库存情况用；套装坑位的翻单周期已不带前缀） */}
                  <div className="mt-1.5" onClick={(e) => e.stopPropagation()}>
                    <input
                      disabled={readOnly}
                      value={look.restockShortNames?.[pid] ?? ''}
                      onChange={(e) => onSetRestockShortName(target.sectionId, target.lookId, pid, e.target.value)}
                      placeholder={autoShorts.get(pid) ? `短名前缀：${autoShorts.get(pid)}` : '短名前缀'}
                      title="库存情况与翻单周期每行的产品短名前缀（如 针织裤 / 开衫 / 翻领中长）；留空用自动推导"
                      className="w-full rounded border border-edge-strong px-1.5 py-0.5 text-[10.5px] text-ink-secondary outline-none focus:border-action-primary disabled:bg-surface-subtle disabled:cursor-not-allowed"
                    />
                  </div>

                  {/* 从坑位移除按钮（多款号时可用） */}
                  {isMulti && !readOnly && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onRemovePid(target.sectionId, target.lookId, pid);
                      }}
                      className="absolute -right-1.5 -top-1.5 hidden h-5 w-5 items-center justify-center rounded-full bg-action-primary text-white shadow-sm hover:bg-action-primary-hover group-hover:flex"
                      title="从当前坑位移除此款式"
                    >
                      <X size={10} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* 底部操作与说明栏 */}
        <div className="flex items-center justify-between gap-3 border-t border-edge bg-surface-base px-5 py-3">
          <div className="flex flex-wrap items-center gap-2">
            {!readOnly ? (
              <>
                <button
                  type="button"
                  onClick={() => triggerUpload(currentPid)}
                  className="flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-md border border-edge-strong bg-surface-card px-3 py-1.5 text-[12px] font-medium text-ink-primary hover:border-action-primary hover:text-action-primary transition-colors shadow-xs"
                  title={currentPid ? `上传款号（${currentPid.toUpperCase()}）的主图` : '上传主图'}
                >
                  <Camera size={13} className="shrink-0 text-action-primary" />
                  <span>{currentPidUserImg ? '重新上传主图' : '上传主图'}</span>
                  {currentPid && (
                    <span className="font-mono text-[11px] text-ink-muted">({currentPid.toUpperCase()})</span>
                  )}
                </button>
                {currentPidUserImg && (
                  <button
                    type="button"
                    onClick={() => handleRemoveUserImg(currentPid)}
                    className="flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-md border border-rose-300 bg-rose-50/80 px-3 py-1.5 text-[12px] font-medium text-rose-700 hover:border-rose-400 hover:bg-rose-100 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300 dark:hover:bg-rose-950/60 transition-colors shadow-xs"
                    title="清除当前款式的自传图，回退到系统默认商品图"
                  >
                    <RotateCcw size={12} className="shrink-0" />
                    <span>恢复原图</span>
                  </button>
                )}
                {isMulti && (
                  <span className="hidden sm:inline text-[11px] text-ink-muted ml-1">
                    点击款式卡片可切换上传目标
                  </span>
                )}
              </>
            ) : (
              <span className="text-[12px] text-ink-muted">当前账号为仅查看模式，不能上传或更改主图</span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="whitespace-nowrap shrink-0 rounded-md bg-action-primary px-4 py-1.5 text-[12px] font-medium text-white hover:bg-action-primary-hover transition-colors shadow-xs"
          >
            完成
          </button>
        </div>
      </div>
    </div>
  );
}

// ── 从已有货盘导入坑位 ──
function ImportSlotsDialog({
  tray,
  trays,
  onImport,
  onClose,
}: {
  tray: Tray;
  trays: Tray[];
  onImport: (source: Tray, sectionIds: string[], includeOverrides: boolean) => void;
  onClose: () => void;
}) {
  // 来源：当前货盘之外、未删除、且有坑位的货盘（按日期新的排前面）
  const sources = useMemo(
    () =>
      trays
        .filter((x) => x.id !== tray.id && !x.trashedAt && (x.sections || []).some((s) => (s.looks || []).length > 0))
        .sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))),
    [trays, tray.id],
  );
  const [sourceId, setSourceId] = useState(sources[0]?.id ?? '');
  const source = sources.find((x) => x.id === sourceId) || null;
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [includeOverrides, setIncludeOverrides] = useState(true);

  // 切来源货盘时默认全选有坑位的版块
  useEffect(() => {
    const init: Record<string, boolean> = {};
    for (const sec of source?.sections || []) init[sec.id] = (sec.looks || []).length > 0;
    setSelected(init);
  }, [sourceId, source]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const chosenIds = (source?.sections || []).filter((sec) => selected[sec.id]).map((sec) => sec.id);
  const chosenLooks = (source?.sections || []).filter((sec) => selected[sec.id]).reduce((n, sec) => n + (sec.looks || []).length, 0);
  const allChecked = (source?.sections || []).length > 0 && chosenIds.length === (source?.sections || []).length;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 print:hidden" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="从已有货盘导入坑位"
        className="flex max-h-[82vh] w-[min(560px,94vw)] flex-col rounded-lg border border-edge bg-surface-card shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-edge px-5 py-3">
          <div className="text-[14px] font-semibold text-ink-primary">从已有货盘导入坑位</div>
          <button type="button" onClick={onClose} className="rounded p-1 text-ink-faint hover:bg-surface-subtle hover:text-ink-primary" title="关闭">
            <X size={15} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {sources.length === 0 ? (
            <div className="py-6 text-center text-[12.5px] text-ink-muted">没有其他带坑位的货盘可以导入。</div>
          ) : (
            <>
              <div className="text-[12px] font-medium text-ink-secondary">来源货盘</div>
              <select
                value={sourceId}
                onChange={(e) => setSourceId(e.target.value)}
                className="mt-1.5 w-full rounded border border-edge-strong bg-surface-card px-2.5 py-1.5 text-[12.5px] outline-none focus:border-edge"
              >
                {sources.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name} · {x.date} · {x.type}（{(x.sections || []).reduce((n, sec) => n + (sec.looks || []).length, 0)} 个坑位）
                  </option>
                ))}
              </select>

              {source && (
                <>
                  <div className="mt-4 flex items-center justify-between">
                    <div className="text-[12px] font-medium text-ink-secondary">选择要导入的版块</div>
                    <button
                      type="button"
                      onClick={() => {
                        const next: Record<string, boolean> = {};
                        for (const sec of source.sections || []) next[sec.id] = !allChecked;
                        setSelected(next);
                      }}
                      className="text-[11.5px] text-ink-muted hover:text-ink-primary"
                    >
                      {allChecked ? '全不选' : '全选'}
                    </button>
                  </div>
                  <div className="mt-2 divide-y divide-edge rounded border border-edge">
                    {(source.sections || []).map((sec) => {
                      const looks = (sec.looks || []).length;
                      const pids = new Set((sec.looks || []).flatMap((l) => l.pids || []));
                      const existed = (tray.sections || []).some((x) => (x.label || '').trim() === (sec.label || '').trim());
                      return (
                        <label
                          key={sec.id}
                          className={`flex cursor-pointer items-center gap-2.5 px-3 py-2 text-[12.5px] hover:bg-surface-subtle ${looks === 0 ? 'opacity-50' : ''}`}
                        >
                          <input
                            type="checkbox"
                            checked={!!selected[sec.id]}
                            disabled={looks === 0}
                            onChange={(e) => setSelected((m) => ({ ...m, [sec.id]: e.target.checked }))}
                            className="accent-action-primary"
                          />
                          <span className="flex-1 font-medium text-ink-primary">{sec.label}{sec.isBackup ? '（备用）' : ''}</span>
                          <span className="text-[11.5px] text-ink-muted">
                            {looks} 坑位 / {pids.size} 款{existed ? ' · 合并到同名版块' : ' · 新建版块'}
                          </span>
                        </label>
                      );
                    })}
                  </div>

                  <label className="mt-3 flex cursor-pointer items-start gap-2 text-[12px] text-ink-secondary">
                    <input
                      type="checkbox"
                      checked={includeOverrides}
                      onChange={(e) => setIncludeOverrides(e.target.checked)}
                      className="mt-0.5 accent-action-primary"
                    />
                    <span>
                      连同来源货盘的手工调整一起导入
                      <span className="block text-[11px] text-ink-muted">售价 / 翻单 / 面料 / 成本 / 尺码 / 颜色等 override、自定义款与计划翻单明细；当前货盘已有的同款调整不会被覆盖</span>
                    </span>
                  </label>
                </>
              )}
            </>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-edge px-5 py-3">
          <span className="text-[11.5px] text-ink-muted">
            {source ? `将导入 ${chosenIds.length} 个版块 / ${chosenLooks} 个坑位` : ''}
          </span>
          <div className="flex items-center gap-2">
            <button type="button" onClick={onClose} className="rounded-md border border-edge-strong px-3 py-1.5 text-[12px] hover:border-edge">
              取消
            </button>
            <button
              type="button"
              disabled={!source || chosenIds.length === 0 || chosenLooks === 0}
              onClick={() => { if (source && chosenIds.length > 0) onImport(source, chosenIds, includeOverrides); }}
              className="rounded-md bg-action-primary px-4 py-1.5 text-[12px] text-white hover:bg-action-primary-hover disabled:cursor-not-allowed disabled:opacity-50"
            >
              导入所选版块
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ── 主页面 ──
export default function TraysPage({
  trays, trashedTrays, activeTrayId, onOpenTray, onCreateTray, onUpdateTray, onDeleteTray, onRestoreTray, onPurgeTray, onSync,
  syncing, dataVersion, readOnly = false, canSync = true,
}: {
  trays: Tray[];
  trashedTrays: Tray[];
  activeTrayId: string;
  onOpenTray: (id: string) => void;
  onCreateTray: (name: string, type: TrayType, date: string) => Tray;
  onUpdateTray: (t: Tray) => void;
  onDeleteTray: (id: string) => void;
  onRestoreTray: (id: string) => void;
  onPurgeTray: (id: string) => void;
  onSync: (kind: '商品' | '库存' | '成本及价格') => void;
  syncing: '商品' | '库存' | '成本及价格' | null;
  dataVersion: number;
  readOnly?: boolean;
  canSync?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [type, setType] = useState<TrayType>('马总直播货盘');
  const [date, setDate] = useState('');
  const [editingDate, setEditingDate] = useState(false);
  const [editingName, setEditingName] = useState(false);
  const [picker, setPicker] = useState<{ sectionId: string; lookIdx?: number } | null>(null);
  const [menuLookId, setMenuLookId] = useState<string | null>(null);
  const [coverMenu, setCoverMenu] = useState<{ sectionId: string; lookId: string } | null>(null);
  const [fabricPicker, setFabricPicker] = useState<{ sectionId: string; lookId: string; pid: string } | null>(null);
  const [restockPicker, setRestockPicker] = useState<{ sectionId: string; lookId: string } | null>(null);
  const [deletePidTarget, setDeletePidTarget] = useState<{ sectionId: string; lookId: string; lookIdx: number } | null>(null);
  const [colorPickerTarget, setColorPickerTarget] = useState<{ sectionId: string; lookId: string; pids: string[]; lookIdx?: number } | null>(null);
  // 颜色行「按色号勾选」弹窗（和上面的款号格子配色弹窗是两回事）
  const [lookColorPicker, setLookColorPicker] = useState<{ sectionId: string; lookId: string; pids: string[]; lookIdx?: number } | null>(null);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [printDialogOpen, setPrintDialogOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  // 修改记录抽屉：右侧滑出，读 /api/trays/log
  const [showLog, setShowLog] = useState(false);
  const [logEntries, setLogEntries] = useState<TrayOpLogEntry[]>([]);
  const [logLoading, setLogLoading] = useState(false);

  // ── 表格缩放与移动端默认 4 列视图 ──
  const [tableZoom, setTableZoom] = useState<number>(1);
  const [fourColZoom, setFourColZoom] = useState<number>(0.4);
  const [userHasZoomed, setUserHasZoomed] = useState<boolean>(false);
  const trayContainerRef = useRef<HTMLDivElement>(null);
  const zoomRef = useRef<number>(tableZoom);
  zoomRef.current = tableZoom;
  const fourColZoomRef = useRef<number>(fourColZoom);
  fourColZoomRef.current = fourColZoom;

  // 自适应计算移动端 4 列基准缩放比（4列商品款+1列标签=954px）
  useEffect(() => {
    if (!editing) return;
    const updateZoom = () => {
      const mobile = window.innerWidth < 768;
      const containerWidth = trayContainerRef.current?.clientWidth || (window.innerWidth - 16);
      const calculated4Col = Math.max(0.25, Math.min(1.0, Math.round((containerWidth / 954) * 100) / 100));
      setFourColZoom(calculated4Col);

      if (mobile && !userHasZoomed) {
        setTableZoom(calculated4Col);
      } else if (!mobile && !userHasZoomed) {
        setTableZoom(1);
      }
    };

    updateZoom();
    window.addEventListener('resize', updateZoom);
    return () => window.removeEventListener('resize', updateZoom);
  }, [editing, userHasZoomed]);

  // 双指捏合缩放（Pinch to Zoom）+ 双击切换手势监听
  useEffect(() => {
    if (!editing) return;

    let initialDist = 0;
    let initialZoom = 1;
    let lastTap = 0;

    const isInsideTable = (target: EventTarget | null) => {
      if (!target || !(target instanceof Node)) return false;
      return !!trayContainerRef.current?.contains(target);
    };

    const onTouchStart = (e: TouchEvent) => {
      if (!isInsideTable(e.target)) return;

      if (e.touches.length === 2) {
        const [t1, t2] = [e.touches[0], e.touches[1]];
        initialDist = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
        initialZoom = zoomRef.current;
      } else if (e.touches.length === 1) {
        const now = Date.now();
        // 双击切换：4列视图 vs 100% 原始大小
        if (now - lastTap < 280) {
          const current = zoomRef.current;
          const target = current < 0.75 ? 1 : fourColZoomRef.current;
          setTableZoom(target);
          setUserHasZoomed(true);
          lastTap = 0;
          return;
        }
        lastTap = now;
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length === 2) {
        if (!isInsideTable(e.target) && initialDist === 0) return;
        if (e.cancelable) e.preventDefault();
        const [t1, t2] = [e.touches[0], e.touches[1]];
        const currentDist = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
        if (initialDist > 0) {
          const ratio = currentDist / initialDist;
          const nextZoom = Math.max(0.25, Math.min(2.0, Math.round(initialZoom * ratio * 100) / 100));
          setTableZoom(nextZoom);
          setUserHasZoomed(true);
        } else {
          initialDist = currentDist;
          initialZoom = zoomRef.current;
        }
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (e.touches.length < 2) {
        initialDist = 0;
      }
    };

    // iOS Safari 原生双指手势支持
    const onGestureStart = (e: any) => {
      if (!isInsideTable(e.target)) return;
      e.preventDefault();
      initialZoom = zoomRef.current;
    };
    const onGestureChange = (e: any) => {
      if (!isInsideTable(e.target)) return;
      e.preventDefault();
      const nextZoom = Math.max(0.25, Math.min(2.0, Math.round(initialZoom * e.scale * 100) / 100));
      setTableZoom(nextZoom);
      setUserHasZoomed(true);
    };
    const onGestureEnd = (e: any) => {
      if (!isInsideTable(e.target)) return;
      e.preventDefault();
    };

    // 笔记本触摸板双指捏合支持
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) {
        if (!isInsideTable(e.target)) return;
        e.preventDefault();
        // 滚动/捏合缩小幅度调小：鼠标滚轮一格（deltaY≈100）约 10%，不再一格跳 50%
        const delta = -e.deltaY * 0.001;
        const next = Math.max(0.25, Math.min(2.0, Math.round((zoomRef.current + delta) * 100) / 100));
        setTableZoom(next);
        setUserHasZoomed(true);
      }
    };

    window.addEventListener('touchstart', onTouchStart, { passive: true, capture: true });
    window.addEventListener('touchmove', onTouchMove, { passive: false, capture: true });
    window.addEventListener('touchend', onTouchEnd, { passive: true, capture: true });
    window.addEventListener('gesturestart', onGestureStart as any, { passive: false, capture: true });
    window.addEventListener('gesturechange', onGestureChange as any, { passive: false, capture: true });
    window.addEventListener('gestureend', onGestureEnd as any, { passive: false, capture: true });
    window.addEventListener('wheel', onWheel, { passive: false, capture: true });

    return () => {
      window.removeEventListener('touchstart', onTouchStart, { capture: true });
      window.removeEventListener('touchmove', onTouchMove, { capture: true });
      window.removeEventListener('touchend', onTouchEnd, { capture: true });
      window.removeEventListener('gesturestart', onGestureStart as any, { capture: true });
      window.removeEventListener('gesturechange', onGestureChange as any, { capture: true });
      window.removeEventListener('gestureend', onGestureEnd as any, { capture: true });
      window.removeEventListener('wheel', onWheel, { capture: true });
    };
  }, [editing]);

  useEffect(() => {
    if (!picker && !coverMenu && !fabricPicker && !restockPicker && !showLog && !deletePidTarget && !lookColorPicker) return;
    const previousOverflow = document.body.style.overflow;
    const previousFocus = document.activeElement as HTMLElement | null;
    document.body.style.overflow = 'hidden';
    const dialog = document.querySelector<HTMLElement>('.product-picker, .cover-dialog, .tray-iframe-dialog, .tray-history, .delete-pid-dialog, .code-color-dialog, .look-color-dialog');
    const focusable = () => Array.from(dialog?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled):not([type="hidden"]), select, textarea, iframe, [tabindex="0"]') ?? []).filter((el) => el.getClientRects().length > 0);
    focusable()[0]?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPicker(null); setCoverMenu(null); setFabricPicker(null); setRestockPicker(null); setShowLog(false); setDeletePidTarget(null); setColorPickerTarget(null); setLookColorPicker(null);
      }
      if (event.key === 'Tab') {
        const items = focusable();
        const first = items[0], last = items[items.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener('keydown', onKeyDown);
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    };
  }, [picker, coverMenu, fabricPicker, restockPicker, showLog, deletePidTarget, colorPickerTarget, lookColorPicker]);
  // 删除确认弹窗：点击 trash 图标先 set 这个，再渲染 Radix AlertDialog 二次确认
  //   避免之前 window.confirm 在某些场景下被自动 dismiss 或被误点
  const [pendingDelete, setPendingDelete] = useState<Tray | null>(null);
  // 回收站抽屉 / 彻底删除确认
  const [showTrash, setShowTrash] = useState(false);
  const [purgeTarget, setPurgeTarget] = useState<Tray | null>(null);
  // 版块拖拽重排：{ fromId, overId, position: 'before' | 'after' }
  const [sectionDrag, setSectionDrag] = useState<{ fromId: string; overId: string; position: 'before' | 'after' } | null>(null);
  // 坑位拖拽重排：拖动表头调整顺序，落点决定插在目标坑位前/后（同一版块内可跨排）
  const [lookDrag, setLookDrag] = useState<{ sectionId: string; fromId: string; overId: string; position: 'before' | 'after' } | null>(null);
  // 拖拽期间浏览器会把滚轮事件吞给拖拽操作本身，跨排往下拖就滚不动、看不到下面的坑位。
  // 这里在拖拽时按鼠标离容器边缘的距离自动滚：上下滚页面/内层滚动区，左右滚货盘表格。
  const lookDragging = lookDrag !== null;
  // 拖拽期间最后一次鼠标坐标：dragend 的坐标在部分场景会是 0，用它兜底
  const lookPointRef = useRef({ x: -1, y: -1 });
  useEffect(() => {
    if (!lookDragging) return;
    const EDGE = 90; // 鼠标进入容器边缘 90px 内开始滚
    const MAX_STEP = 26; // 每帧最多滚 26px，越贴边越快
    const point = lookPointRef.current;
    point.x = -1;
    point.y = -1;
    // 元素能不能滚拖拽期间不会变，缓存一下，免得起 rAF 每帧都 getComputedStyle
    const axisCache = new Map<Element, { x: boolean; y: boolean }>();
    const axesOf = (el: Element) => {
      let hit = axisCache.get(el);
      if (!hit) {
        const cs = getComputedStyle(el);
        hit = { x: /auto|scroll/.test(cs.overflowX), y: /auto|scroll/.test(cs.overflowY) };
        axisCache.set(el, hit);
      }
      return hit;
    };
    const delta = (pos: number, start: number, end: number) => {
      if (pos < start + EDGE) return -Math.ceil(Math.min(1, (EDGE - (pos - start)) / EDGE) * MAX_STEP);
      if (pos > end - EDGE) return Math.ceil(Math.min(1, (EDGE - (end - pos)) / EDGE) * MAX_STEP);
      return 0;
    };
    // 指针停住不动也要继续滚，所以用 rAF 循环，不依赖 dragover 的触发频率
    const track = (e: DragEvent) => {
      point.x = e.clientX;
      point.y = e.clientY;
    };
    let frame = 0;
    const step = () => {
      frame = requestAnimationFrame(step);
      if (point.x < 0 || point.y < 0) return;
      let node: Element | null = document.elementFromPoint(point.x, point.y);
      while (node) {
        const rect = node.getBoundingClientRect();
        const axes = axesOf(node);
        if (axes.y && node.scrollHeight - node.clientHeight > 4) node.scrollTop += delta(point.y, rect.top, rect.bottom);
        if (axes.x && node.scrollWidth - node.clientWidth > 4) node.scrollLeft += delta(point.x, rect.left, rect.right);
        node = node.parentElement;
      }
      const doc = document.scrollingElement;
      if (doc && doc.scrollHeight - doc.clientHeight > 4) window.scrollBy(0, delta(point.y, 0, window.innerHeight));
      // 插入线跟着坐标走：页面自动滚动时浏览器不一定派发 dragover，落点不能等它来更新
      const hit = lookHitAt(point.x, point.y);
      setLookDrag((prev) => {
        if (!prev) return prev;
        if (!hit || hit.sectionId !== prev.sectionId || hit.lookId === prev.fromId) {
          return prev.overId ? { ...prev, overId: '', position: 'before' } : prev;
        }
        if (prev.overId === hit.lookId && prev.position === hit.position) return prev;
        return { ...prev, overId: hit.lookId, position: hit.position };
      });
    };
    window.addEventListener('dragover', track, true);
    window.addEventListener('drag', track, true);
    frame = requestAnimationFrame(step);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('dragover', track, true);
      window.removeEventListener('drag', track, true);
    };
  }, [lookDragging]);
  // WPS 核价表登录态：null=检查中; loggedIn=true/false 在按钮旁显示状态点
  // 同步完成后通过 dataVersion 触发重新检查
  const [hengjiStatus, setHengjiStatus] = useState<HengjiStatus | null>(null);
  // fabric_Q iframe ref（提到顶层避免 IIFE 内对象字面量被 React 重置）
  const fabricIframeRef = useRef<HTMLIFrameElement | null>(null);
  // 翻单弹窗（sales.html）iframe ref，同样提到顶层避免 IIFE 内对象字面量被 React 重置
  const salesIframeRef = useRef<HTMLIFrameElement | null>(null);
  // 面料弹窗 iframe 加载中状态（避免初次打开白屏无反馈）
  const [fabricIframeLoading, setFabricIframeLoading] = useState(true);
  useEffect(() => {
    if (fabricPicker) setFabricIframeLoading(true);
  }, [fabricPicker]);
  // 当前货盘的实时引用：postMessage 监听器是长生命周期闭包，若直接用闭包里的 tray，
  // 会拿旧快照覆盖整个 tray（fabric-selected 一写就把刚标记的 noRestockItems 冲掉）
  const trayRef = useRef<Tray | null>(null);
  // 消息回写统一走这里：始终基于最新 tray 计算
  const updLatest = (fn: (t: Tray) => Tray) => {
    const t = trayRef.current;
    if (!t) return;
    onUpdateTray(fn(t));
  };

  // 监听 fabric_Q iframe 发回的 postMessage（面料信息回填 + 无面料不翻单 SKC 标记）
  useEffect(() => {
    function onMsg(ev: MessageEvent) {
      if (!ev.data || typeof ev.data !== 'object') return;
      if (ev.data.type === 'fabric-ready') {
        setFabricIframeLoading(false);
        return;
      }
      // 面料文本回填
      if (ev.data.type === 'fabric-selected' && ev.data.source === 'fabric-query') {
        const text: string = String(ev.data.payload?.text || '').trim();
        if (!text || !fabricPicker) return;

        // 查找当前坑位的所有款号
        const fpSection = trayRef.current?.sections.find((x) => x.id === fabricPicker.sectionId);
        const fpLook = fpSection?.looks.find((y) => y.id === fabricPicker.lookId);
        const fpPids = fpLook?.pids || [fabricPicker.pid];

        updLatest((t) => {
          const nextOverrides = { ...(t.fabricOverrides || {}) };
          // 主款号写入同步的面料信息
          nextOverrides[fabricPicker.pid] = text;
          // 同坑位的其他款号置为空字符串（覆盖旧 BI 面料 / 旧 override，避免跨款号重复显示相同面料）
          for (const otherPid of fpPids) {
            if (otherPid.toLowerCase() !== fabricPicker.pid.toLowerCase()) {
              nextOverrides[otherPid] = '';
            }
          }
          return {
            ...t,
            fabricOverrides: nextOverrides,
            // 面料信息已拿到：之前「查无此款」时留下的占位标记（skc='-'）作废，避免红字残留。
            // 具体 SKC 的勾选标记保留（那是逐色显式勾的）。
            noRestockItems: (t.noRestockItems || []).filter(
              (it) => !fpPids.some((p) => p.toLowerCase() === it.pid.toLowerCase() && (it.skc === '-' || !it.skc)),
            ),
          };
        });
        toast.success('面料信息已写入货盘');
        setFabricPicker(null);
        return;
      }
      // 面料文案为空但用户已勾选无面料不翻单：关闭弹窗，noRestock 已通过 fabric-no-restock 写入
      if (ev.data.type === 'fabric-selected-empty' && ev.data.source === 'fabric-query') {
        if (!fabricPicker) return;
        const fpSection = trayRef.current?.sections.find((x) => x.id === fabricPicker.sectionId);
        const fpLook = fpSection?.looks.find((y) => y.id === fabricPicker.lookId);
        const fpPids = fpLook?.pids || [fabricPicker.pid];
        updLatest((t) => {
          const nextOverrides = { ...(t.fabricOverrides || {}) };
          for (const p of fpPids) {
            delete nextOverrides[p];
          }
          return {
            ...t,
            fabricOverrides: nextOverrides,
          };
        });
        toast.success('已保存无面料不翻单标记');
        setFabricPicker(null);
        return;
      }
      // sales.html 翻单信息回填：写入 restockOverrides + plannedRestockItems（每批次 1 条），并 toast
      if (ev.data.type === 'restock-selected' && ev.data.source === 'sales-page') {
        const pids: string[] = Array.isArray(ev.data.pids) ? ev.data.pids.map((x: string) => String(x).toLowerCase()) : [];
        const text: string = String(ev.data.payload?.text || '').trim();
        // 按款号分组的翻单文案（西装 vs 裤 的色卡分开——避免共用同一段文字导致前缀错乱）
        const textByPdt: Record<string, string> = (() => {
          const raw = ev.data.text_by_pdt;
          if (!raw || typeof raw !== 'object') return {};
          const out: Record<string, string> = {};
          for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
            const s = String(v || '').trim();
            if (s) out[String(k).toLowerCase()] = s;
          }
          return out;
        })();
        // 结构化：[{ pdt, skc, color, pieces, days, _source? }, ...] —— 每批次 1 条，与钉钉表 1:1 对齐
        const items: Array<{ pdt?: string; skc?: string; color?: string; pieces?: number; days?: number; _source?: string }> =
          Array.isArray(ev.data.items) ? ev.data.items : [];
        const allSkcs: string[] = Array.isArray(ev.data.all_skcs) ? ev.data.all_skcs : [];
        if (pids.length === 0) return;
        // 修复：空提交（reset 后再提交）也要走完流程——清空 override + 关弹窗。
        // 原来 `(!text && items.length === 0)` 会直接 return，导致重置后弹窗关不掉、override 也漏清。
        // 现在只在三个信号都空时才进入空提交分支（清空 override + 关弹窗）。
        const allEmpty = !text && items.length === 0 && Object.keys(textByPdt).length === 0;
        if (allEmpty) {
          // 空提交：仍然要清掉这些 pid 的 override（用户重置后再提交 = 期望把货盘里的旧翻单文案也清掉）
          // 之前直接 return 漏了这一步，货盘里的旧文案残留
          updLatest((t) => {
            const nextOverrides = { ...(t.restockOverrides || {}) };
            for (const pid of pids) nextOverrides[pid] = '';
            return {
              ...t,
              restockOverrides: nextOverrides,
              plannedRestockItems: (t.plannedRestockItems || []).filter((x) => !pids.includes(x.pdt)),
              sampleRestockItems: (t.sampleRestockItems || []).filter((x) => !pids.includes(x.pdt)),
            };
          });
          toast.info('无翻单信息可同步');
          setRestockPicker(null);
          return;
        }
        console.log('[TraysPage] 收到 restock-selected: pids=', pids, 'text_by_pdt keys=', Object.keys(textByPdt), 'text_by_pdt=', textByPdt);
        // 在 callback 外面算 itemsNorm（updLatest 异步，toast.success 在外面读不到 callback 内的变量）
        const itemsNorm = items
          .map((it) => ({
            pdt: String(it.pdt || '').toLowerCase(),
            skc: String(it.skc || '').toLowerCase(),
            color: it.color || '',
            pieces: Number(it.pieces) || 0,
            days: Number(it.days) || 0,
            _source: it._source === 'sample' ? ('sample' as const) : undefined,
          }))
          .filter((it) => it.pdt && it.skc);
        // 治本：本次 itemsNorm 按 (pdt, skc, pieces, days) 去重（同一批次只留 1 条）
        // 避免 sales.html 多次同步时累加重复；用户多次提交=后一次覆盖前一次的同 pid 批次
        const normDedupMap = new Map<string, typeof itemsNorm[number]>();
        for (const it of itemsNorm) {
          normDedupMap.set(`${it.pdt}|${it.skc}|${it.pieces}|${it.days}|${it._source || ''}`, it);
        }
        const itemsNormDedup = Array.from(normDedupMap.values());
        updLatest((t) => {
          const nextOverrides = { ...(t.restockOverrides || {}) };
          if (Object.keys(textByPdt).length > 0) {
            // 新路径：按款号分别写（多款号坑位不会共用同一段文案）
            // 没分到文案的款号 = 这次它下面没有填任何翻单，必须清空；
            // 不能拿完整 text 兜底，否则同坑位里没填的款号会把另一款的颜色/件数原样显示出来
            for (const pid of pids) nextOverrides[pid] = textByPdt[pid] ?? '';
          } else if (text) {
            // 旧路径：所有 pid 写同一段 text（兼容未升级的 fabric_Q）
            for (const pid of pids) nextOverrides[pid] = text;
          } else {
            // 修复：fabric_Q 提交的是「空翻单」（用户重置后再提交），必须清空这些 pid 的 override
            // 设成空串 "" 而不是 delete：restockCellText 的 `??` 不会把空串当 nullish，cell 就显示空而不是 p.restock 默认值
            for (const pid of pids) nextOverrides[pid] = '';
          }
          // plannedRestockItems: 整段替换「本次 pids」的批次，其他 pid 的保留
          // 同一 pid 多次提交 = 后一次覆盖前一次（之前累积的同 pid 旧批次被本次 itemsNormDedup 顶掉）
          // 驼色等样衣色（_source='sample'）单独存到 sampleRestockItems，不混进大货批次
          const craftItems = itemsNormDedup
            .filter((it) => it._source !== 'sample')
            .map(({ _source, ...rest }) => rest);
          const sampleItems = itemsNormDedup
            .filter((it): it is typeof it & { _source: 'sample' } => it._source === 'sample')
            .map((it) => ({ pdt: it.pdt, skc: it.skc, color: it.color, pieces: it.pieces, days: it.days, _source: it._source }));
          const existingCraft = (t.plannedRestockItems || []).filter((x) => !pids.includes(x.pdt));
          const existingSample = (t.sampleRestockItems || []).filter((x) => !pids.includes(x.pdt));
          const nextAllSkcs = { ...(t.plannedRestockAllSkcs || {}) };
          for (const pid of pids) {
            if (allSkcs.length > 0) nextAllSkcs[pid] = [...allSkcs];
          }
          return {
            ...t,
            restockOverrides: nextOverrides,
            plannedRestockItems: [...existingCraft, ...craftItems],
            sampleRestockItems: [...existingSample, ...sampleItems],
            plannedRestockAllSkcs: nextAllSkcs,
          };
        });
        toast.success(`翻单信息已同步至货盘（${pids.length} 个款号，${itemsNormDedup.length} 条批次）`);
        setRestockPicker(null);
        return;
      }
      // 无面料不翻单（SKC 级）：在 fabric_Q 结果表格里勾选 checkbox 后同步到货盘
      if (ev.data.type === 'fabric-no-restock' && ev.data.skc) {
        const skc = String(ev.data.skc).toLowerCase();
        const pid = String(ev.data.pid || '').toLowerCase();
        const color = String(ev.data.color || '').trim();
        const fabric = String(ev.data.fabric || '').trim();
        const checked = !!ev.data.checked;
        updLatest((t) => {
          let cur = (t.noRestockItems || []).filter((it) => it.skc.toLowerCase() !== skc);
          // 清理旧占位：同一款号出现具体 SKC 标记时，删除之前 skc='-' 的兜底占位，
          // 避免用户取消具体 SKC 后，旧占位仍然导致「无面料不翻单」文案残留。
          const isRealSkc = skc && skc !== '-';
          if (isRealSkc) {
            cur = cur.filter((it) => !(it.pid.toLowerCase() === pid && it.skc === '-'));
          }
          const next = checked
            ? [...cur, { skc, pid, color, fabric }]
            : cur;
          // 若取消后该 pid 下已无任何具体 SKC 标记，连 skc='-' 兜底占位也清掉
          if (!checked) {
            const hasRealForPid = next.some((it) => it.pid.toLowerCase() === pid && it.skc && it.skc !== '-');
            if (!hasRealForPid) {
              return { ...t, noRestockItems: next.filter((it) => it.pid.toLowerCase() !== pid) };
            }
          }
          return { ...t, noRestockItems: next };
        });
        // 不弹 toast：用户连续勾多个 SKC 时频繁弹窗体验差；改用底部 silent 更新
      }
      // 无面料不翻单（全量快照）：fabric_Q 打开/查询后用 localStorage 里的已勾选状态一次性同步，
      // 不依赖用户手动点 checkbox（初始态不触发 onchange）
      // 注意：快照只代表「当前 fabric_Q 里展示的款号」的勾选态，不能用它删除货盘里其他款的标记。
      if (ev.data.type === 'fabric-no-restock-snapshot') {
        const rawItems: Array<Record<string, unknown>> = Array.isArray(ev.data.items) ? ev.data.items : [];
        const pids: string[] = Array.isArray(ev.data.pids) ? ev.data.pids.map((p: unknown) => String(p).toLowerCase()) : [];
        if (pids.filter(Boolean).length === 0) return;
        const incoming = rawItems
          .map((it) => ({
            skc: String(it?.skc ?? '').toLowerCase(),
            pid: String(it?.pid ?? '').toLowerCase(),
            color: String(it?.color ?? '').trim(),
            fabric: String(it?.fabric ?? '').trim(),
          }))
          .filter((it) => it.skc && it.pid);
        updLatest((t) => {
          // fabric_Q 的语义：pids 里的款号按 incoming 整组替换（取消勾选后快照不再带该 SKC，就要从货盘删掉）。
          // 不在 pids 里的款号不动（快照只代表这次查询覆盖的款号，不能删其他款的标记）。
          const snapPids = new Set(pids);
          const bySkc = new Map(
            (t.noRestockItems || []).filter((it) => !snapPids.has(it.pid)).map((it) => [it.skc, it]),
          );
          incoming.forEach((it) => bySkc.set(it.skc, it));
          const pidsWithRealSkc = new Set(
            incoming.filter((it) => it.skc && it.skc !== '-').map((it) => it.pid)
          );
          const next = [...bySkc.values()]
            .filter((it) => !(pidsWithRealSkc.has(it.pid) && it.skc === '-'))
            .sort((a, b) => `${a.pid}|${a.skc}`.localeCompare(`${b.pid}|${b.skc}`));
          const cur = [...(t.noRestockItems || [])].sort((a, b) => `${a.pid}|${a.skc}`.localeCompare(`${b.pid}|${b.skc}`));
          if (JSON.stringify(next) === JSON.stringify(cur)) return t;
          return { ...t, noRestockItems: next };
        });
        return;
      }
    }
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, [fabricPicker]);

  const PRODUCTS = useProducts();
  const tray = trays.find((t) => t.id === activeTrayId) ?? trays[0];

  // 兜底：坑位里的样衣/老款 pids 在 /api/products 里不存在，从 /api/samples 拉一次补到渲染
  // （逻辑在 useProductResolver 里，与 SequencePage 共用，保证两页查表结果一致）
  const allPids = useMemo(
    () => trays.flatMap((t) => t.sections.flatMap((s) => s.looks.flatMap((l) => l.pids))),
    [trays],
  );
  // 合并所有 tray 的 customProducts 供解析器使用（当前激活 tray 优先）
  const allCustomProducts = useMemo(() => {
    const map: Record<string, { id: string; name: string }> = {};
    for (const t of trays) {
      if (t.customProducts) Object.assign(map, t.customProducts);
    }
    if (tray?.customProducts) Object.assign(map, tray.customProducts);
    return map;
  }, [trays, tray]);

  const fullById = useProductResolver(allPids, allCustomProducts);

  // 仅针对当前激活货盘收集款号，避免全量拉取全库所有历史货盘打爆 SCM API 配额
  const activeTrayPids = useMemo(() => {
    if (!tray) return [];
    const ids = new Set<string>();
    for (const s of tray.sections) {
      for (const l of s.looks) {
        for (const pid of l.pids) ids.add(pid);
      }
    }
    return [...ids];
  }, [tray]);

  // 面料 row 用 + 翻单清单导出用：服务端 BI SKC 卡返回的 SKC 列表（[{code, color, plannedRestockQty}]）
  // plannedRestockQty 来自 BI「翻单量」列（bi-client.js getSkcsForCode 已提取）
  const [skcsByCode, setSkcsByCode] = useState<Record<string, Array<{ code: string; color: string; plannedRestockQty: number }>>>({});
  useEffect(() => {
    if (activeTrayPids.length === 0) return;
    let cancelled = false;
    authenticatedFetch(`${API_BASE}/products/skcs/by-ids?ids=${encodeURIComponent(activeTrayPids.join(','))}`)
      .then((r) => r.ok ? r.json() : { byCode: {} })
      .then((j) => { if (!cancelled) setSkcsByCode((prev) => ({ ...prev, ...(j.byCode || {}) })); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [activeTrayPids, dataVersion]);

  // 样衣阶段颜色（黑巧/驼色等未转大货色）：按当前激活货盘款号拉取样衣 BOM，卡片颜色行追加展示
  // 服务端按款号缓存 1h，冷启动慢但在后台跑，不阻塞渲染
  const [sampleColorsByCode, setSampleColorsByCode] = useState<Record<string, string[]>>({});
  useEffect(() => {
    if (activeTrayPids.length === 0) return;
    let cancelled = false;
    fetchSampleMaterials(activeTrayPids)
      .then((r) => {
        if (cancelled) return;
        const byCode: Record<string, string[]> = {};
        const items = r.items || [];
        for (const it of items) {
          const pid = it.smCode.toLowerCase();
          const color = (it.colorName || '').trim();
          if (!color) continue;
          if (!byCode[pid]) byCode[pid] = [];
          if (!byCode[pid].includes(color)) byCode[pid].push(color);
        }
        setSampleColorsByCode((prev) => ({ ...prev, ...byCode }));

        // 同步存入单款级内存缓存：弹窗点开任一款时秒开
        for (const pid of activeTrayPids) {
          const up = pid.toUpperCase().trim();
          const matched = items.filter((it) => it.smCode.toUpperCase() === up);
          if (matched.length > 0) {
            sampleMaterialsCache.set(up, { rows: matched, at: Date.now() });
          }
        }
      })
      .catch(() => { /* 失败保留旧值，不清空（限流恢复后下次进页自动补上） */ });
    return () => { cancelled = true; };
  }, [activeTrayPids, dataVersion]);

  // ── 翻单计划面板后台静默预热：对当前激活货盘预拉面料最大单量，打开弹窗 0ms 秒开 ──
  useEffect(() => {
    if (activeTrayPids.length === 0) return;
    const timer = setTimeout(() => {
      fetchRestockStock({ pids: activeTrayPids })
        .then((r) => {
          const items = r.items || [];
          if (items.length > 0) {
            for (const pid of activeTrayPids) {
              const up = pid.toUpperCase().trim();
              const matched = items.filter((f) => f.skcs.some((s) => s.skc.toUpperCase().startsWith(up)));
              if (matched.length > 0) {
                restockStockCache.set(up, { items: matched, at: Date.now() });
              }
            }
          }
        })
        .catch(() => {});
    }, 1200);
    return () => clearTimeout(timer);
  }, [activeTrayPids, dataVersion]);

  // 尺码范围：拉取当前激活货盘里出现的款号，从 BI ETL 数据集聚合 "S~XL"
  // 依赖 dataVersion：每次「同步商品/库存」完成后重新拉
  const [sizeByCode, setSizeByCode] = useState<Record<string, string>>({});
  useEffect(() => {
    if (activeTrayPids.length === 0) return;
    let cancelled = false;
    authenticatedFetch(`${API_BASE}/products/sizes/by-ids?ids=${encodeURIComponent(activeTrayPids.join(','))}`)
      .then((r) => r.ok ? r.json() : { byCode: {} })
      .then((j) => {
        if (cancelled) return;
        setSizeByCode((prev) => ({ ...prev, ...(j.byCode || {}) }));
      })
      .catch(() => { /* 离线/失败：保留旧值，不回退到可能过期的缓存 */ });
    return () => { cancelled = true; };
  }, [activeTrayPids, dataVersion]);
  // 检查 WPS 核价表登录态：进入页面 + 每次同步（dataVersion++）后重新检查
  // 失败/无登录态时按钮旁显示红点 + 提示，让用户提前知道同步会失败
  useEffect(() => {
    let cancelled = false;
    fetchHengjiStatus()
      .then((s) => { if (!cancelled) setHengjiStatus(s); })
      .catch(() => { if (!cancelled) setHengjiStatus({ ok: false, error: 'check_failed' }); });
    return () => { cancelled = true; };
  }, [dataVersion]);
  // ── 货盘库存：聚水潭 ERP 实时库存优先，BI SKC 卡兜底 ──
  // 当前货盘的全部款号都查一次（服务端按款缓存 5 分钟）。
  // 本次响应里没有的款号 = ERP 已查不到 → 删掉旧聚水潭值，回 BI 兜底，不能一直挂着旧库存。
  // 请求失败/部分款失败时服务端会返回带 stale 的旧缓存，单元格标注更新时间和「刷新失败，可能已过期」。
  // 口径差异：聚水潭是全仓（现货=各仓现存，占单=订单锁库+拣货锁库）；单元格不再单独标注来源
  const [jstStockByCode, setJstStockByCode] = useState<Record<string, {
    stock: string[];
    stockMain: number;
    inTransit: number;
    orderBook: number;
    source?: string;
    updatedAt?: string;
    stale?: boolean;
  }>>({});
  // 聚水潭取数状态：取数时间显示在页面顶部，不塞进库存单元格
  const [jstStockStatus, setJstStockStatus] = useState<{
    loaded: boolean;
    updatedAt?: string;
    failed?: boolean;
  }>({ loaded: false });
  const jstWarnAtRef = useRef(0);

  useEffect(() => {
    if (activeTrayPids.length === 0) return;
    let cancelled = false;
    const ids = activeTrayPids;
    const markStale = () => {
      setJstStockByCode((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const pid of ids) {
          const key = pid.toLowerCase();
          if (next[key] && !next[key].stale) {
            next[key] = { ...next[key], stale: true };
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    };
    const warnRefreshFailed = (message: string) => {
      // 同一个失败别在切换货盘时反复弹，一分钟内只提示一次
      if (Date.now() - jstWarnAtRef.current < 60_000) return;
      jstWarnAtRef.current = Date.now();
      toast.warning(message);
    };
    authenticatedFetch(`${API_BASE}/products/stock/by-ids?ids=${encodeURIComponent(ids.join(','))}`)
      .then(async (r) => {
        const j = r.ok ? await r.json().catch(() => null) : null;
        if (cancelled) return;
        if (!j || j.ok === false) {
          markStale();
          setJstStockStatus((prev) => ({ ...prev, loaded: true, failed: true }));
          warnRefreshFailed('聚水潭库存刷新失败，当前显示上次数据或 BI 兜底；采购/销售前请核对实时库存');
          return;
        }
        const byCode = j.byCode || {};
        setJstStockByCode((prev) => {
          const next = { ...prev };
          for (const pid of ids) {
            const key = pid.toLowerCase();
            if (byCode[key]) {
              next[key] = byCode[key];
            } else if (j.failed) {
              // 这一批请求失败：保留旧值但标记过期，等下次刷新
              if (next[key]) next[key] = { ...next[key], stale: true };
            } else {
              // 成功请求里没有这个款：ERP 已查不到，旧值作废
              delete next[key];
            }
          }
          return next;
        });
        // 顶部展示本次取到的最新数据时刻（缓存命中的条目也会带 updatedAt）
        const times = Object.values(byCode)
          .map((e) => (e as { updatedAt?: string }).updatedAt)
          .filter((v): v is string => Boolean(v))
          .sort();
        setJstStockStatus((prev) => ({
          loaded: true,
          updatedAt: times.length ? times[times.length - 1] : prev.updatedAt,
          failed: Boolean(j.failed),
        }));
        if (j.failed) warnRefreshFailed('聚水潭部分款号刷新失败，相关库存可能已过期');
      })
      .catch(() => {
        if (cancelled) return;
        markStale();
        setJstStockStatus((prev) => ({ ...prev, loaded: true, failed: true }));
        warnRefreshFailed('聚水潭库存刷新失败，当前显示上次数据或 BI 兜底；采购/销售前请核对实时库存');
      });
    return () => { cancelled = true; };
  }, [activeTrayPids, dataVersion]);

  const fullByIdWithSize = useMemo(() => {
    return (id: string) => {
      const p = fullById(id);
      let next = p;
      // 聚水潭优先：返回了该款就覆盖 BI（库存为 0 也覆盖）；没这个款时才保留 BI 兜底值
      next = applyJushuitanPriority(next, jstStockByCode[id.toLowerCase()]);
      const ov = tray?.sizeRangeOverrides?.[id];
      if (ov !== undefined) return { ...next, sizeRange: ov };
      const size = sizeByCode[id];
      return size ? { ...next, sizeRange: size } : next;
    };
  }, [fullById, sizeByCode, tray?.sizeRangeOverrides, jstStockByCode]);

  // 销量（直播当天 + 累计总销量）：只在「已播完」的货盘（tray.date < 今天）才请求；未开播的不显示也不请求
  // 数据源：BI ETL e106807e71f8045669969e95「宽表关联后数据源」
  // 按 (tray.date, pids) 分组缓存 → 不同货盘不同日期各自一份
  const todayStr = useMemo(() => {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }, []);
  // salesByDate[date] = { daily, cumulative } —— 仅缓存「已播完」日期（tray.date < todayStr）
  const [salesByDate, setSalesByDate] = useState<Record<string, {
    daily: Record<string, number>;
    cumulative: Record<string, number>;
  }>>({});
  useEffect(() => {
    // 找出所有「已播完」的货盘，按日期分组
    const byDate = new Map<string, Set<string>>();
    for (const t of trays) {
      if (!t.date || t.date >= todayStr) continue;
      if (!byDate.has(t.date)) byDate.set(t.date, new Set());
      for (const s of t.sections) for (const l of s.looks) for (const pid of l.pids) byDate.get(t.date)!.add(pid);
    }
    if (byDate.size === 0) {
      setSalesByDate({});
      return;
    }
    const ctrl = new AbortController();
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // 后端只读缓存立即返回、缺失款号后台预热，所以这里轮询把数字补全（最多约 5 分钟）
    const POLL_INTERVAL_MS = 10_000;
    const MAX_ROUNDS = 30;
    const load = async (round: number) => {
      const merged: typeof salesByDate = {};
      let pending = 0;
      const dates = [...byDate.entries()];
      await Promise.all(dates.map(async ([date, pids]) => {
        try {
          const r = await fetchSalesSummary(date, [...pids], { signal: ctrl.signal });
          if (ctrl.signal.aborted || stopped) return;
          merged[date] = { daily: r.daily || {}, cumulative: r.cumulative || {} };
          pending += (r.pending?.daily || 0) + (r.pending?.cumulative || 0);
        } catch {
          if (!ctrl.signal.aborted) merged[date] = { daily: {}, cumulative: {} };
        }
      }));
      if (ctrl.signal.aborted || stopped) return;
      setSalesByDate(merged);
      if (pending > 0 && round < MAX_ROUNDS) {
        timer = setTimeout(() => { load(round + 1); }, POLL_INTERVAL_MS);
      }
    };
    load(0);
    return () => { stopped = true; if (timer) clearTimeout(timer); ctrl.abort(); };
  }, [trays, todayStr]);

  // 当前打开的货盘销量快照：ctx 注入给 aggregateRender 用
  // 仅 tray.date < todayStr 时才有销量；否则给空快照，不渲染
  const salesByPid = useMemo(() => {
    const cur = trays.find((t) => t.id === activeTrayId);
    if (!cur?.date || cur.date >= todayStr) return { daily: {}, cumulative: {} };
    const slot = salesByDate[cur.date];
    return slot || { daily: {}, cumulative: {} };
  }, [trays, activeTrayId, todayStr, salesByDate]);

  // BOM 成本：批量拉所有 tray 里出现的款号，从 BI ETL 数据集取 bom商品成本 max
  const [costByCode, setCostByCode] = useState<Record<string, string>>({});
  useEffect(() => {
    const ids = new Set<string>();
    for (const t of trays) for (const s of t.sections) for (const l of s.looks) for (const pid of l.pids) ids.add(pid);
    const list = [...ids];
    if (list.length === 0) return;
    const ctrl = new AbortController();
    authenticatedFetch(`${API_BASE}/products/cost/by-ids?ids=${encodeURIComponent(list.join(','))}`, { signal: ctrl.signal })
      .then((r) => r.ok ? r.json() : { byCode: {} })
      .then((j) => { if (!ctrl.signal.aborted) setCostByCode(j.byCode || {}); })
      .catch(() => { if (!ctrl.signal.aborted) setCostByCode({}); });
    return () => { ctrl.abort(); };
  }, [trays]);
  const fullByIdWithCost = useMemo(() => {
    return (id: string) => {
      const p = fullByIdWithSize(id);
      // 成本来源优先级：手动 override > /api/cost/by-ids（领猫优先、BI 兜底）> 产品自带 costPrice（领猫）
      const cost = costByCode[id] || (p.costPrice ? String(p.costPrice) : '');
      return cost ? { ...p, bomCost: cost } : p;
    };
  }, [fullByIdWithSize, costByCode]);

  // 修改记录抽屉：打开时拉一次；期间本地/远端更新也顺带刷新（靠 tray.updatedAt 变化触发）
  useEffect(() => {
    if (!showLog || !tray?.id) return;
    let cancelled = false;
    setLogLoading(true);
    fetchTrayLog(tray.id, 200)
      .then((r) => { if (!cancelled) setLogEntries(r.entries || []); })
      .catch(() => { if (!cancelled) setLogEntries([]); })
      .finally(() => { if (!cancelled) setLogLoading(false); });
    return () => { cancelled = true; };
  }, [showLog, tray?.id, tray?.updatedAt]);
  // 每次渲染刷新引用，保证 postMessage 回写基于最新货盘
  trayRef.current = tray ?? null;
  // 全部货盘都进了回收站时 tray 为 undefined，这里兜一个空列表（编辑页另有兜底）
  const visible = tray ? tray.sections.filter((s) => s.visible) : [];

  // 是否已开播：场次日期早于今天，且已拉取到销量并存在实际销售数据（排除未来日期、当天未播、无销量的测试/废弃场次）
  // 未开播场次不展示「直播当天销量」与「累计销量」行
  const isAired = useMemo(() => {
    if (!tray?.date || tray.date >= todayStr) return false;
    const slot = salesByDate[tray.date];
    if (!slot) return false;
    const hasDaily = Object.values(slot.daily || {}).some((v) => v > 0);
    const hasCumu = Object.values(slot.cumulative || {}).some((v) => v > 0);
    return hasDaily || hasCumu;
  }, [tray?.date, todayStr, salesByDate]);

  const visibleFields = FIELDS.filter((f) => {
    if (!f.show(tray.template)) return false;
    if (f.label === '直播当天销量' || f.label === '累计销量') {
      return isAired;
    }
    return true;
  });

  // 用户自传主图：per-look，键值 lookup。支持款式级（coverPid）自传图与坑位级（userImg）兼容。
  // 必须在 const tray 声明之后（依赖 tray.sections），否则触发 TDZ ReferenceError → 白屏
  const userImgByLook = useMemo(() => {
    const m: Record<string, string> = {};
    for (const s of tray.sections) {
      for (const l of s.looks) {
        const coverPid = getCoverPid(l);
        const img = (coverPid ? l.userImgs?.[coverPid] : null) ?? l.userImg;
        const norm = normalizeImageUrl(img);
        if (norm) m[l.id] = norm;
      }
    }
    return m;
  }, [tray]);

  const upd = (fn: (t: Tray) => Tray) => onUpdateTray(fn(tray));

  const addLooks = (
    sectionId: string,
    pids: string[],
    lookIdx?: number,
    customItems?: Array<{ id: string; name: string; colors?: string[] }>,
  ) =>
    upd((t) => {
      const nextCustom = t.customProducts ? { ...t.customProducts } : {};
      if (customItems && customItems.length > 0) {
        for (const it of customItems) {
          const code = it.id?.trim();
          if (code) {
            nextCustom[code.toLowerCase()] = {
              id: code,
              name: it.name?.trim() || code.toUpperCase(),
              colors: it.colors || [],
            };
          }
        }
      }
      return {
        ...t,
        customProducts: Object.keys(nextCustom).length > 0 ? nextCustom : undefined,
        sections: t.sections.map((s) => {
          if (s.id !== sectionId) return s;
          if (lookIdx !== undefined)
            return {
              ...s,
              looks: s.looks.map((l, i) =>
                i === lookIdx ? { ...l, pids: [...new Set([...l.pids, ...pids])], cover: null } : l,
              ),
            };
          // 新建坑位：cover 留空（待用户主动确认主图）
          // 同一毫秒里连点两次也不能生成同一个 id（重复 key 会让拖拽后表格串列）
          return { ...s, looks: [...s.looks, { id: newId('l'), pids, cover: null }] };
        }),
      };
    });

  const moveSection = (id: string, dir: -1 | 1) =>
    upd((t) => {
      const i = t.sections.findIndex((s) => s.id === id);
      const j = i + dir;
      if (j < 0 || j >= t.sections.length) return t;
      const arr = [...t.sections];
      [arr[i], arr[j]] = [arr[j], arr[i]];
      return { ...t, sections: arr };
    });

  // 同版块内横向左右移动（可跨排：行只是按 LOOKS_PER_BAND 切出来的视觉分排）
  const moveLook = (sectionId: string, lookId: string, dir: -1 | 1) => {
    const section = tray.sections.find((s) => s.id === sectionId);
    if (!section) return;
    const i = section.looks.findIndex((l) => l.id === lookId);
    if (i === -1) return;
    const j = i + dir;
    if (j < 0 || j >= section.looks.length) return;
    upd((t) => ({
      ...t,
      sections: t.sections.map((s) => {
        if (s.id !== sectionId) return s;
        const arr = [...s.looks];
        [arr[i], arr[j]] = [arr[j], arr[i]];
        return { ...s, looks: arr };
      }),
    }));
    toast.success(dir === -1 ? '已左移一位' : '已右移一位');
  };

  // 拖拽调整坑位顺序：把 lookId 插到 targetId 的前面/后面（同一版块内，可跨排）
  // looks 是线性数组，行只是渲染时按 LOOKS_PER_BAND 切出来的视觉分排，
  // 跨排拖动就是按全局下标插入：源位置到目标位置之间的坑位整体平移一位。
  const reorderLook = (sectionId: string, lookId: string, targetId: string, position: 'before' | 'after') => {
    const section = tray.sections.find((s) => s.id === sectionId);
    if (!section) return;
    const fromIdx = section.looks.findIndex((l) => l.id === lookId);
    const targetIdx = section.looks.findIndex((l) => l.id === targetId);
    if (fromIdx === -1 || targetIdx === -1 || fromIdx === targetIdx) return;
    upd((t) => ({
      ...t,
      sections: t.sections.map((s) => {
        if (s.id !== sectionId) return s;
        const arr = [...s.looks];
        const [moved] = arr.splice(fromIdx, 1);
        let toIdx = arr.findIndex((l) => l.id === targetId);
        if (toIdx < 0) toIdx = arr.length;
        if (position === 'after') toIdx += 1;
        arr.splice(toIdx, 0, moved);
        return { ...s, looks: arr };
      }),
    }));
    toast.success('已调整坑位顺序');
  };

  // 跨版块移动（移到目标 section 末尾）
  const moveLookToSection = (fromSectionId: string, lookId: string, toSectionId: string) => {
    if (fromSectionId === toSectionId) return;
    const fromSection = tray.sections.find((s) => s.id === fromSectionId);
    const look = fromSection?.looks.find((l) => l.id === lookId);
    const toSection = tray.sections.find((s) => s.id === toSectionId);
    if (!look || !toSection) return;
    upd((t) => ({
      ...t,
      sections: t.sections.map((s) => {
        if (s.id === fromSectionId) return { ...s, looks: s.looks.filter((l) => l.id !== lookId) };
        if (s.id === toSectionId) return { ...s, looks: [...s.looks, look] };
        return s;
      }),
    }));
    toast.success(`已移至「${toSection.label}」`);
    setMenuLookId(null);
  };

  // 切换坑位的封面款号
  const setCover = (sectionId: string, lookId: string, pid: string) => {
    upd((t) => ({
      ...t,
      sections: t.sections.map((s) => {
        if (s.id !== sectionId) return s;
        return {
          ...s,
          looks: s.looks.map((l) => {
            if (l.id !== lookId) return l;
            if (!l.pids.includes(pid)) return l;
            if (l.cover === pid) return l; // 已是封面
            const prevCover = getCoverPid(l);
            const nextUserImgs = { ...(l.userImgs || {}) };
            if (l.userImg && prevCover && !nextUserImgs[prevCover]) {
              nextUserImgs[prevCover] = l.userImg;
            }
            const nextCoverImg = nextUserImgs[pid] ?? null;
            return {
              ...l,
              cover: pid,
              userImgs: Object.keys(nextUserImgs).length > 0 ? nextUserImgs : undefined,
              userImg: nextCoverImg,
            };
          }),
        };
      }),
    }));
  };

  // 用户自传主图：支持款式级（pid）自传，同时同步更新坑位级（lookId）
  const setPidUserImg = (sectionId: string, lookId: string, pid: string, url: string | null) => {
    const targetUrl = url ? (normalizeImageUrl(url) || url) : null;
    upd((t) => ({
      ...t,
      sections: t.sections.map((s) => {
        if (s.id !== sectionId) return s;
        return {
          ...s,
          looks: s.looks.map((l) => {
            if (l.id !== lookId) return l;
            const activeCover = getCoverPid(l);
            const nextUserImgs = { ...(l.userImgs || {}) };
            // 兼容迁移：若原先只有坑位级 userImg，迁移到当前主图款号下
            if (l.userImg && activeCover && !nextUserImgs[activeCover]) {
              nextUserImgs[activeCover] = normalizeImageUrl(l.userImg) || l.userImg;
            }
            if (targetUrl) {
              nextUserImgs[pid] = targetUrl;
            } else {
              delete nextUserImgs[pid];
            }
            // 若当前修改的恰好是主图款号（或坑位只有一个款），同步更新坑位级 userImg
            const coverImg = nextUserImgs[activeCover] ?? (pid === activeCover ? targetUrl : null);
            return {
              ...l,
              userImgs: Object.keys(nextUserImgs).length > 0 ? nextUserImgs : undefined,
              userImg: coverImg,
            };
          }),
        };
      }),
    }));
  };

  // 翻单行/商品修饰名前缀（如 针织裤/开衫/长款小香考拉）手动覆盖；传空串清除覆盖、回退自动推导
  const setRestockShortName = (_sectionId: string, lookId: string, pid: string, value: string) => {
    const key = pid.toLowerCase().trim();
    const trimmedVal = value.trim();
    upd((t) => {
      // 1. 同步更新货盘级 restockShortNames，确保整个货盘多坑位/全表各行统一生效
      const nextTrayShorts = { ...(t.restockShortNames || {}) };
      for (const k of Object.keys(nextTrayShorts)) {
        if (k.toLowerCase() === key) delete nextTrayShorts[k];
      }
      if (trimmedVal) nextTrayShorts[key] = trimmedVal;

      // 2. 更新对应 look 级 restockShortNames（同时如果该货盘其他坑位也包含此 pid，一并同步保持一致）
      const nextSections = t.sections.map((s) => ({
        ...s,
        looks: s.looks.map((l) => {
          const containsPid = l.pids.some((p) => p.toLowerCase().trim() === key);
          if (l.id !== lookId && !containsPid) return l;

          const next = { ...(l.restockShortNames || {}) };
          for (const k of Object.keys(next)) {
            if (k.toLowerCase() === key) delete next[k];
          }
          if (trimmedVal) next[key] = trimmedVal;
          return { ...l, restockShortNames: Object.keys(next).length > 0 ? next : undefined };
        }),
      }));

      return {
        ...t,
        restockShortNames: Object.keys(nextTrayShorts).length > 0 ? nextTrayShorts : undefined,
        sections: nextSections,
      };
    });

    if (trimmedVal) {
      toast.success(`已保存商品修饰名：「${trimmedVal}」`);
    } else {
      toast.success('已恢复默认自动推导修饰名');
    }
  };

  // 可售量手动修改（`款号|颜色` 维度，全货盘共用一份）；传空串清除覆盖、回到「现货+在途-云仓」自动算
  const setSellable = (pid: string, color: string, value: string) => {
    const key = sellableKey(pid, color);
    const trimmedVal = String(value || '').trim();
    upd((t) => {
      const next = { ...(t.sellableOverrides || {}) };
      if (trimmedVal) next[key] = trimmedVal;
      else delete next[key];
      return { ...t, sellableOverrides: Object.keys(next).length > 0 ? next : undefined };
    });
  };

  // 设置款号格子背景颜色（黄色 / 蓝色 / 默认无色）
  const setCodeBgColor = (_sectionId: string, lookId: string, color: string) => {
    const val = (color === 'yellow' || color === 'blue') ? color : '';
    upd((t) => {
      const nextByLook = { ...(t.codeBgColorByLook || {}) };
      if (val) nextByLook[lookId] = val;
      else delete nextByLook[lookId];

      const nextSections = t.sections.map((s) => ({
        ...s,
        looks: s.looks.map((l) => (l.id === lookId ? { ...l, codeBgColor: val || undefined } : l)),
      }));

      return {
        ...t,
        codeBgColorByLook: Object.keys(nextByLook).length > 0 ? nextByLook : undefined,
        sections: nextSections,
      };
    });
  };

  // 设置款号字体颜色（红色 / 默认黑色）
  const setCodeFgColor = (_sectionId: string, lookId: string, color: string) => {
    const val = color === 'red' ? color : '';
    upd((t) => {
      const nextByLook = { ...(t.codeFgColorByLook || {}) };
      if (val) nextByLook[lookId] = val;
      else delete nextByLook[lookId];

      const nextSections = t.sections.map((s) => ({
        ...s,
        looks: s.looks.map((l) => (l.id === lookId ? { ...l, codeFgColor: val || undefined } : l)),
      }));

      return {
        ...t,
        codeFgColorByLook: Object.keys(nextByLook).length > 0 ? nextByLook : undefined,
        sections: nextSections,
      };
    });
  };

  // 颜色行 override（保存空字符串 = 清除，回到按款号自动拼接）
  // codes：手动添加的颜色 → 色号，跟文案一起存，下次打开弹窗还能看到色号
  // fgColors：颜色 → 字体颜色（商品名称下面那行逐条上色），同样跟文案一起存
  const setColorOverride = (
    _sectionId: string,
    lookId: string,
    value: string,
    codes: Record<string, string> = {},
    fgColors: Record<string, string> = {},
  ) => {
    const val = value.trim();
    const cleanCodes = Object.fromEntries(
      Object.entries(codes)
        .map(([color, code]): [string, string] => [color, String(code || '').trim()])
        .filter(([, code]) => Boolean(code)),
    );
    // 字色已经在弹窗里按勾选裁过（pruneColorFg），这里只做规范化。
    // 不能拿颜色文案当过滤条件：勾选没变时 val 是空串（= 自动拼接），会把字色全部丢掉，
    // 表现就是「只设字色、不改勾选 → 一个都不生效」。
    const cleanFg = cleanColorFg(fgColors);
    upd((t) => {
      const next = { ...(t.colorOverrideByLook || {}) };
      if (val) next[lookId] = val; else delete next[lookId];
      const nextCodes = { ...(t.colorCodesByLook || {}) };
      if (Object.keys(cleanCodes).length > 0) nextCodes[lookId] = cleanCodes; else delete nextCodes[lookId];
      const nextFg = { ...(t.colorFgByLook || {}) };
      if (Object.keys(cleanFg).length > 0) nextFg[lookId] = cleanFg; else delete nextFg[lookId];
      const m = { ...t };
      if (Object.keys(next).length > 0) m.colorOverrideByLook = next; else delete m.colorOverrideByLook;
      if (Object.keys(nextCodes).length > 0) m.colorCodesByLook = nextCodes; else delete m.colorCodesByLook;
      if (Object.keys(nextFg).length > 0) m.colorFgByLook = nextFg; else delete m.colorFgByLook;
      return m;
    });
  };

  // 删除整个坑位
  const deleteLook = (sectionId: string, lookId: string) => {
    upd((t) => ({
      ...t,
      sections: t.sections.map((x) =>
        x.id === sectionId ? { ...x, looks: x.looks.filter((y) => y.id !== lookId) } : x,
      ),
    }));
    toast.success('坑位已删除');
  };

  // 从坑位批量移除款号（若清空全部则连同坑位一同删除）
  const removePids = (sectionId: string, lookId: string, pidsToRemove: string[]) => {
    const section = tray.sections.find((s) => s.id === sectionId);
    const look = section?.looks.find((l) => l.id === lookId);
    if (!look) return;
    const toRemoveSet = new Set(pidsToRemove);
    const next = look.pids.filter((x) => !toRemoveSet.has(x));
    if (next.length === 0) {
      deleteLook(sectionId, lookId);
      return;
    }
    const nextCover = toRemoveSet.has(look.cover || '') ? next[0] : look.cover;
    upd((t) => ({
      ...t,
      sections: t.sections.map((s) => {
        if (s.id !== sectionId) return s;
        return {
          ...s,
          looks: s.looks.map((l) => {
            if (l.id !== lookId) return l;
            return { ...l, pids: next, cover: nextCover };
          }),
        };
      }),
    }));
    toast.success(pidsToRemove.length === 1 ? '已从坑位移除款号' : `已从坑位移除 ${pidsToRemove.length} 个款号`);
  };

  // 从坑位移除某个款号（保护：至少留 1 个；若是封面则用剩余第一张作新封面）
  const removePid = (sectionId: string, lookId: string, pid: string) => {
    const section = tray.sections.find((s) => s.id === sectionId);
    const look = section?.looks.find((l) => l.id === lookId);
    if (!look) return;
    if (look.pids.length <= 1) {
      toast.error('坑位至少保留 1 个款号，请整坑位删除');
      return;
    }
    removePids(sectionId, lookId, [pid]);
  };

  // ── 列表模式 ──
  // 只排显示、不改 trays 本身：date 是 'YYYY-MM-DD'，直接按字符串倒序就是最新场次在最上面；
  // 同一天的多场按创建时间倒序，保证顺序稳定。
  const sortedTrays = useMemo(
    () => [...trays].sort((a, b) => {
      const byDate = String(b.date || '').localeCompare(String(a.date || ''));
      if (byDate !== 0) return byDate;
      return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    }),
    [trays],
  );

  // ── 列表分页 ──
  const TRAY_PAGE_SIZES = [10, 20, 50];
  const [trayPageSize, setTrayPageSize] = useState(10);
  const [trayPage, setTrayPage] = useState(0);
  const listTopRef = useRef<HTMLDivElement>(null);

  const trayPageCount = Math.max(1, Math.ceil(sortedTrays.length / trayPageSize));
  // 删除货盘后总页数可能变少，用安全页码兜住，不至于停在空白页
  const traySafePage = Math.min(trayPage, trayPageCount - 1);
  const pageTrays = useMemo(
    () => sortedTrays.slice(traySafePage * trayPageSize, (traySafePage + 1) * trayPageSize),
    [sortedTrays, traySafePage, trayPageSize],
  );
  const goTrayPage = (n: number) => {
    const target = Math.min(Math.max(0, n), trayPageCount - 1);
    if (target === traySafePage) return;
    setTrayPage(target);
    listTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  // 页码窗口：1 … 4 5 6 … 20
  const trayPageButtons = useMemo<(number | '…')[]>(() => {
    if (trayPageCount <= 7) return Array.from({ length: trayPageCount }, (_, i) => i);
    const out: (number | '…')[] = [0];
    const start = Math.max(1, traySafePage - 1);
    const end = Math.min(trayPageCount - 2, traySafePage + 1);
    if (start > 1) out.push('…');
    for (let i = start; i <= end; i++) out.push(i);
    if (end < trayPageCount - 2) out.push('…');
    out.push(trayPageCount - 1);
    return out;
  }, [trayPageCount, traySafePage]);

  // 回收站里「还剩 N 天」/ 删除时间的展示
  const fmtTrashTime = (iso?: string | null): string => {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };

  if (!editing) {
    return (
      <div className="responsive-page trays-page px-10 py-8">
        <div className="page-heading flex flex-wrap items-end justify-between gap-4 border-b border-edge pb-6">
          <div className="min-w-0">
            <div className="flex items-baseline gap-2.5">
              <span className="text-[11px] font-light tracking-[0.25em] text-ink-faint">01 /</span>
              <h1 className="text-[28px] font-bold leading-none tracking-tight">货盘</h1>
            </div>
            <p className="mt-2.5 text-[13px] leading-5 text-ink-muted">
              按直播场次管理，共 {sortedTrays.length} 个货盘：马总、店播 / IP、达人与渠道。
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              onClick={() => setShowTrash(true)}
              className="flex items-center gap-1.5 rounded-md border border-edge-strong px-3 py-2 text-[12.5px] text-ink-secondary transition-colors hover:border-edge hover:text-ink-primary"
              title={`删除的货盘会进回收站，${TRASH_RETENTION_DAYS} 天内可恢复`}
            >
              <Archive size={14} /> 回收站{trashedTrays.length > 0 ? ` (${trashedTrays.length})` : ''}
            </button>
            <button
              onClick={() => setCreating(true)}
              className="flex items-center gap-1.5 rounded-md bg-action-primary px-4 py-2 text-[12.5px] font-medium text-white hover:bg-action-primary-hover"
            >
              <Plus size={14} /> 新增货盘
            </button>
          </div>
        </div>

        {creating && (
          <div className="tray-create-form mt-5 flex flex-wrap items-center gap-3 border border-edge bg-surface-card px-5 py-4">
            <span className="text-[12.5px] font-semibold">新建货盘</span>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="货盘名称（如：马总场）"
              className="w-44 rounded border border-edge-strong px-2.5 py-1.5 text-[12.5px] outline-none focus:border-edge"
            />
            <select
              value={type}
              onChange={(e) => setType(e.target.value as TrayType)}
              className="rounded border border-edge-strong bg-surface-card px-2 py-1.5 text-[12.5px] outline-none focus:border-edge"
            >
              {TRAY_TYPES.map((t) => <option key={t}>{t}</option>)}
            </select>
            <label className="flex items-center gap-1.5 text-[12px] text-ink-secondary">
              直播日期
              <input
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                className="rounded border border-edge-strong px-2 py-1 text-[12.5px] outline-none focus:border-edge"
              />
            </label>
            <button
              onClick={() => {
                if (!name.trim()) { toast.error('请填写货盘名称'); return; }
                if (!date) { toast.error('请选择直播日期'); return; }
                const t = onCreateTray(name.trim(), type, date);
                toast.success(`货盘「${t.name} · ${t.date}」已创建`);
                setCreating(false); setName(''); setDate('');
                setEditing(true);
              }}
              className="rounded bg-action-primary px-4 py-1.5 text-[12px] text-white hover:bg-action-primary-hover"
            >
              创建并打开
            </button>
            <button onClick={() => setCreating(false)} className="text-[12px] text-ink-muted hover:text-ink-primary">取消</button>
          </div>
        )}

        <div ref={listTopRef} className="mt-8 grid gap-4">
          {pageTrays.map((t) => {
            const looks = t.sections.reduce((s, x) => s + x.looks.length, 0);
            const skus = t.sections.reduce((s, x) => s + x.looks.reduce((k, l) => k + l.pids.length, 0), 0);
            return (
              <div
                key={t.id}
                onClick={() => { onOpenTray(t.id); setEditing(true); }}
                className="tray-card flex cursor-pointer items-center justify-between border border-edge bg-surface-card px-6 py-5 text-left transition-colors hover:border-edge"
              >
                <div className="tray-card-main flex items-center gap-4">
                  <span className={`rounded-sm px-2 py-1 text-[11px] font-medium ${TYPE_COLOR[t.type]}`}>{t.type}</span>
                  <div>
                    <div className="text-[15px] font-bold">{t.name} <span className="ml-1 text-[12px] font-normal text-ink-muted">{t.date}</span></div>
                    <div className="mt-1 text-[11.5px] text-ink-muted">{looks} 个坑位 · {skus} 个款号 · 创建人：商品组</div>
                  </div>
                </div>
                <div className="tray-card-meta flex items-center gap-4">
                  <div className="text-right text-[11.5px] leading-5 text-ink-muted">
                    <div>查看：{t.viewPerm.join('、')}</div>
                    <div>编辑：{t.editPerm.join('、')}</div>
                  </div>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      setPendingDelete(t);
                    }}
                    className="rounded-md p-1.5 text-ink-faint transition-colors hover:bg-surface-subtle hover:text-stage-return-fg"
                    title="删除货盘"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        {/* 分页 */}
        {sortedTrays.length > 0 && (
          <div className="tray-pagination mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-edge pt-4">
            <div className="tray-pagination-meta flex flex-wrap items-center gap-3 text-[11.5px] text-ink-muted">
              <span>共 {sortedTrays.length} 个货盘 · 第 {traySafePage + 1} / {trayPageCount} 页</span>
              <label className="inline-flex items-center gap-1">
                每页
                <select
                  value={trayPageSize}
                  onChange={(e) => { setTrayPageSize(Number(e.target.value)); setTrayPage(0); }}
                  className="tray-page-size rounded border border-edge-strong bg-surface-card px-1.5 py-1 text-[11.5px] outline-none focus:border-edge"
                >
                  {TRAY_PAGE_SIZES.map((n) => <option key={n} value={n}>{n}</option>)}
                </select>
                个
              </label>
            </div>
            <div className="tray-pager flex items-center gap-1">
              <button
                onClick={() => goTrayPage(traySafePage - 1)}
                disabled={traySafePage === 0}
                className="tray-pager-step flex items-center gap-0.5 rounded-md border border-edge px-2.5 py-1.5 text-[12px] transition-colors hover:border-edge-strong disabled:cursor-not-allowed disabled:opacity-40"
              >
                <ArrowLeft size={13} /> 上一页
              </button>
              {trayPageButtons.map((n, i) =>
                n === '…' ? (
                  <span key={`gap-${i}`} className="px-1 text-[12px] text-ink-faint">…</span>
                ) : (
                  <button
                    key={n}
                    onClick={() => goTrayPage(n)}
                    className={`tray-pager-num min-w-[30px] rounded-md border px-2 py-1.5 text-[12px] transition-colors ${
                      n === traySafePage
                        ? 'border-action-primary bg-action-primary text-white'
                        : 'border-edge hover:border-edge-strong'
                    }`}
                  >
                    {n + 1}
                  </button>
                ),
              )}
              <button
                onClick={() => goTrayPage(traySafePage + 1)}
                disabled={traySafePage >= trayPageCount - 1}
                className="tray-pager-step flex items-center gap-0.5 rounded-md border border-edge px-2.5 py-1.5 text-[12px] transition-colors hover:border-edge-strong disabled:cursor-not-allowed disabled:opacity-40"
              >
                下一页 <ArrowRight size={13} />
              </button>
            </div>
          </div>
        )}
        <AlertDialog.Root open={!!pendingDelete} onOpenChange={(o) => { if (!o) setPendingDelete(null); }}>
          <AlertDialog.Portal>
            <AlertDialog.Overlay className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[1px]" />
            <AlertDialog.Content className="fixed left-1/2 top-1/2 z-50 w-[min(440px,92vw)] -translate-x-1/2 -translate-y-1/2 rounded-lg border border-edge bg-surface-card p-6 shadow-2xl">
              <div>
                <AlertDialog.Title className="text-[16px] font-semibold text-ink-primary">
                  删除货盘
                </AlertDialog.Title>
                <AlertDialog.Description className="mt-2 text-[13px] text-ink-secondary">
                  {pendingDelete && (() => {
                    const looks = pendingDelete.sections.reduce((s, x) => s + x.looks.length, 0);
                    const skus = pendingDelete.sections.reduce((s, x) => s + x.looks.reduce((k, l) => k + l.pids.length, 0), 0);
                    return (
                      <span>
                        确定删除货盘 <strong className="text-ink-primary">「{pendingDelete.name} · {pendingDelete.date}」</strong> 吗？
                        该货盘 <strong className="text-ink-primary">{looks}</strong> 个坑位、<strong className="text-ink-primary">{skus}</strong> 个款号将一并移入回收站，
                        <strong className="text-ink-primary">{TRASH_RETENTION_DAYS} 天内可恢复</strong>，过期自动清除。
                      </span>
                    );
                  })()}
                </AlertDialog.Description>
              </div>
              <div className="mt-5 flex justify-end gap-2">
                <AlertDialog.Cancel className="rounded-md border border-edge-strong px-4 py-2 text-[12px] hover:border-edge">
                  取消
                </AlertDialog.Cancel>
                <AlertDialog.Action
                  onClick={() => {
                    if (!pendingDelete) return;
                    const name = pendingDelete.name;
                    onDeleteTray(pendingDelete.id);
                    setPendingDelete(null);
                    toast.success(`货盘「${name}」已移入回收站`);
                  }}
                  className="rounded-md bg-stage-return-fg px-4 py-2 text-[12px] font-medium text-white hover:opacity-90"
                >
                  移入回收站
                </AlertDialog.Action>
              </div>
            </AlertDialog.Content>
          </AlertDialog.Portal>
        </AlertDialog.Root>

        {/* 回收站抽屉：删除后的货盘在这里恢复，或者彻底删除 */}
        {showTrash && (
          <div className="fixed inset-0 z-50 print:hidden" onClick={() => setShowTrash(false)}>
            <div className="absolute inset-0 bg-black/30" />
            <div
              role="dialog"
              aria-modal="true"
              aria-label="回收站"
              className="tray-trash absolute right-0 top-0 flex h-full w-[min(440px,100vw)] flex-col border-l border-edge bg-surface-card shadow-xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between border-b border-edge px-4 py-3">
                <div>
                  <div className="text-[13px] font-medium text-ink-primary">回收站 · {trashedTrays.length} 个货盘</div>
                  <div className="mt-0.5 text-[11px] text-ink-muted">删除后 {TRASH_RETENTION_DAYS} 天内可恢复，过期自动清除</div>
                </div>
                <button onClick={() => setShowTrash(false)} className="rounded p-1 hover:bg-surface-subtle" title="关闭">
                  <X size={15} />
                </button>
              </div>
              <div className="flex-1 overflow-y-auto px-4 py-3">
                {trashedTrays.length === 0 ? (
                  <div className="py-10 text-center text-[12px] text-ink-muted">回收站是空的</div>
                ) : (
                  <ul className="space-y-2">
                    {trashedTrays.map((t) => (
                      <li key={t.id} className="rounded-md border border-edge px-3 py-2.5">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className={`rounded-sm px-1.5 py-0.5 text-[10.5px] font-medium ${TYPE_COLOR[t.type]}`}>{t.type}</span>
                              <span className="truncate text-[13px] font-medium text-ink-primary">{t.name}</span>
                              <span className="shrink-0 text-[11.5px] text-ink-muted">{t.date}</span>
                            </div>
                            <div className="mt-1 text-[11px] text-ink-muted">
                              {fmtTrashTime(t.trashedAt)} 由 {t.trashedBy || '未知'} 删除
                            </div>
                          </div>
                          <span className="shrink-0 rounded bg-surface-subtle px-1.5 py-0.5 text-[10.5px] text-ink-secondary">
                            {trashDaysLeft(t.trashedAt) > 0 ? `还剩 ${trashDaysLeft(t.trashedAt)} 天` : '今天到期'}
                          </span>
                        </div>
                        {!readOnly && (
                          <div className="mt-2 flex justify-end gap-2">
                            <button
                              onClick={() => onRestoreTray(t.id)}
                              className="flex items-center gap-1 rounded-md border border-edge-strong px-2.5 py-1 text-[11.5px] text-ink-secondary hover:border-edge hover:text-ink-primary"
                            >
                              <RotateCcw size={12} /> 恢复
                            </button>
                            <button
                              onClick={() => setPurgeTarget(t)}
                              className="flex items-center gap-1 rounded-md border border-edge-strong px-2.5 py-1 text-[11.5px] text-stage-return-fg hover:border-stage-return-fg"
                            >
                              <Trash2 size={12} /> 彻底删除
                            </button>
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </div>
        )}

        {/* 彻底删除确认：从数据里移除 + 服务端清自传图片，不可恢复 */}
        <AlertDialog.Root open={!!purgeTarget} onOpenChange={(o) => { if (!o) setPurgeTarget(null); }}>
          <AlertDialog.Portal>
            <AlertDialog.Overlay className="fixed inset-0 z-[60] bg-black/40 backdrop-blur-[1px]" />
            <AlertDialog.Content className="fixed left-1/2 top-1/2 z-[60] w-[min(440px,92vw)] -translate-x-1/2 -translate-y-1/2 rounded-lg border border-edge bg-surface-card p-6 shadow-2xl">
              <AlertDialog.Title className="text-[16px] font-semibold text-ink-primary">彻底删除货盘</AlertDialog.Title>
              <AlertDialog.Description className="mt-2 text-[13px] text-ink-secondary">
                {purgeTarget && (
                  <span>
                    确定彻底删除 <strong className="text-ink-primary">「{purgeTarget.name} · {purgeTarget.date}」</strong> 吗？
                    该货盘将从回收站移除，<span className="text-stage-return-fg font-medium">无法再恢复</span>，自传图片也会一并清除。
                  </span>
                )}
              </AlertDialog.Description>
              <div className="mt-5 flex justify-end gap-2">
                <AlertDialog.Cancel className="rounded-md border border-edge-strong px-4 py-2 text-[12px] hover:border-edge">
                  取消
                </AlertDialog.Cancel>
                <AlertDialog.Action
                  onClick={() => {
                    if (!purgeTarget) return;
                    const name = purgeTarget.name;
                    onPurgeTray(purgeTarget.id);
                    setPurgeTarget(null);
                    toast.success(`货盘「${name}」已彻底删除`);
                  }}
                  className="rounded-md bg-stage-return-fg px-4 py-2 text-[12px] font-medium text-white hover:opacity-90"
                >
                  彻底删除
                </AlertDialog.Action>
              </div>
            </AlertDialog.Content>
          </AlertDialog.Portal>
        </AlertDialog.Root>
      </div>
    );
  }

  // ── 编辑模式：Excel 版式 ──
  // 正在编辑的货盘被删进回收站（或被另一端清空）时 tray 为 undefined，
  // 不能拿它读 sections（会白屏），给一个能回列表的兜底页。
  if (!tray) {
    return (
      <div className="responsive-page trays-page px-10 py-8">
        <div className="mx-auto mt-16 max-w-[420px] rounded-lg border border-edge bg-surface-card px-6 py-10 text-center">
          <div className="text-[15px] font-semibold text-ink-primary">这个货盘已被删除</div>
          <p className="mt-2 text-[12.5px] text-ink-secondary">如果刚才是误删，可以到回收站里恢复。</p>
          <button
            onClick={() => setEditing(false)}
            className="mt-5 rounded-md bg-action-primary px-4 py-2 text-[12.5px] font-medium text-white hover:bg-action-primary-hover"
          >
            返回货盘列表
          </button>
        </div>
      </div>
    );
  }

  const pickerSection = picker ? tray.sections.find((s) => s.id === picker.sectionId) : null;
  const cell = 'border border-ink-disabled px-2 py-2 align-middle text-center relative group/cell';
  const labelCell = `${cell} w-[74px] text-[10px] font-semibold leading-3 text-ink-primary`;

  return (
    <div className="responsive-page trays-page px-10 py-8">
      {readOnly && (
        <div className="mb-5 flex items-center gap-2 rounded-md border border-amber-300 bg-amber-50 px-4 py-2.5 text-[12.5px] text-amber-800 print:hidden">
          <span className="inline-block h-1.5 w-1.5 rounded-full bg-amber-500" />
          当前账号仅有查看权限：可查看与导出货盘，修改不会被保存
        </div>
      )}
      <div className="page-heading flex items-end justify-between border-b border-edge pb-6">
        <div>
          <div className="text-[12px] font-light tracking-[0.3em] text-ink-faint">01 /</div>
          <div className="tray-title mt-2 flex items-center gap-3">
            {editingName ? (
              <input
                type="text"
                defaultValue={tray.name}
                autoFocus
                onBlur={(e) => {
                  const v = e.target.value.trim();
                  if (v && v !== tray.name) {
                    upd((t) => ({ ...t, name: v }));
                    toast.success(`已改货盘名为「${v}」`);
                  }
                  setEditingName(false);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                  if (e.key === 'Escape') setEditingName(false);
                }}
                className="rounded border border-edge-strong px-2 py-1 text-[20px] font-bold leading-none outline-none focus:border-edge"
              />
            ) : (
              <>
                <h1 className="text-[28px] font-bold leading-none">{tray.name}</h1>
                <button
                  onClick={() => setEditingName(true)}
                  className="text-ink-faint hover:text-ink-primary"
                  title="修改货盘名"
                >
                  <Pencil size={14} />
                </button>
              </>
            )}
            {editingDate ? (
              <div className="flex items-center gap-1">
                <input
                  type="date"
                  defaultValue={tray.date}
                  autoFocus
                  onBlur={(e) => {
                    const v = e.target.value;
                    if (v && v !== tray.date) {
                      upd((t) => ({ ...t, date: v }));
                      toast.success(`已改直播日期为 ${v}`);
                    }
                    setEditingDate(false);
                  }}
                  onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') setEditingDate(false); }}
                  className="rounded border border-edge-strong px-2 py-1 text-[13px] outline-none focus:border-edge"
                />
              </div>
            ) : (
              <>
                <span className="text-[14px] text-ink-muted">{tray.date}</span>
                <button
                  onClick={() => setEditingDate(true)}
                  className="text-ink-faint hover:text-ink-primary"
                  title="修改直播日期"
                >
                  <Pencil size={12} />
                </button>
              </>
            )}
            {!readOnly ? (
              <select
                value={tray.type}
                onChange={(e) => {
                  const newType = e.target.value as TrayType;
                  const newTpl = newType === '达人货盘' ? 'talent' : newType === '马总直播货盘' ? 'mazong' : 'normal';
                  upd((t) => ({ ...t, type: newType, template: newTpl }));
                  toast.success(`货盘类型已切换为「${newType}」`);
                }}
                className={`cursor-pointer rounded-sm border border-edge-strong px-2 py-0.5 text-[11px] outline-none ${TYPE_COLOR[tray.type]}`}
                title="点击切换货盘类型/模板"
              >
                {TRAY_TYPES.map((t) => (
                  <option key={t} value={t} className="bg-surface-card text-ink-primary">
                    {t}
                  </option>
                ))}
              </select>
            ) : (
              <span className={`rounded-sm px-2 py-1 text-[11px] font-medium ${TYPE_COLOR[tray.type]}`}>{tray.type}</span>
            )}
          </div>
          <p className="mt-3 text-[13px] text-ink-muted">
            {tray.template === 'mazong'
              ? '马总模板：含面料 / 计划翻单量（内部版）。点击图片列可在右侧选款。'
              : tray.template === 'talent'
                ? '达人模板：对外精简版，仅展示款号 / 名称 / 颜色 / 售价 / 现货。'
                : '普通模板：标准呈现。点击图片列可在右侧选款。'}
          </p>
          {/* 聚水潭取数时间放在页面顶部；刷新失败时明确提示数据可能已过期 */}
          {jstStockStatus.loaded && (jstStockStatus.updatedAt || jstStockStatus.failed) && (
            <div className={`mt-2 flex items-center gap-1.5 text-[11px] ${jstStockStatus.failed ? 'text-amber-600' : 'text-ink-faint'}`}>
              <span className={`inline-block h-1.5 w-1.5 rounded-full ${jstStockStatus.failed ? 'bg-amber-500' : 'bg-emerald-500'}`} />
              {jstStockStatus.failed
                ? `聚水潭库存刷新失败，数据可能已过期${jstStockStatus.updatedAt ? `（上次取数 ${formatStockUpdatedAt(jstStockStatus.updatedAt)}）` : ''}`
                : `聚水潭库存更新于 ${formatStockUpdatedAt(jstStockStatus.updatedAt)}`}
            </div>
          )}
        </div>
        <div className="tray-actions ml-auto flex items-center justify-end gap-2 print:hidden">
          <button
            onClick={() => onSync('商品')}
            disabled={syncing !== null || !canSync}
            className="flex items-center gap-1.5 rounded-md border border-edge-strong px-3 py-2 text-[12px] hover:border-edge disabled:opacity-60 disabled:cursor-not-allowed"
          >
            <RefreshCw size={13} className={syncing === '商品' ? 'animate-spin' : ''} />
            {syncing === '商品' ? '同步中…' : '同步商品'}
          </button>
          <button
            onClick={() => onSync('库存')}
            disabled={syncing !== null || !canSync}
            className="flex items-center gap-1.5 rounded-md border border-edge-strong px-3 py-2 text-[12px] hover:border-edge disabled:opacity-60 disabled:cursor-not-allowed"
          >
            <RefreshCw size={13} className={syncing === '库存' ? 'animate-spin' : ''} />
            {syncing === '库存' ? '同步中…' : '同步库存'}
          </button>
          <button
            onClick={() => onSync('成本及价格')}
            disabled={syncing !== null || !canSync}
            className="flex items-center gap-1.5 rounded-md border border-edge-strong px-3 py-2 text-[12px] hover:border-edge disabled:opacity-60 disabled:cursor-not-allowed"
            title={hengjiStatus && !hengjiStatus.loggedIn
              ? `钉钉文档登录态失效（${hengjiStatus.reason || hengjiStatus.error || '未知'}），请在本地跑 npm run dingtalk:auth 登录后重新导出`
              : '从钉钉核价表同步款号的总成本和销售价（会打开浏览器并同步数据约 30-60s）'}
          >
            <RefreshCw size={13} className={syncing === '成本及价格' ? 'animate-spin' : ''} />
            {syncing === '成本及价格' ? '同步中…' : '同步成本及价格'}
            {hengjiStatus?.loggedIn === true && (
              <span className="ml-0.5 inline-block h-1.5 w-1.5 rounded-full bg-emerald-500" title="钉钉文档登录态正常" />
            )}
            {hengjiStatus?.loggedIn === false && (
              <span className="ml-0.5 inline-block h-1.5 w-1.5 rounded-full bg-amber-500" title={`钉钉文档登录态失效：${hengjiStatus.reason || hengjiStatus.error || '未知'}`} />
            )}
          </button>
          {!readOnly && (
            <button
              onClick={() => setImportOpen(true)}
              className="flex items-center gap-1.5 rounded-md border border-edge-strong px-3 py-2 text-[12px] hover:border-edge"
              title="从已有货盘复制版块/坑位到当前货盘"
            >
              <Copy size={13} /> 导入坑位
            </button>
          )}
          <div className="relative">
            <button
              onClick={() => setExportMenuOpen((v) => !v)}
              onBlur={() => setTimeout(() => setExportMenuOpen(false), 150)}
              className="flex items-center gap-1.5 rounded-md border border-edge-strong px-3 py-2 text-[12px] hover:border-edge"
            >
              <Download size={13} /> 导出 Excel <MoreHorizontal size={11} />
            </button>
            {exportMenuOpen && (
              <div className="absolute right-0 z-20 mt-1 w-44 rounded-md border border-edge bg-surface-card shadow-lg">
                <button
                  onMouseDown={(e) => { e.preventDefault(); void exportTrayLayoutExcel(tray, fullByIdWithCost, salesByPid, todayStr, sampleColorsByCode, skcsByCode); setExportMenuOpen(false); }}
                  className="block w-full px-3 py-2 text-left text-[12px] hover:bg-surface-subtle"
                >
                  货盘布局（同款盘格式）
                </button>
                <button
                  onMouseDown={(e) => { e.preventDefault(); void exportSkuExcel(tray, fullByIdWithCost, { salesByPid, sampleColorsByPid: sampleColorsByCode, skcsByPid: skcsByCode }); setExportMenuOpen(false); }}
                  className="block w-full px-3 py-2 text-left text-[12px] hover:bg-surface-subtle"
                >
                  款号明细（一行一款）
                </button>
              </div>
            )}
          </div>
          <button onClick={() => { void exportRestockExcel(tray, fullByIdWithSize); }} className="flex items-center gap-1.5 rounded-md border border-edge-strong px-3 py-2 text-[12px] hover:border-edge" title="导出计划翻单量 + 不可翻单清单">
            <FileText size={13} /> 导出翻单信息
          </button>
          <button
            onClick={() => setPrintDialogOpen(true)}
            className="flex items-center gap-1.5 rounded-md border border-edge-strong px-3 py-2 text-[12px] hover:border-edge"
            title="打印设置（纸张大小、页面方向、缩放比例）"
          >
            <Printer size={13} /> 打印
          </button>
          <button
            onClick={() => setShowLog(true)}
            className="flex items-center gap-1.5 rounded-md border border-edge-strong px-3 py-2 text-[12px] hover:border-edge"
            title="谁什么时间改了什么"
          >
            <History size={13} /> 修改记录
          </button>
          <button onClick={() => setEditing(false)} className="flex items-center gap-1.5 rounded-md bg-action-primary px-3.5 py-2 text-[12px] font-medium text-white hover:bg-action-primary-hover">
            <ArrowLeft size={13} /> 返回清单
          </button>
        </div>
      </div>

      {/* 版块管理 */}
      <div className="tray-sections mt-5 flex flex-wrap items-center gap-2 print:hidden" data-local-scroll>
        <span className="text-[11px] font-medium text-ink-muted">版块：</span>
        {tray.sections.map((s) => {
          const dragFromHere = sectionDrag?.fromId === s.id;
          const showBeforeLine = sectionDrag?.overId === s.id && sectionDrag.position === 'before' && !dragFromHere;
          const showAfterLine = sectionDrag?.overId === s.id && sectionDrag.position === 'after' && !dragFromHere;
          return (
            <span key={s.id} className="relative flex items-center gap-1">
              {showBeforeLine && (
                <span
                  className="pointer-events-none absolute -left-1.5 top-1 bottom-1 z-20 w-1 rounded-full bg-action-link shadow-[0_0_8px_rgba(46,95,163,0.8)]"
                  title="释放插入到此位置"
                />
              )}
              <span
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('text/plain', s.id);
                  setSectionDrag({ fromId: s.id, overId: s.id, position: 'before' });
                }}
                onDragEnter={(e) => {
                  e.preventDefault();
                  if (!sectionDrag || sectionDrag.fromId === s.id) return;
                  // 鼠标位置在前半部分 → before；后半部分 → after
                  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                  const before = e.clientY < rect.top + rect.height / 2;
                  setSectionDrag({ fromId: sectionDrag.fromId, overId: s.id, position: before ? 'before' : 'after' });
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (!sectionDrag || sectionDrag.fromId === s.id) return;
                  e.dataTransfer.dropEffect = 'move';
                  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                  const before = e.clientY < rect.top + rect.height / 2;
                  setSectionDrag({ fromId: sectionDrag.fromId, overId: s.id, position: before ? 'before' : 'after' });
                }}
                onDragEnd={() => setSectionDrag(null)}
                onDrop={(e) => {
                  e.preventDefault();
                  const drag = sectionDrag;
                  setSectionDrag(null);
                  if (!drag || drag.fromId === s.id) return;
                  const before = drag.position === 'before';
                  upd((t) => {
                    const arr = [...t.sections];
                    const fromIdx = arr.findIndex((x) => x.id === drag.fromId);
                    if (fromIdx < 0) return t;
                    const [moved] = arr.splice(fromIdx, 1);
                    let toIdx = arr.findIndex((x) => x.id === s.id);
                    if (toIdx < 0) toIdx = arr.length;
                    if (!before) toIdx += 1;
                    arr.splice(toIdx, 0, moved);
                    return { ...t, sections: arr };
                  });
                }}
                className={`flex cursor-grab items-center gap-1 rounded-full border px-2.5 py-1 text-[11.5px] transition-opacity ${
                  dragFromHere ? 'opacity-40 border-action-link' :
                  s.visible ? 'border-edge-strong bg-surface-card' : 'border-dashed border-edge-strong text-ink-faint'
                } active:cursor-grabbing`}
              >
                {s.label}
                <button onClick={() => moveSection(s.id, -1)} className="text-ink-faint hover:text-ink-primary"><ArrowUp size={11} /></button>
                <button onClick={() => moveSection(s.id, 1)} className="text-ink-faint hover:text-ink-primary"><ArrowDown size={11} /></button>
                <button onClick={() => { const l = prompt('版块名称', s.label); if (l?.trim()) upd((t) => ({ ...t, sections: t.sections.map((x) => (x.id === s.id ? { ...x, label: l.trim() } : x)) })); }} className="text-ink-faint hover:text-ink-primary"><Pencil size={10} /></button>
                <button onClick={() => upd((t) => ({ ...t, sections: t.sections.map((x) => (x.id === s.id ? { ...x, visible: !x.visible } : x)) }))} className="text-ink-faint hover:text-ink-primary">
                  {s.visible ? <Eye size={11} /> : <EyeOff size={11} />}
                </button>
                <button onClick={() => upd((t) => ({ ...t, sections: t.sections.filter((x) => x.id !== s.id) }))} className="text-ink-faint hover:text-stage-return-fg"><Trash2 size={11} /></button>
              </span>
              {showAfterLine && (
                <span className="pointer-events-none absolute -right-0.5 top-0 z-10 h-full w-1 rounded-full bg-action-link shadow-[0_0_6px_rgba(46,95,163,0.6)]" />
              )}
            </span>
          );
        })}
        <button
          onClick={() => { const l = prompt('新版块名称'); if (l?.trim()) upd((t) => ({ ...t, sections: [...t.sections, { id: newId('s'), label: l.trim(), visible: true, looks: [] }] })); }}
          className="flex items-center gap-1 rounded-full border border-dashed border-ink-faint px-2.5 py-1 text-[11.5px] text-ink-muted hover:border-edge hover:text-ink-primary"
        >
          <Plus size={11} /> 加版块
        </button>
        <button
          onClick={() => { const l = prompt('备用版块名称', '备用'); if (l?.trim()) upd((t) => ({ ...t, sections: [...t.sections, { id: newId('s'), label: l.trim(), visible: true, looks: [], isBackup: true }] })); }}
          className="flex items-center gap-1 rounded-full border border-dashed border-ink-faint px-2.5 py-1 text-[11.5px] text-ink-muted hover:border-edge hover:text-ink-primary"
          title="备用区域：暂存已选但暂不播的坑位，面料/翻单覆盖随款号保留"
        >
          <Archive size={11} /> 加备用
        </button>
      </div>

      {/* 移动端快捷缩放控制栏 */}
      <div className="mobile-zoom-toolbar mb-3 flex items-center justify-between gap-2 rounded-lg border border-edge bg-surface-card px-3 py-2 text-[12px] shadow-sm">
        <div className="flex items-center gap-1.5 text-ink-secondary">
          <span className="font-semibold text-ink-primary">双指缩放</span>
          <span className="text-[11px] text-ink-muted">· {Math.round(tableZoom * 100)}%</span>
          {Math.abs(tableZoom - fourColZoom) < 0.03 && (
            <span className="rounded bg-stage-return-fg/10 px-1 py-0.5 text-[10px] font-medium text-stage-return-fg">4列视图</span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <button
            onClick={() => { setTableZoom(fourColZoom); setUserHasZoomed(true); }}
            className={`rounded px-2.5 py-1 text-[11px] font-medium transition-colors ${
              Math.abs(tableZoom - fourColZoom) < 0.03
                ? 'bg-action-primary text-white'
                : 'border border-edge bg-surface-subtle text-ink-secondary hover:text-ink-primary'
            }`}
            title="缩放为默认 4 列视图"
          >
            4列
          </button>
          <button
            onClick={() => { setTableZoom(1); setUserHasZoomed(true); }}
            className={`rounded px-2.5 py-1 text-[11px] font-medium transition-colors ${
              Math.abs(tableZoom - 1) < 0.03
                ? 'bg-action-primary text-white'
                : 'border border-edge bg-surface-subtle text-ink-secondary hover:text-ink-primary'
            }`}
            title="恢复 100% 原始大小"
          >
            100%
          </button>
          <button
            onClick={() => {
              setTableZoom((prev) => Math.max(0.25, Math.round((prev - 0.1) * 100) / 100));
              setUserHasZoomed(true);
            }}
            className="flex h-7 w-7 items-center justify-center rounded border border-edge bg-surface-subtle text-[13px] font-bold text-ink-secondary hover:text-ink-primary active:bg-surface-card"
            title="缩小表格"
          >
            －
          </button>
          <button
            onClick={() => {
              setTableZoom((prev) => Math.min(2.0, Math.round((prev + 0.1) * 100) / 100));
              setUserHasZoomed(true);
            }}
            className="flex h-7 w-7 items-center justify-center rounded border border-edge bg-surface-subtle text-[13px] font-bold text-ink-secondary hover:text-ink-primary active:bg-surface-card"
            title="放大表格"
          >
            ＋
          </button>
        </div>
      </div>
      <p className="mobile-scroll-hint" aria-label="表格可横向滑动">↔ 左右滑动查看全部坑位，双指可缩放表格</p>
      <div ref={trayContainerRef} className="mt-6 space-y-2 pb-16">
        {visible.map((s) => {
          const bands: (typeof s.looks)[] = [];
          for (let i = 0; i < s.looks.length; i += LOOKS_PER_BAND) bands.push(s.looks.slice(i, i + LOOKS_PER_BAND));
          return (
            <div key={s.id} className={s.isBackup ? 'tray-section-backup' : ''}>
              {bands.map((band, bi) => {
                const isFirstBand = bi === 0;
                return (
                  <div key={bi} className={isFirstBand ? '' : 'border-t border-edge'}>
                    {isFirstBand && (
                      <div className={`flex items-center px-3 py-2.5 ${s.isBackup ? 'bg-ink-muted' : 'bg-action-primary'}`}>
                        <span className="flex-1 text-center text-[14px] font-bold tracking-[0.25em] text-white">
                          {s.label}{s.isBackup && ' · 备用'}
                        </span>
                        <span className="shrink-0 text-[10px] text-white/60">{`${s.looks.length} 个坑位`}</span>
                      </div>
                    )}
                  <div className="tray-sheet overflow-x-auto" data-local-scroll tabIndex={0} role="region" aria-label={`${s.label}货盘表格，左右滑动查看全部坑位`}>
                  <div style={{ zoom: tableZoom, width: 'max-content' }} className="tray-zoom-inner">
                  <table className="border-collapse bg-surface-card text-[11.5px] table-fixed" style={{ '--tray-table-width': `${74 + band.length * 220}px` } as React.CSSProperties}>
                    <thead>
                      <tr>
                        <th className={`${cell} bg-surface-card`} style={{ width: 74 }}>
                          <span className="text-[9px] font-normal text-ink-faint">坑位</span>
                        </th>
                        {band.map((l) => {
                          const gi = s.looks.indexOf(l);
                          const dragFromHere = lookDrag?.sectionId === s.id && lookDrag.fromId === l.id;
                          const dropBefore = lookDrag?.sectionId === s.id && lookDrag.overId === l.id && lookDrag.position === 'before' && !dragFromHere;
                          const dropAfter = lookDrag?.sectionId === s.id && lookDrag.overId === l.id && lookDrag.position === 'after' && !dragFromHere;
                          // 拖动经过表头：只负责放行（允许 drop、显示移动光标），
                          // 插入位置由 lookHitAt 按鼠标坐标算（见拖拽期间的 rAF 循环）
                          const handleLookDragOver = (e: React.DragEvent<HTMLTableCellElement>) => {
                            if (!lookDrag || lookDrag.sectionId !== s.id) return;
                            e.preventDefault();
                            e.dataTransfer.dropEffect = 'move';
                          };
                          return (
                            <th
                              key={l.id}
                              data-look-id={l.id}
                              data-look-section={s.id}
                              className={`${cell} relative bg-surface-card py-1 font-medium ${dragFromHere ? 'opacity-40' : ''}`}
                              style={{ width: 220 }}
                              draggable={!readOnly}
                              onDragStart={(e) => {
                                // 表头里有「+」「…」按钮，从按钮上按下不能起拖，否则点不开菜单
                                if ((e.target as HTMLElement).closest('button')) { e.preventDefault(); return; }
                                e.dataTransfer.effectAllowed = 'move';
                                e.dataTransfer.setData('text/plain', l.id);
                                setMenuLookId(null);
                                setLookDrag({ sectionId: s.id, fromId: l.id, overId: l.id, position: 'before' });
                              }}
                              onDragEnter={handleLookDragOver}
                              onDragOver={handleLookDragOver}
                              // drop 只记录松手坐标；真正落地在 dragend 里按坐标结算——
                              // 拖拽时页面在自动滚动，浏览器给的 drop 命中会丢（跨排尤其明显）
                              onDrop={(e) => {
                                e.preventDefault();
                                lookPointRef.current.x = e.clientX;
                                lookPointRef.current.y = e.clientY;
                              }}
                              onDragEnd={(e) => {
                                const drag = lookDrag;
                                setLookDrag(null);
                                if (!drag) return;
                                // dragend 的坐标偶尔是 0（拖到窗口外等），用拖拽期间记下的最后坐标兜底
                                const x = e.clientX > 0 ? e.clientX : lookPointRef.current.x;
                                const y = e.clientY > 0 ? e.clientY : lookPointRef.current.y;
                                const hit = lookHitAt(x, y);
                                if (!hit || hit.sectionId !== drag.sectionId || hit.lookId === drag.fromId) return;
                                reorderLook(drag.sectionId, drag.fromId, hit.lookId, hit.position);
                              }}
                              title={readOnly ? undefined : '拖动表头调整坑位顺序（可跨排）'}
                            >
                              {dropBefore && (
                                <span className="pointer-events-none absolute left-0 top-0 bottom-0 z-20 w-1 rounded-full bg-action-link shadow-[0_0_8px_rgba(46,95,163,0.8)]" title="释放插入到此位置" />
                              )}
                              {dropAfter && (
                                <span className="pointer-events-none absolute right-0 top-0 bottom-0 z-20 w-1 rounded-full bg-action-link shadow-[0_0_8px_rgba(46,95,163,0.8)]" title="释放插入到此位置" />
                              )}
                              <div className={`flex items-center justify-between ${readOnly ? '' : 'cursor-grab active:cursor-grabbing'}`}>
                                <span className="text-[10px] text-ink-muted">坑位 {gi + 1} · {l.pids.length} 款</span>
                                <span className="flex items-center gap-1 print:hidden">
                                  <button onClick={() => setPicker({ sectionId: s.id, lookIdx: gi })} title="向坑位追加款号" className="text-ink-faint hover:text-ink-primary"><Plus size={11} /></button>
                                  <div className="relative">
                                    <button
                                      onClick={() => setMenuLookId(menuLookId === l.id ? null : l.id)}
                                      className="text-ink-faint hover:text-ink-primary"
                                      title="更多操作（左移/右移/移至版块/删除）"
                                    >
                                      <MoreHorizontal size={11} />
                                    </button>
                                    {menuLookId === l.id && (
                                      <div
                                        className="absolute right-0 top-full z-20 mt-1 w-36 border border-edge bg-surface-card py-1 text-left text-[11px] shadow-md"
                                        onMouseLeave={() => setMenuLookId(null)}
                                      >
                                        <button
                                          onClick={() => { moveLook(s.id, l.id, -1); setMenuLookId(null); }}
                                          className="flex w-full items-center gap-2 px-3 py-1.5 hover:bg-surface-subtle"
                                        >
                                          <ArrowLeft size={10} /> 左移一位
                                        </button>
                                        <button
                                          onClick={() => { moveLook(s.id, l.id, 1); setMenuLookId(null); }}
                                          className="flex w-full items-center gap-2 px-3 py-1.5 hover:bg-surface-subtle"
                                        >
                                          <ArrowRight size={10} /> 右移一位
                                        </button>
                                        <button
                                          onClick={() => {
                                            setColorPickerTarget({ sectionId: s.id, lookId: l.id, pids: l.pids, lookIdx: gi });
                                            setMenuLookId(null);
                                          }}
                                          className="flex w-full items-center gap-2 px-3 py-1.5 hover:bg-surface-subtle text-action-primary font-medium"
                                        >
                                          <Palette size={10} /> 款号配色
                                        </button>
                                        <div className="my-1 border-t border-edge-muted" />
                                        <div className="px-3 py-1 text-[10px] tracking-wider text-ink-faint">移至版块</div>
                                        {tray.sections.filter((x) => x.id !== s.id).map((target) => (
                                          <button
                                            key={target.id}
                                            onClick={() => moveLookToSection(s.id, l.id, target.id)}
                                            className="block w-full px-3 py-1.5 text-left hover:bg-surface-subtle"
                                          >
                                            → {target.label}
                                          </button>
                                        ))}
                                        <div className="my-1 border-t border-edge-muted" />
                                        <button
                                          onClick={() => {
                                            deleteLook(s.id, l.id);
                                            setMenuLookId(null);
                                          }}
                                          className="flex w-full items-center gap-2 px-3 py-1.5 text-stage-return-fg hover:bg-surface-subtle"
                                        >
                                          <Trash2 size={10} /> 删除坑位
                                        </button>
                                        <button
                                          onClick={() => {
                                            setDeletePidTarget({ sectionId: s.id, lookId: l.id, lookIdx: gi });
                                            setMenuLookId(null);
                                          }}
                                          className="flex w-full items-center gap-2 px-3 py-1.5 text-stage-return-fg hover:bg-surface-subtle"
                                        >
                                          <Trash2 size={10} /> 删除款号
                                        </button>
                                      </div>
                                    )}
                                  </div>
                                </span>
                              </div>
                            </th>
                          );
                        })}
                      </tr>
                    </thead>
                    <tbody>
                      {/* 主图行：默认只显示一张封面图；多图且 cover 未确认时显红点提醒 */}
                      <tr>
                        <td className={`${labelCell} text-action-danger-fg`}>主图</td>
                        {band.map((l) => {
                          const coverPid = getCoverPid(l);
                          const coverP = fullByIdWithSize(coverPid);
                          const multi = l.pids.length > 1;
                          const needsConfirm = multi; // 只要多图就显示红点提示（之前 cover===null 太严格，默认 cover=pids[0] 让红点永远不出现）
                          const userImg = userImgByLook[l.id];
                          return (
                            <td key={l.id} className={cell}>
                              <div className="relative inline-block group/mainimg">
                                <SafeImg
                                  src={userImg ?? coverP.img}
                                  alt={`${coverP.name}（${coverPid.toUpperCase()}）`}
                                  pid={coverPid}
                                  fallbackText="无图"
                                  onClick={() => setCoverMenu({ sectionId: s.id, lookId: l.id })}
                                  className="h-56 w-[180px] object-cover ring-2 ring-edge cursor-pointer hover:ring-action-primary transition-all"
                                  title="点击管理坑位主图/多图"
                                />
                                {userImg && (
                                  <span
                                    title="已替换为自传图"
                                    className="absolute left-1 top-1 rounded bg-stage-success-fg px-1 text-[9px] font-semibold text-white print:hidden pointer-events-none shadow-sm"
                                  >
                                    自传
                                  </span>
                                )}
                                {multi && (
                                  <span
                                    title={`该坑位共 ${l.pids.length} 个款号`}
                                    className="absolute left-1 bottom-1 rounded bg-black/60 px-1 text-[9px] font-medium text-white print:hidden pointer-events-none"
                                  >
                                    {l.pids.length}款
                                  </span>
                                )}
                                <div
                                  onClick={() => setCoverMenu({ sectionId: s.id, lookId: l.id })}
                                  className="absolute inset-0 flex items-center justify-center bg-black/35 opacity-0 group-hover/mainimg:opacity-100 transition-opacity cursor-pointer print:hidden rounded"
                                >
                                  <span className="flex items-center gap-1 text-[11px] font-medium text-white bg-black/70 px-2 py-1 rounded shadow">
                                    <Camera size={13} />
                                    {multi ? '多图管理' : '更换主图'}
                                  </span>
                                </div>
                                {needsConfirm && (
                                  <span
                                    onClick={(e) => { e.stopPropagation(); setCoverMenu({ sectionId: s.id, lookId: l.id }); }}
                                    className="absolute right-0.5 top-0.5 h-2.5 w-2.5 cursor-pointer rounded-full bg-stage-return-fg ring-2 ring-surface-bg print:hidden"
                                    title="待确认主图"
                                  />
                                )}
                              </div>
                            </td>
                          );
                        })}
                      </tr>
                      {visibleFields.map((f) => {
                        // 售价 / 马总价 setter：复用同一 upd 闭包即可
                        const savePrice = (pid: string, v: string) =>
                          upd((t) => {
                            // 空字符串 = 清除 override，不能把 "" 留在货盘里盖掉自动价格
                            if (v.trim() === '') {
                              const next = { ...(t.priceOverrides || {}) };
                              delete next[pid];
                              const m = { ...t };
                              if (Object.keys(next).length > 0) m.priceOverrides = next; else delete m.priceOverrides;
                              return m;
                            }
                            return { ...t, priceOverrides: { ...(t.priceOverrides || {}), [pid]: v } };
                          });
                        const clearPrice = (pid: string) =>
                          upd((t) => {
                            const next = { ...(t.priceOverrides || {}) };
                            delete next[pid];
                            const m = { ...t };
                            if (Object.keys(next).length > 0) m.priceOverrides = next; else delete m.priceOverrides;
                            return m;
                          });
                        const saveMprice = (pid: string, v: string) =>
                          upd((t) => {
                            if (v.trim() === '') {
                              const next = { ...(t.mpriceOverrides || {}) };
                              delete next[pid];
                              const m = { ...t };
                              if (Object.keys(next).length > 0) m.mpriceOverrides = next; else delete m.mpriceOverrides;
                              return m;
                            }
                            return { ...t, mpriceOverrides: { ...(t.mpriceOverrides || {}), [pid]: v } };
                          });
                        const clearMprice = (pid: string) =>
                          upd((t) => {
                            const next = { ...(t.mpriceOverrides || {}) };
                            delete next[pid];
                            const m = { ...t };
                            if (Object.keys(next).length > 0) m.mpriceOverrides = next; else delete m.mpriceOverrides;
                            return m;
                          });
                        const saveCodeSuffix = (pid: string, v: string) =>
                          upd((t) => {
                            // 空字符串 = 清除 override
                            if (v === '') {
                              const next = { ...(t.codeSuffixOverrides || {}) };
                              delete next[pid];
                              const m = { ...t };
                              if (Object.keys(next).length > 0) m.codeSuffixOverrides = next; else delete m.codeSuffixOverrides;
                              return m;
                            }
                            return { ...t, codeSuffixOverrides: { ...(t.codeSuffixOverrides || {}), [pid]: v } };
                          });
                        const savePriceSuffix = (pid: string, v: string) =>
                          upd((t) => {
                            // 空字符串 = 清除 override
                            if (v === '') {
                              const next = { ...(t.priceSuffixOverrides || {}) };
                              delete next[pid];
                              const m = { ...t };
                              if (Object.keys(next).length > 0) m.priceSuffixOverrides = next; else delete m.priceSuffixOverrides;
                              return m;
                            }
                            return { ...t, priceSuffixOverrides: { ...(t.priceSuffixOverrides || {}), [pid]: v } };
                          });
                        const saveColor = (lookId: string, v: string) =>
                          upd((t) => {
                            // 空字符串 = 清除 override
                            if (v === '') {
                              const next = { ...(t.colorOverrideByLook || {}) };
                              delete next[lookId];
                              const m = { ...t };
                              if (Object.keys(next).length > 0) m.colorOverrideByLook = next; else delete m.colorOverrideByLook;
                              return m;
                            }
                            return { ...t, colorOverrideByLook: { ...(t.colorOverrideByLook || {}), [lookId]: v } };
                          });
                        const clearColor = (lookId: string) => saveColor(lookId, '');
                        const saveCostSuffix = (pid: string, v: string) =>
                          upd((t) => {
                            // 空字符串 = 清除 override（和售价注脚同口径）
                            if (v === '') {
                              const next = { ...(t.costSuffixOverrides || {}) };
                              delete next[pid];
                              const m = { ...t };
                              if (Object.keys(next).length > 0) m.costSuffixOverrides = next; else delete m.costSuffixOverrides;
                              return m;
                            }
                            return { ...t, costSuffixOverrides: { ...(t.costSuffixOverrides || {}), [pid]: v } };
                          });
                        const saveFabricNote = (pid: string, v: string) =>
                          upd((t) => ({
                            ...t,
                            fabricNotes: { ...(t.fabricNotes || {}), [pid]: v },
                          }));
                        const clearFabricNote = (pid: string) =>
                          upd((t) => {
                            const next = { ...(t.fabricNotes || {}) };
                            delete next[pid];
                            const m = { ...t };
                            if (Object.keys(next).length > 0) m.fabricNotes = next; else delete m.fabricNotes;
                            return m;
                          });
                        // 面料情况里手动隐藏一行（库存 0 米的颜色最常见）；按整行文本记，库存变了自动失效
                        const hideFabricLine = (pid: string, line: string) =>
                          upd((t) => {
                            const key = line.trim();
                            if (!key) return t;
                            const prevHidden = t.fabricHiddenLines?.[pid] || [];
                            if (prevHidden.includes(key)) return t;
                            return {
                              ...t,
                              fabricHiddenLines: { ...(t.fabricHiddenLines || {}), [pid]: [...prevHidden, key] },
                            };
                          });
                        const restoreFabricLines = (pid: string) =>
                          upd((t) => {
                            const next = { ...(t.fabricHiddenLines || {}) };
                            delete next[pid];
                            const m = { ...t };
                            if (Object.keys(next).length > 0) m.fabricHiddenLines = next; else delete m.fabricHiddenLines;
                            return m;
                          });
                        // 「隐藏 0 米」：一次写入所有行。不能拆成多次 upd ——
                        // upd 基于本次渲染的 tray 快照，连写两次时后一次会把前一次的结果盖掉。
                        const hideFabricLines = (items: { pid: string; line: string }[]) =>
                          upd((t) => {
                            const next = { ...(t.fabricHiddenLines || {}) };
                            let changed = false;
                            for (const { pid, line } of items) {
                              const key = line.trim();
                              if (!key) continue;
                              const cur = next[pid] || [];
                              if (cur.includes(key)) continue;
                              next[pid] = [...cur, key];
                              changed = true;
                            }
                            return changed ? { ...t, fabricHiddenLines: next } : t;
                          });
                        // 隐藏整个坑位的面料信息：同样一次写完，避免多款号时只清掉最后一个
                        const clearFabricAll = (ps: string[]) => {
                          upd((t) => {
                            const next = { ...(t.fabricOverrides || {}) };
                            const lower = ps.map((p) => p.toLowerCase());
                            for (const p of ps) next[p] = '';
                            const items = (t.noRestockItems || []).filter((it) => !lower.includes(it.pid.toLowerCase()));
                            return { ...t, fabricOverrides: next, noRestockItems: items };
                          });
                          toast.success('已隐藏面料信息');
                        };
                        const saveCost = (pid: string, v: string) =>
                          upd((t) => {
                            if (v === '') {
                              const next = { ...(t.costOverrides || {}) };
                              delete next[pid];
                              const m = { ...t };
                              if (Object.keys(next).length > 0) m.costOverrides = next; else delete m.costOverrides;
                              return m;
                            }
                            return { ...t, costOverrides: { ...(t.costOverrides || {}), [pid]: v } };
                          });
                        const clearCost = (pid: string) =>
                          upd((t) => {
                            const next = { ...(t.costOverrides || {}) };
                            delete next[pid];
                            const m = { ...t };
                            if (Object.keys(next).length > 0) m.costOverrides = next; else delete m.costOverrides;
                            return m;
                          });
                        const saveMcost = (pid: string, v: string) =>
                          upd((t) => {
                            if (v === '') {
                              const next = { ...(t.mcostOverrides || {}) };
                              delete next[pid];
                              const m = { ...t };
                              if (Object.keys(next).length > 0) m.mcostOverrides = next; else delete m.mcostOverrides;
                              return m;
                            }
                            return { ...t, mcostOverrides: { ...(t.mcostOverrides || {}), [pid]: v } };
                          });
                        const clearMcost = (pid: string) =>
                          upd((t) => {
                            const next = { ...(t.mcostOverrides || {}) };
                            delete next[pid];
                            const m = { ...t };
                            if (Object.keys(next).length > 0) m.mcostOverrides = next; else delete m.mcostOverrides;
                            return m;
                          });
                        const saveSizeRange = (pid: string, v: string) =>
                          upd((t) => {
                            if (v === '') {
                              const next = { ...(t.sizeRangeOverrides || {}) };
                              delete next[pid];
                              const m = { ...t };
                              if (Object.keys(next).length > 0) m.sizeRangeOverrides = next; else delete m.sizeRangeOverrides;
                              return m;
                            }
                            return { ...t, sizeRangeOverrides: { ...(t.sizeRangeOverrides || {}), [pid]: v } };
                          });
                        const clearSizeRange = (pid: string) => saveSizeRange(pid, '');
                        const saveStock = (pid: string, v: string) =>
                          upd((t) => {
                            if (v.trim() === '') {
                              const next = { ...(t.stockOverrides || {}) };
                              delete next[pid];
                              const m = { ...t };
                              if (Object.keys(next).length > 0) m.stockOverrides = next; else delete m.stockOverrides;
                              return m;
                            }
                            return { ...t, stockOverrides: { ...(t.stockOverrides || {}), [pid]: v } };
                          });
                        const clearStock = (pid: string) =>
                          upd((t) => {
                            const next = { ...(t.stockOverrides || {}) };
                            delete next[pid];
                            const m = { ...t };
                            if (Object.keys(next).length > 0) m.stockOverrides = next; else delete m.stockOverrides;
                            return m;
                          });
                        const saveRestockOverride = (pid: string, v: string) =>
                          upd((t) => {
                            if (v.trim() === '') {
                              const next = { ...(t.restockOverrides || {}) };
                              delete next[pid];
                              const m = { ...t };
                              if (Object.keys(next).length > 0) m.restockOverrides = next; else delete m.restockOverrides;
                              return m;
                            }
                            return { ...t, restockOverrides: { ...(t.restockOverrides || {}), [pid]: v } };
                          });
                        const clearRestockOverride = (pid: string) =>
                          upd((t) => {
                            const next = { ...(t.restockOverrides || {}) };
                            delete next[pid];
                            const m = { ...t };
                            if (Object.keys(next).length > 0) m.restockOverrides = next; else delete m.restockOverrides;
                            return m;
                          });
                        const saveFabricOverride = (pid: string, v: string) =>
                          upd((t) => {
                            if (v.trim() === '') {
                              const next = { ...(t.fabricOverrides || {}) };
                              delete next[pid];
                              const m = { ...t };
                              if (Object.keys(next).length > 0) m.fabricOverrides = next; else delete m.fabricOverrides;
                              return m;
                            }
                            return { ...t, fabricOverrides: { ...(t.fabricOverrides || {}), [pid]: v } };
                          });
                        const clearFabricOverride = (pid: string) =>
                          upd((t) => {
                            const next = { ...(t.fabricOverrides || {}) };
                            delete next[pid];
                            const m = { ...t };
                            if (Object.keys(next).length > 0) m.fabricOverrides = next; else delete m.fabricOverrides;
                            return m;
                          });
                        const saveCustomName = (pid: string, v: string) =>
                          upd((t) => {
                            const custom = t.customProducts || {};
                            const lower = pid.toLowerCase();
                            const key = Object.keys(custom).find((k) => k.toLowerCase() === lower) || lower;
                            const prev = custom[key] || { id: pid.toUpperCase(), name: pid.toUpperCase() };
                            return {
                              ...t,
                              customProducts: { ...custom, [key]: { ...prev, id: prev.id || pid, name: v || prev.name } },
                            };
                          });
                        return (
                        <tr key={f.label} className={f.rowCls ?? ''}>
                          <td className={`${labelCell} ${f.labelCls ?? ''}`}>{f.label}</td>
                          {band.map((l) => {
                            const isCodeRow = f.label === '款号';
                            const codeBg = isCodeRow ? (tray.codeBgColorByLook?.[l.id] || l.codeBgColor) : undefined;
                            const codeBgCls = codeBg === 'yellow'
                              ? '!bg-[#fef08a] dark:!bg-[#854d0e]/40'
                              : codeBg === 'blue'
                                ? '!bg-[#bae6fd] dark:!bg-[#075985]/40'
                                : '';
                            // 跨款号合并字段（如售价）：一格只渲一次，把所有款号拼起来
                            if (f.aggregate && f.aggregateRender) {
                              const ps = l.pids.map(fullByIdWithCost);
                              // aggregateRender 返回 null → 整格不渲染（td 都不输出）
                              const aggNode = f.aggregateRender(ps, tray.template, {
                                    sectionId: s.id,
                                    lookId: l.id,
                                    pid: l.pids[0],
                                    allPids: l.pids,
                                    // 仅「已播完」（tray.date < 今天）的货盘显示销量注脚
                                    pastDate: tray.date && tray.date < todayStr ? tray.date : null,
                                    salesByPid,
                                    fabricOverrides: tray.fabricOverrides,
                                    fabricNotes: tray.fabricNotes,
                                    fabricHiddenLines: tray.fabricHiddenLines,
                                    onHideFabricLine: hideFabricLine,
                                    onHideFabricLines: hideFabricLines,
                                    onRestoreFabricLines: restoreFabricLines,
                                    onClearFabricAll: clearFabricAll,
                                    restockOverrides: tray.restockOverrides,
                                    restockShortNames: { ...(tray.restockShortNames || {}), ...(l.restockShortNames || {}) },
                                    noRestockItems: tray.noRestockItems,
                                    skcsByCode,
                                    onPickFabric: (p) => {
                                      setFabricPicker({ sectionId: s.id, lookId: l.id, pid: p });
                                    },
                                    onClearFabric: (p) => {
                                      upd((t) => {
                                        // 把 fabricOverrides[p] 置为空字符串以「隐藏」BI / 旧 override 的面料信息
                                        // （保留 key，避免 BI 面料再冒出来）
                                        const next = { ...(t.fabricOverrides || {}), [p]: '' };
                                        const items = (t.noRestockItems || []).filter((it) => it.pid.toLowerCase() !== p.toLowerCase());
                                        return { ...t, fabricOverrides: next, noRestockItems: items };
                                      });
                                      toast.success('已隐藏面料信息');
                                    },
                                    onPickRestock: () => {
                                      setRestockPicker({ sectionId: s.id, lookId: l.id });
                                    },
                                    priceOverrides: tray.priceOverrides,
                                    priceSuffixOverrides: tray.priceSuffixOverrides,
                                    onSavePriceSuffix: savePriceSuffix,
                                    // 成本/倍率 行是 aggregate 字段：表格里永远走 aggregateRender，
                                    // 不在这里传下去的话注脚能显示但保存函数是 undefined，输入完等于没存
                                    costSuffixOverrides: tray.costSuffixOverrides,
                                    onSaveCostSuffix: saveCostSuffix,
                                    mpriceOverrides: tray.mpriceOverrides,
                                    codeSuffixOverrides: tray.codeSuffixOverrides,
                                    costOverrides: tray.costOverrides,
                                    mcostOverrides: tray.mcostOverrides,
                                    onSavePrice: savePrice,
                                    onClearPrice: clearPrice,
                                    onSaveMprice: saveMprice,
                                    onClearMprice: clearMprice,
                                    onSaveCost: saveCost,
                                    onClearCost: clearCost,
                                    onSaveMcost: saveMcost,
                                    onClearMcost: clearMcost,
                                    onSaveCodeSuffix: saveCodeSuffix,
                                    sizeRangeOverrides: tray.sizeRangeOverrides,
                                    onSaveSizeRange: saveSizeRange,
                                    onClearSizeRange: clearSizeRange,
                                    stockOverrides: tray.stockOverrides,
                                    onSaveStock: saveStock,
                                    onClearStock: clearStock,
                                    onSaveRestockOverride: saveRestockOverride,
                                    onClearRestockOverride: clearRestockOverride,
                                    onSaveFabricOverride: saveFabricOverride,
                                    onClearFabricOverride: clearFabricOverride,
                                    onSaveCustomName: saveCustomName,
                                    colorOverride: tray.colorOverrideByLook?.[l.id],
                                    colorFgByColor: tray.colorFgByLook?.[l.id],
                                    sampleColorsByPid: sampleColorsByCode,
                                    onSaveColor: saveColor,
                                    onClearColor: clearColor,
                                    onOpenColorTextPicker: () => setLookColorPicker({ sectionId: s.id, lookId: l.id, pids: l.pids, lookIdx: s.looks.indexOf(l) }),
                                    onSaveFabricNote: saveFabricNote,
                                    onClearFabricNote: clearFabricNote,
                                    readOnly,
                                    onSaveRestockShortName: (pid, val) => setRestockShortName(s.id, l.id, pid, val),
                                    onClearRestockShortName: (pid) => setRestockShortName(s.id, l.id, pid, ''),
                                    sellableOverrides: tray.sellableOverrides,
                                    onSaveSellable: (pid, color, val) => setSellable(pid, color, val),
                                    onClearSellable: (pid, color) => setSellable(pid, color, ''),
                                    codeBgColor: tray.codeBgColorByLook?.[l.id] || l.codeBgColor,
                                    codeFgColor: tray.codeFgColorByLook?.[l.id] || l.codeFgColor,
                                    onSaveCodeBgColor: (color) => setCodeBgColor(s.id, l.id, color),
                                    onSaveCodeFgColor: (color) => setCodeFgColor(s.id, l.id, color),
                                    onOpenColorPicker: () => setColorPickerTarget({ sectionId: s.id, lookId: l.id, pids: l.pids, lookIdx: s.looks.indexOf(l) }),
                                  });
                              if (aggNode === null) return null;
                              return (
                                <td key={l.id} className={`${cell} ${codeBgCls}`}>
                                  <div className="w-full text-center flex flex-col items-center justify-center">{aggNode}</div>
                                </td>
                              );
                            }
                            return (
                              <td key={l.id} className={`${cell} ${codeBgCls}`}>
                                <div className="space-y-2">
                                {l.pids.map((pid) => (
                                  <div key={pid} className="group relative">
                                    {/* 移除款号按钮：只挂在「款号」字段行（多款时悬停显示） */}
                                    {f.label === '款号' && l.pids.length > 1 && (
                                      <button
                                        onClick={() => removePid(s.id, l.id, pid)}
                                        className="absolute -right-1 -top-1 z-10 hidden h-4 w-4 items-center justify-center rounded-full bg-action-danger text-white shadow-sm hover:bg-action-danger-fg group-hover:flex print:hidden"
                                        title="从这个坑位移除该款号"
                                      >
                                        <X size={9} />
                                      </button>
                                    )}
                                    {f.render(fullByIdWithCost(pid), tray.template, {
                                      sectionId: s.id,
                                      lookId: l.id,
                                      pid,
                                      fabricOverride: tray.fabricOverrides?.[pid],
                                      fabricNotes: tray.fabricNotes,
                                      fabricHiddenLines: tray.fabricHiddenLines,
                                      onHideFabricLine: hideFabricLine,
                                      onHideFabricLines: hideFabricLines,
                                      onRestoreFabricLines: restoreFabricLines,
                                      onClearFabricAll: clearFabricAll,
                                      noRestockItems: tray.noRestockItems,
                                      skcsByCode,
                                      sampleColorsByPid: sampleColorsByCode,
                                      onPickFabric: (p) => {
                                       setFabricPicker({ sectionId: s.id, lookId: l.id, pid: p });
                                     },
                                      onClearFabric: (p) => {
                                        upd((t) => {
                                          // 把 fabricOverrides[p] 置为空字符串以「隐藏」BI / 旧 override 的面料信息
                                          const next = { ...(t.fabricOverrides || {}), [p]: '' };
                                          const items = (t.noRestockItems || []).filter((it) => it.pid.toLowerCase() !== p.toLowerCase());
                                          return { ...t, fabricOverrides: next, noRestockItems: items };
                                        });
                                        toast.success('已隐藏面料信息');
                                      },
                                      priceOverride: tray.priceOverrides?.[pid],
                                      priceSuffixOverride: tray.priceSuffixOverrides?.[pid],
                                      priceSuffixOverrides: tray.priceSuffixOverrides,
                                      onSavePriceSuffix: savePriceSuffix,
                                      costSuffixOverrides: tray.costSuffixOverrides,
                                      onSaveCostSuffix: saveCostSuffix,
                                      mpriceOverride: tray.mpriceOverrides?.[pid],
                                      codeSuffixOverride: tray.codeSuffixOverrides?.[pid],
                                      costOverride: tray.costOverrides?.[pid],
                                      mcostOverride: tray.mcostOverrides?.[pid],
                                      onSavePrice: savePrice,
                                      onClearPrice: clearPrice,
                                      onSaveMprice: saveMprice,
                                      onClearMprice: clearMprice,
                                      onSaveCost: saveCost,
                                      onClearCost: clearCost,
                                      onSaveMcost: saveMcost,
                                      onClearMcost: clearMcost,
                                      onSaveCodeSuffix: saveCodeSuffix,
                                     sizeRangeOverride: tray.sizeRangeOverrides?.[pid],
                                     sizeRangeOverrides: tray.sizeRangeOverrides,
                                     onSaveSizeRange: saveSizeRange,
                                     onClearSizeRange: clearSizeRange,
                                     stockOverrides: tray.stockOverrides,
                                     onSaveStock: saveStock,
                                     onClearStock: clearStock,
                                     onSaveRestockOverride: saveRestockOverride,
                                     onClearRestockOverride: clearRestockOverride,
                                     onSaveFabricOverride: saveFabricOverride,
                                     onClearFabricOverride: clearFabricOverride,
                                     onSaveCustomName: saveCustomName,
                                    onSaveFabricNote: saveFabricNote,
                                    onClearFabricNote: clearFabricNote,
                                    readOnly,
                                    restockShortNames: { ...(tray.restockShortNames || {}), ...(l.restockShortNames || {}) },
                                    onSaveRestockShortName: (p, val) => setRestockShortName(s.id, l.id, p, val),
                                    onClearRestockShortName: (p) => setRestockShortName(s.id, l.id, p, ''),
                                    sellableOverrides: tray.sellableOverrides,
                                    onSaveSellable: (p, color, val) => setSellable(p, color, val),
                                    onClearSellable: (p, color) => setSellable(p, color, ''),
                                    codeBgColor: tray.codeBgColorByLook?.[l.id] || l.codeBgColor,
                                    codeFgColor: tray.codeFgColorByLook?.[l.id] || l.codeFgColor,
                                    onSaveCodeBgColor: (color) => setCodeBgColor(s.id, l.id, color),
                                    onSaveCodeFgColor: (color) => setCodeFgColor(s.id, l.id, color),
                                    onOpenColorPicker: () => setColorPickerTarget({ sectionId: s.id, lookId: l.id, pids: l.pids, lookIdx: s.looks.indexOf(l) }),
                                    })}
                                  </div>
                                ))}
                              </div>
                            </td>
                            );
                          })}
                        </tr>
                        );
                      })}
                    </tbody>
                  </table>
                  </div>
                  </div>
                  </div>
                );
              })}
              {s.looks.length > 0 && (
                <button
                  onClick={() => setPicker({ sectionId: s.id })}
                  className="flex w-full items-center justify-center gap-1 border border-dashed border-edge-strong py-2 text-[11.5px] text-ink-faint hover:border-edge hover:text-ink-primary print:hidden"
                >
                  <Plus size={12} /> 新坑位
                </button>
              )}
              {s.looks.length === 0 && (
                <button
                  onClick={() => setPicker({ sectionId: s.id })}
                  className="flex w-full items-center justify-center border border-dashed border-edge-strong py-8 text-[12px] text-ink-faint hover:border-edge hover:text-ink-primary print:hidden"
                >
                  <Plus size={13} className="mr-1" /> 「{s.label}」还没有坑位，点击选款
                </button>
              )}
            </div>
          );
        })}
      </div>

      {picker && pickerSection && (
        <LookPicker
          sectionLabel={pickerSection.label}
          mode={picker.lookIdx !== undefined ? 'append' : 'new'}
          initialCustomProducts={tray?.customProducts}
          onConfirm={(pids, customItems) => addLooks(picker.sectionId, pids, picker.lookIdx, customItems)}
          onClose={() => setPicker(null)}
        />
      )}

      {fabricPicker && (() => {
        // 批量查询：一次性把坑位里所有 pid 都传给 fabric_Q
        const fpSection = tray.sections.find((x) => x.id === fabricPicker.sectionId);
        const fpLook = fpSection?.looks.find((y) => y.id === fabricPicker.lookId);
        const fpPids = fpLook?.pids || [fabricPicker.pid];
        // 商品名称里勾过的颜色（含手动添加的）：fabric_Q 只展示这些成衣颜色的面料行
        const fpColors = tray.colorOverrideByLook?.[fabricPicker.lookId]
          ? splitColorText(tray.colorOverrideByLook[fabricPicker.lookId])
          : [];
        const fpColorsParam = fpColors.length > 0 ? `&colors=${encodeURIComponent(fpColors.join(','))}` : '';
        function prefillFabricQ() {
          const win = fabricIframeRef.current?.contentWindow;
          if (!win) return;
          win.postMessage({
            type: 'fabric-prefill',
            codes: fpPids.map((p) => p.toUpperCase()),
            autoSubmit: false,
          }, window.location.origin);
        }
        // 聚合所有 pid 的 noRestock 计数（占位标记且该款已有真实面料时不算数，跟面料格渲染口径一致）
        const totalNoRestock = fpPids.reduce((n, pid) => {
          const p = fullById(pid);
          const allItems = (tray.noRestockItems || []).filter((it) => it.pid.toLowerCase() === pid.toLowerCase());
          const ov0 = tray.fabricOverrides?.[pid];
          const hasRealFabric = Boolean((ov0 ?? '').trim() || (!isFabricNoise(p?.fabric) && (p?.fabric ?? '').trim()));
          return n + effectiveNoRestockItems(allItems, hasRealFabric).length;
        }, 0);
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-0 sm:p-3">
            <div className="absolute inset-0 bg-black/40" onClick={() => setFabricPicker(null)} />
            <div style={{ zIndex: 10, position: 'relative' }} role="dialog" aria-modal="true" aria-label="面料或翻单信息" className="tray-iframe-dialog flex h-[100dvh] w-full sm:h-[92vh] sm:w-[95vw] max-w-[1480px] flex-col border-0 sm:border border-edge bg-surface-card shadow-2xl rounded-none sm:rounded-lg overflow-hidden">
              <div className="flex items-center justify-between border-b border-edge px-3 py-2 sm:px-5 sm:py-3">
                <div>
                  <div className="text-[13px] font-bold">
                    查询面料 · {fpPids.length > 1 ? `${fpPids.length} 个款号` : (PRODUCTS.find((x) => x.id === fabricPicker.pid)?.name ?? fabricPicker.pid)}
                  </div>
                  <div className="mt-0.5 text-[11px] text-ink-muted">
                    {fpPids.map((p) => p.toUpperCase()).join(' / ')} · 自动按款号搜索 → 勾选底部 SKC 标记「无面料不翻单」
                  </div>
                </div>
                <button onClick={() => setFabricPicker(null)} aria-label="关闭面料信息" className="rounded-md p-1.5 hover:bg-surface-subtle">
                  <X size={16} />
                </button>
              </div>
              <div className="relative flex-1 w-full min-h-[360px] flex flex-col bg-surface-card overflow-hidden">
                {fabricIframeLoading && (
                  <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-surface-card/95 backdrop-blur-[1px]">
                    <div className="flex flex-col items-center gap-3 p-6 rounded-xl border border-edge bg-surface-card shadow-lg text-center max-w-[360px]">
                      <span className="inline-block h-8 w-8 animate-spin rounded-full border-3 border-edge-strong border-t-action-link" />
                      <div>
                        <div className="text-[13px] font-semibold text-ink-primary">
                          正在查询面料与库存…
                        </div>
                        <div className="mt-1 text-[11.5px] text-ink-muted font-mono">
                          {fpPids.join(' / ')}
                        </div>
                      </div>
                    </div>
                  </div>
                )}
                <iframe
                  key="fabric-q-iframe"
                  ref={fabricIframeRef}
                  src={`${FABRIC_BASE}/index.html?codes=${fpPids.map((p) => p.toUpperCase()).join(',')}${fpColorsParam}`}
                  className="flex-1 w-full border-0"
                  title="fabric_Q 面料查询"
                  onLoad={() => {
                    setFabricIframeLoading(false);
                    setTimeout(prefillFabricQ, 100);
                  }}
                />
              </div>
              {/* 底部说明：勾选操作在 fabric_Q 内部完成（结果表格最右列「翻单」checkbox） */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between border-t border-edge bg-surface-subtle px-3 py-2 sm:px-5 sm:py-2.5 text-[11px] sm:text-[11.5px] gap-1 sm:gap-2">
                <span className="text-ink-secondary">
                  提示：fabric_Q 结果表格最右列「翻单」checkbox 可标记「无面料不翻单」（SKC 级）
                </span>
                <span className="text-ink-muted">
                  本坑位已标记 {totalNoRestock} 个 SKC
                </span>
              </div>
            </div>
          </div>
        );
      })()}



      {restockPicker && (() => {
        const rpSection = tray.sections.find((x) => x.id === restockPicker.sectionId);
        const rpLook = rpSection?.looks.find((y) => y.id === restockPicker.lookId);
        const rpPids = rpLook?.pids || [];
        // 商品名称里勾过的颜色（含手动添加的）：翻单计划只展示这些颜色的 SKC
        const rpColors = tray.colorOverrideByLook?.[restockPicker.lookId]
          ? splitColorText(tray.colorOverrideByLook[restockPicker.lookId])
          : [];
        const rpColorsParam = rpColors.length > 0 ? `&colors=${encodeURIComponent(rpColors.join(','))}` : '';
        function prefillSales() {
          const win = salesIframeRef.current?.contentWindow;
          if (!win) return;
          // 样衣行（驼色等）不落 fabric_Q 的 Supabase，重开弹窗时由货盘侧把上次同步的批次回传回填
          const sampleItems = (tray.sampleRestockItems || [])
            .filter((it) => rpPids.includes(it.pdt))
            .map((it) => ({ pdt: it.pdt.toUpperCase(), skc: it.skc.toUpperCase(), pieces: it.pieces, days: it.days }));
          win.postMessage({
            type: 'restock-prefill',
            pids: rpPids.map((p) => p.toUpperCase()),
            autoSelect: true,
            items: sampleItems,
          }, window.location.origin);
        }
        function openInNewTab() {
          const url = `${FABRIC_BASE}/sales.html?pids=${rpPids.map((p) => p.toUpperCase()).join(',')}${rpColorsParam}`;
          window.open(url, '_blank', 'noopener,noreferrer');
          setRestockPicker(null);
        }
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-0 sm:p-3">
            <div className="absolute inset-0 bg-black/40" onClick={() => setRestockPicker(null)} />
            <div style={{ zIndex: 10, position: 'relative' }} role="dialog" aria-modal="true" aria-label="面料或翻单信息" className="tray-iframe-dialog flex h-[100dvh] w-full sm:h-[92vh] sm:w-[95vw] max-w-[1480px] flex-col border-0 sm:border border-edge bg-surface-card shadow-2xl rounded-none sm:rounded-lg overflow-hidden">
              <div className="flex items-center justify-between border-b border-edge px-3 py-2 sm:px-5 sm:py-3">
                <div>
                  <div className="text-[13px] font-bold">
                    翻单计划 · {rpPids.length} 个款号
                  </div>
                  <div className="mt-0.5 text-[11px] text-ink-muted">
                    {rpPids.map((p) => p.toUpperCase()).join(' / ')} · 已自动搜索并勾选
                  </div>
                </div>
                <button onClick={() => setRestockPicker(null)} aria-label="关闭翻单信息" className="rounded-md p-1.5 hover:bg-surface-subtle">
                  <X size={16} />
                </button>
              </div>
              <SampleMaterialsPanel pids={rpPids} colors={rpColors} />
              <RestockStockPanel pids={rpPids} />
              <iframe
                key="restock-iframe"
                ref={salesIframeRef}
                src={`${FABRIC_BASE}/sales.html?iframe=1&pids=${rpPids.map((p) => p.toUpperCase()).join(',')}${rpColorsParam}`}
                className="flex-1 w-full border-0"
                title="翻单计划"
                onLoad={() => {
                  // 跨域 iframe 加载后：先 focus 让表单可用，再 postMessage prefill
                  const frame = salesIframeRef.current;
                  if (frame) {
                    try { frame.contentWindow?.focus(); } catch { /* cross-origin, ignore */ }
                  }
                  setTimeout(prefillSales, 400);
                }}
              />
              <div className="flex items-center justify-between border-t border-edge bg-surface-subtle px-5 py-2.5 text-[11.5px]">
                <span className="text-ink-secondary">
                  提示：左侧勾选款号 → 右侧填写翻单 → 点「确认翻单信息并同步至货盘」自动回写
                </span>
                <div className="flex items-center gap-2">
                  <button
                    onClick={openInNewTab}
                    className="rounded border border-edge-strong px-3 py-1 text-[11.5px] hover:border-edge"
                    title="在新窗口打开（输入框失焦时使用）"
                  >
                    在新窗口打开
                  </button>
                  <button
                    onClick={() => setRestockPicker(null)}
                    className="rounded border border-edge-strong px-3 py-1 text-[11.5px] hover:border-edge"
                  >
                    关闭
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {importOpen && (
        <ImportSlotsDialog
          tray={tray}
          trays={trays}
          onClose={() => setImportOpen(false)}
          onImport={(source, sectionIds, includeOverrides) => {
            const preview = importSlotsFromTray(tray, source, { sectionIds, includeOverrides }, newId);
            upd((t) => importSlotsFromTray(t, source, { sectionIds, includeOverrides }, newId).tray);
            toast.success(`已从「${source.name}」导入 ${preview.addedLooks} 个坑位（${preview.addedPids} 款）`);
            setImportOpen(false);
          }}
        />
      )}

      {/* 坑位主图与多图管理弹窗：所有款式均支持独立上传自传主图 */}
      {coverMenu && (
        <CoverMenuDialog
          target={coverMenu}
          tray={tray}
          fullByIdWithSize={fullByIdWithSize}
          readOnly={readOnly}
          onClose={() => setCoverMenu(null)}
          onSetCover={(sectionId, lookId, pid) => setCover(sectionId, lookId, pid)}
          onSetPidUserImg={(sectionId, lookId, pid, url) => setPidUserImg(sectionId, lookId, pid, url)}
          onSetRestockShortName={(sectionId, lookId, pid, val) => setRestockShortName(sectionId, lookId, pid, val)}
          onRemovePid={(sectionId, lookId, pid) => removePid(sectionId, lookId, pid)}
        />
      )}

      {/* 删除款号弹窗 */}
      {deletePidTarget && (
        <DeletePidDialog
          target={deletePidTarget}
          tray={tray}
          fullByIdWithSize={fullByIdWithSize}
          onClose={() => setDeletePidTarget(null)}
          onRemoveSingle={removePid}
          onRemoveMultiple={removePids}
          onDeleteLook={deleteLook}
        />
      )}

      {/* 修改记录抽屉：谁、什么时间、改了什么 */}
      {showLog && tray && (
        <div className="fixed inset-0 z-50 print:hidden" onClick={() => setShowLog(false)}>
          <div className="absolute inset-0 bg-black/30" />
          <div
            role="dialog" aria-modal="true" aria-label="修改记录" className="tray-history absolute right-0 top-0 flex h-full w-[380px] flex-col border-l border-edge bg-surface-card shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-edge px-4 py-3">
              <div className="text-[13px] font-medium text-ink-primary">
                修改记录 · {tray.name}
              </div>
              <button onClick={() => setShowLog(false)} className="rounded p-1 hover:bg-surface-subtle" title="关闭">
                <X size={15} />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto px-4 py-3">
              {logLoading ? (
                <div className="py-10 text-center text-[12px] text-ink-muted">加载中…</div>
              ) : logEntries.length === 0 ? (
                <div className="py-10 text-center text-[12px] text-ink-muted">暂无修改记录</div>
              ) : (
                <ul className="space-y-2">
                  {logEntries.map((e) => {
                    const d = new Date(e.at);
                    const time = Number.isNaN(d.getTime())
                      ? e.at
                      : `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
                    return (
                      <li key={e.id} className="rounded-md border border-edge px-3 py-2 text-[12px]">
                        <div className="flex items-center justify-between">
                          <span className="font-medium text-ink-primary">{e.user || '匿名'}</span>
                          <span className="text-[11px] text-ink-muted">{time}</span>
                        </div>
                        <div className="mt-0.5 text-ink-secondary">
                          <span className="mr-1 rounded bg-surface-subtle px-1 py-0.5 text-[11px]">{e.action}</span>
                          {e.detail}
                        </div>
                        {e.change && (
                          <div className="mt-0.5 break-all font-mono text-[11px] leading-4 text-ink-muted">{e.change}</div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
            <div className="border-t border-edge px-4 py-2 text-right">
              <button
                onClick={() => {
                  setLogLoading(true);
                  fetchTrayLog(tray.id, 200)
                    .then((r) => setLogEntries(r.entries || []))
                    .catch(() => setLogEntries([]))
                    .finally(() => setLogLoading(false));
                }}
                className="rounded-md border border-edge-strong px-3 py-1 text-[12px] hover:border-edge"
              >
                刷新
              </button>
            </div>
          </div>
        </div>
      )}

      {colorPickerTarget && (
        <CodeColorPickerDialog
          target={colorPickerTarget}
          tray={tray}
          readOnly={readOnly}
          onClose={() => setColorPickerTarget(null)}
          onSetBgColor={(c) => setCodeBgColor(colorPickerTarget.sectionId, colorPickerTarget.lookId, c)}
          onSetFgColor={(c) => setCodeFgColor(colorPickerTarget.sectionId, colorPickerTarget.lookId, c)}
          onReset={() => {
            setCodeBgColor(colorPickerTarget.sectionId, colorPickerTarget.lookId, '');
            setCodeFgColor(colorPickerTarget.sectionId, colorPickerTarget.lookId, '');
          }}
        />
      )}

      {lookColorPicker && (
        <LookColorDialog
          key={lookColorPicker.lookId}
          target={lookColorPicker}
          tray={tray}
          resolveProduct={fullByIdWithCost}
          sampleColorsByPid={sampleColorsByCode}
          skcsByPid={skcsByCode}
          codesByLook={tray.colorCodesByLook?.[lookColorPicker.lookId]}
          fgByLook={tray.colorFgByLook?.[lookColorPicker.lookId]}
          onSave={(v, codes, fgColors) => setColorOverride(lookColorPicker.sectionId, lookColorPicker.lookId, v, codes, fgColors)}
          onClose={() => setLookColorPicker(null)}
        />
      )}

      {tray && (
        <PrintSettingsDialog
          open={printDialogOpen}
          onOpenChange={setPrintDialogOpen}
          title={`货盘打印设置 - ${tray.name}`}
          showHideBackupOption={true}
        />
      )}
    </div>
  );
}
