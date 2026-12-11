import { useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { fetchWeather, fetchSceneRules, readWeatherCache, writeWeatherCache, type CityWeather, type WeatherDay } from '../data/api';
import { getSolarTermContext } from '../lib/solarTerms';
import { evaluateSceneRules, type SceneHit } from '../lib/sceneHits';

// 设计 token 取值（tailwind.config.js），canvas 无法直接用 className
const C = {
  ink: '#1C1B18',
  muted: '#8A877F',
  faint: '#B5B2A8',
  edge: '#E8E6E0',
  strong: '#D8D5CC',
  card: '#FFFFFF',
  subtle: '#F3F1EA',
  link: '#2E5FA3',
  bar: '#C9BFA6',
  bar2: '#B7C4B0',
  danger: '#B4452F',
  connect: '#6B8060',
  band: 'rgba(183,196,176,0.32)',
};

type Range = 7 | 16 | 40;

// 17–40 天来自 EC46 集合统计：实线=16天数值预报，虚线=长期集合中位数，
// 阴影=P10–P90 区间；长期段不展示确定性的天气现象/湿度/风力/紫外线。
const isLong = (d: WeatherDay) => d.source === 'longterm';
const precipOf = (d: WeatherDay) => (isLong(d) ? d.precipProbability ?? null : d.precip);
const bandOf = (d: WeatherDay): [number, number] | null =>
  d.tempMaxP10 != null && d.tempMaxP90 != null ? [d.tempMaxP10, d.tempMaxP90] : null;
const dateLabelStep = (n: number) => (n > 20 ? 5 : n > 12 ? 2 : 1);

function useCanvas(draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const render = () => {
      const dpr = window.devicePixelRatio || 1;
      const w = cv.clientWidth;
      const h = cv.clientHeight;
      cv.width = w * dpr;
      cv.height = h * dpr;
      const ctx = cv.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      draw(ctx, w, h);
    };
    render();
    const ro = new ResizeObserver(render);
    ro.observe(cv);
    return () => ro.disconnect();
  }, [draw]);
  return ref;
}

const PAD = { l: 34, r: 10, t: 12, b: 22 };

function TempChart({ forecast }: { forecast: WeatherDay[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const draw = (ctx: CanvasRenderingContext2D, w: number, h: number) => {
    const iw = w - PAD.l - PAD.r;
    const ih = h - PAD.t - PAD.b;
    const bands = forecast.map(bandOf).filter((b): b is [number, number] => b != null);
    const maxT = Math.max(...forecast.map((d) => d.tempMax), ...bands.map((b) => b[1])) + 2;
    const minT = Math.min(...forecast.map((d) => d.tempMin), ...bands.map((b) => b[0])) - 2;
    const x = (i: number) => PAD.l + (iw * (i + 0.5)) / forecast.length;
    const y = (t: number) => PAD.t + ih * (1 - (t - minT) / (maxT - minT));

    ctx.font = '10px sans-serif';
    // 网格 + Y 轴刻度
    for (let t = Math.ceil(minT / 5) * 5; t <= maxT; t += 5) {
      ctx.strokeStyle = C.edge;
      ctx.beginPath();
      ctx.moveTo(PAD.l, y(t));
      ctx.lineTo(w - PAD.r, y(t));
      ctx.stroke();
      ctx.fillStyle = C.faint;
      ctx.textAlign = 'right';
      ctx.fillText(`${t}°`, PAD.l - 5, y(t) + 3);
    }
    // X 轴日期（按天数抽稀，40 天时每 5 天一个刻度）
    ctx.textAlign = 'center';
    const step = dateLabelStep(forecast.length);
    forecast.forEach((d, i) => {
      if (i % step === 0 || i === forecast.length - 1) {
        ctx.fillStyle = C.faint;
        ctx.fillText(d.date.slice(5), x(i), h - 7);
      }
    });
    // 长期段：P10–P90 区间阴影（只覆盖集合统计的日期）
    const ltIdx = forecast.map((d, i) => (isLong(d) ? i : -1)).filter((i) => i >= 0);
    if (ltIdx.length > 0) {
      ctx.beginPath();
      let started = false;
      for (const i of ltIdx) {
        const b = bandOf(forecast[i]);
        if (!b) continue;
        const px = x(i);
        const py = y(b[1]);
        if (started) ctx.lineTo(px, py);
        else {
          ctx.moveTo(px, py);
          started = true;
        }
      }
      for (let k = ltIdx.length - 1; k >= 0; k--) {
        const b = bandOf(forecast[ltIdx[k]]);
        if (!b) continue;
        ctx.lineTo(x(ltIdx[k]), y(b[0]));
      }
      ctx.closePath();
      ctx.fillStyle = C.band;
      ctx.fill();
    }
    // 最高温/最低温：16 天预报实线，长期集合中位数虚线（衔接处首尾相连）
    const firstLong = forecast.findIndex(isLong);
    const seg = (key: 'tempMax' | 'tempMin', color: string, from: number, to: number, dash: boolean) => {
      if (from < 0 || to < from) return;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.6;
      ctx.setLineDash(dash ? [4, 3] : []);
      ctx.beginPath();
      for (let i = from; i <= to; i++) {
        const px = x(i);
        const py = y(forecast[i][key]);
        if (i === from) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
      ctx.setLineDash([]);
    };
    const solidEnd = firstLong < 0 ? forecast.length - 1 : firstLong;
    seg('tempMax', C.ink, 0, solidEnd, false);
    seg('tempMin', C.faint, 0, solidEnd, false);
    seg('tempMax', C.connect, firstLong, forecast.length - 1, true);
    seg('tempMin', C.bar2, firstLong, forecast.length - 1, true);
    // 数据点
    forecast.forEach((d, i) => {
      ctx.fillStyle = isLong(d) ? C.connect : C.ink;
      ctx.beginPath();
      ctx.arc(x(i), y(d.tempMax), isLong(d) ? 1.6 : 2, 0, Math.PI * 2);
      ctx.fill();
    });
    ctx.fillStyle = C.ink;
    ctx.textAlign = 'left';
    ctx.fillText(`最高 ${forecast[0].tempMax}°`, x(0) + 4, y(forecast[0].tempMax) - 6);
    const li = forecast.length - 1;
    ctx.textAlign = 'right';
    ctx.fillText(`最低 ${forecast[li].tempMin}°`, x(li) - 4, y(forecast[li].tempMin) + 12);

    // 悬停：竖向参考线 + 双点高亮 + 温度浮层
    if (hover != null && forecast[hover]) {
      const d = forecast[hover];
      ctx.strokeStyle = C.strong;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(x(hover), PAD.t);
      ctx.lineTo(x(hover), PAD.t + ih);
      ctx.stroke();
      ctx.setLineDash([]);
      for (const [key, color] of [['tempMax', C.ink], ['tempMin', C.faint]] as const) {
        ctx.fillStyle = '#fff';
        ctx.beginPath();
        ctx.arc(x(hover), y(d[key]), 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.6;
        ctx.stroke();
      }
      // 浮层：日期 + 最高/最低温（长期段附 P10–P90 区间），靠右时翻转避免溢出
      const b = bandOf(d);
      const lines = [
        `${d.date} ${d.week} · ${isLong(d) ? `长期集合 · 第${d.leadDays}天` : '16天数值预报'}`,
        `最高 ${d.tempMax}°C · 最低 ${d.tempMin}°C`,
      ];
      if (b) lines.push(`P10–P90 ${b[0]}~${b[1]}°C`);
      if (isLong(d)) lines.push(`降水概率 ${d.precipProbability ?? '—'}%（≥1mm）`);
      else lines.push(`降水概率 ${d.precip ?? '—'}%`);
      ctx.font = '11px sans-serif';
      const tw = Math.max(...lines.map((s) => ctx.measureText(s).width)) + 16;
      const th = lines.length * 16 + 10;
      let bx = x(hover) + 10;
      if (bx + tw > w - PAD.r) bx = x(hover) - tw - 10;
      const by = Math.max(PAD.t, Math.min(y(d.tempMax) - th - 8, h - PAD.b - th));
      ctx.fillStyle = C.ink;
      ctx.beginPath();
      ctx.roundRect(bx, by, tw, th, 4);
      ctx.fill();
      ctx.fillStyle = '#FFFFFF';
      ctx.textAlign = 'left';
      lines.forEach((s, i) => ctx.fillText(s, bx + 8, by + 16 + i * 16));
    }
  };
  const ref = useCanvas(draw);
  const onMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const iw = rect.width - PAD.l - PAD.r;
    const rel = e.clientX - rect.left - PAD.l;
    const i = Math.round(((rel / iw) * forecast.length - 0.5));
    setHover(Math.max(0, Math.min(forecast.length - 1, i)));
  };
  return (
    <canvas
      ref={ref}
      className="h-56 w-full cursor-crosshair"
      onMouseMove={onMove}
      onMouseLeave={() => setHover(null)}
    />
  );
}

function PrecipChart({ forecast }: { forecast: WeatherDay[] }) {
  const draw = (ctx: CanvasRenderingContext2D, w: number, h: number) => {
    const iw = w - PAD.l - PAD.r;
    const ih = h - PAD.t - PAD.b;
    const x = (i: number) => PAD.l + (iw * (i + 0.5)) / forecast.length;
    const bw = Math.min(18, (iw / forecast.length) * 0.55);
    const y = (p: number) => PAD.t + ih * (1 - p / 100);

    ctx.font = '10px sans-serif';
    for (let p = 0; p <= 100; p += 25) {
      ctx.strokeStyle = C.edge;
      ctx.beginPath();
      ctx.moveTo(PAD.l, y(p));
      ctx.lineTo(w - PAD.r, y(p));
      ctx.stroke();
      ctx.fillStyle = C.faint;
      ctx.textAlign = 'right';
      ctx.fillText(`${p}%`, PAD.l - 5, y(p) + 3);
    }
    // 雨天口径线（30%）
    ctx.strokeStyle = C.strong;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(PAD.l, y(30));
    ctx.lineTo(w - PAD.r, y(30));
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = C.muted;
    ctx.textAlign = 'left';
    ctx.fillText('雨天口径 30%', PAD.l + 4, y(30) - 4);

    ctx.textAlign = 'center';
    const step = dateLabelStep(forecast.length);
    forecast.forEach((d, i) => {
      const v = precipOf(d);
      if (v == null) return;
      const long = isLong(d);
      ctx.fillStyle = long ? C.bar2 : v > 30 ? C.link : C.bar;
      ctx.fillRect(x(i) - bw / 2, y(v), bw, PAD.t + ih - y(v));
      if (i % step === 0 || i === forecast.length - 1) {
        ctx.fillStyle = C.faint;
        ctx.fillText(d.date.slice(5), x(i), h - 7);
      }
      if (v > 0 && (forecast.length <= 16 || i % 2 === 0)) {
        ctx.fillStyle = C.muted;
        ctx.fillText(String(Math.round(v)), x(i), y(v) - 3);
      }
    });
  };
  const ref = useCanvas(draw);
  return <canvas ref={ref} className="h-56 w-full" />;
}

function MetricCard({ label, value, unit, hint, tone = C.ink }: { label: string; value: string; unit: string; hint: string; tone?: string }) {
  return (
    <div className="border border-edge bg-surface-card p-5">
      <div className="text-[11px] text-ink-muted">{label}</div>
      <div className="mt-2 flex items-end gap-1.5">
        <span className="text-[34px] font-bold leading-none" style={{ color: tone }}>{value}</span>
        <span className="mb-0.5 text-[13px] text-ink-muted">{unit}</span>
      </div>
      <div className="mt-2 text-[11px] leading-4 text-ink-muted">{hint}</div>
    </div>
  );
}

const HIT_BADGE: Record<SceneHit['status'], { text: string; cls: string }> = {
  hit: { text: '命中', cls: 'bg-stage-connect-bg text-stage-connect-fg' },
  miss: { text: '未命中', cls: 'bg-surface-subtle text-ink-muted' },
  manual: { text: '人工判定', cls: 'bg-stage-peak-bg text-stage-peak-fg' },
};

export default function WeatherPage() {
  // 切 tab 会重新挂载：先同步读本地缓存秒开，再后台拉新（stale-while-revalidate）
  const initialWeather = typeof window !== 'undefined' ? readWeatherCache() : null;
  const [data, setData] = useState<CityWeather[] | null>(initialWeather?.cities ?? null);
  const [failed, setFailed] = useState<{ city: string; error: string }[]>(initialWeather?.failed ?? []);
  const [updateTime, setUpdateTime] = useState(initialWeather?.updateTime ?? '');
  const [loading, setLoading] = useState(initialWeather == null);
  const [refreshing, setRefreshing] = useState(false);
  const [city, setCity] = useState('上海');
  const [hits, setHits] = useState<SceneHit[]>([]);
  const [range, setRange] = useState<Range>(40);

  const load = async (fresh = false) => {
    if (fresh) setRefreshing(true);
    else if (data == null) setLoading(true);
    try {
      const [w, s] = await Promise.all([fetchWeather({ fresh }), fetchSceneRules()]);
      setData(w.cities);
      writeWeatherCache(w);
      setFailed(w.failed);
      setUpdateTime(w.updateTime);
      const target = w.cities.find((c) => c.name === city) ?? w.cities[0];
      if (target) setCity(target.name);
      setHits(evaluateSceneRules(s.rules, target ?? null));
    } catch (e: any) {
      // 已有缓存数据时静默（界面已展示旧数据）；只有无数据才报错
      if (data == null) toast.error('天气加载失败：' + e.message);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    load(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const current: CityWeather | null = useMemo(() => data?.find((c) => c.name === city) ?? null, [data, city]);

  // 图表/明细按 7/16/40 天切换；days40 已按日期合并，长期数据缺失时自然退化为 16 天
  const allDays: WeatherDay[] = current?.days40?.length ? current.days40 : current?.forecast ?? [];
  const visibleDays: WeatherDay[] = useMemo(() => allDays.slice(0, range), [allDays, range]);
  const hasLongterm = Boolean(current?.longterm?.available) && visibleDays.some(isLong);

  useEffect(() => {
    if (!current) return;
    fetchSceneRules().then((s) => setHits(evaluateSceneRules(s.rules, current)));
  }, [current]);

  const solar = useMemo(() => getSolarTermContext(undefined, current?.trends?.tempTrend ?? 'stable'), [current]);

  return (
    <div className="responsive-page weather-page mx-auto w-full max-w-[1440px] px-6 py-8 lg:px-10">
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-edge pb-6">
        <div>
          <div className="text-[12px] font-light tracking-[0.3em] text-ink-faint">05 /</div>
          <h1 className="mt-2 text-[28px] font-bold leading-none">天气面板</h1>
          <p className="mt-3 text-[13px] text-ink-muted">
            Open-Meteo 16 天数值预报 + ECMWF EC46 40 天集合预测（P10/P50/P90）+ 二十四节气中长期节奏；
            下方「场景规则命中」按配置后台阈值实时判定
          </p>
        </div>
        <div className="flex items-center gap-3 text-[11px] text-ink-muted">
          {updateTime && <span>更新于 {new Date(updateTime).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</span>}
          <button
            onClick={() => load(true)}
            disabled={refreshing}
            className="flex items-center gap-1.5 rounded-md bg-action-primary px-3.5 py-1.5 text-[12px] text-surface-card hover:opacity-90 disabled:opacity-40"
          >
            <RefreshCw size={12} className={refreshing ? 'animate-spin' : ''} />
            {refreshing ? '刷新中…' : '刷新'}
          </button>
        </div>
      </div>

      {loading ? (
        <div className="flex items-center justify-center gap-3 py-24 text-[13px] text-ink-muted">
          <span className="h-6 w-6 animate-spin rounded-full border-2 border-edge-strong border-t-action-primary" />
          正在加载天气…
        </div>
      ) : !current ? (
        <div className="py-24 text-center text-[13px] text-ink-muted">
          天气数据不可用{failed.length > 0 && `（${failed.map((f) => f.city).join('、')} 拉取失败）`}
        </div>
      ) : (
        <>
          {/* 二十四节气 · 中长期展望 */}
          <div className="mt-6 border border-edge bg-surface-card p-5">
            <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
              <div className="max-w-3xl">
                <div className="flex items-center gap-2">
                  <h3 className="text-[14px] font-bold">二十四节气 · 备货节奏</h3>
                  <span className="rounded-full bg-surface-subtle px-2 py-0.5 text-[11px] text-ink-secondary">
                    当前「{solar.current.name}」第 {solar.current.dayInTerm} 天 · {solar.seasonLabel}
                  </span>
                </div>
                <p className="mt-2 text-[12px] leading-5 text-ink-secondary">{solar.outlook}</p>
              </div>
              <div className="shrink-0">
                <div className="mb-1 text-[11px] font-medium text-ink-muted">近期节气节点</div>
                <ul className="space-y-0.5 text-[11.5px] text-ink-secondary">
                  {solar.upcoming.slice(0, 4).map((u) => (
                    <li key={u.name + u.date}>
                      {u.name} · {u.date.slice(5)}（{u.daysAway} 天后）
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </div>

          {/* 城市切换 */}
          <div className="mt-5 flex flex-wrap gap-1.5">
            {(data ?? []).map((c) => (
              <button
                key={c.name}
                onClick={() => setCity(c.name)}
                className={`rounded-md border px-4 py-1.5 text-[12.5px] transition-colors ${
                  city === c.name ? 'border-edge bg-action-primary text-surface-card' : 'border-edge-strong bg-surface-card text-ink-secondary hover:border-edge'
                }`}
              >
                {c.name}
              </button>
            ))}
          </div>

          {/* 预测区间切换 */}
          <div className="mt-5 flex flex-wrap items-center gap-2">
            <span className="text-[11.5px] text-ink-muted">预测区间</span>
            <div className="flex rounded-md border border-edge-strong bg-surface-card p-0.5">
              {([7, 16, 40] as Range[]).map((r) => (
                <button
                  key={r}
                  onClick={() => setRange(r)}
                  className={`rounded px-3 py-1 text-[12px] transition-colors ${
                    range === r ? 'bg-action-primary text-surface-card' : 'text-ink-secondary hover:bg-surface-subtle'
                  }`}
                >
                  {r} 天
                </button>
              ))}
            </div>
            <span className="text-[11px] text-ink-muted">
              1–16 天：数值预报（实线）；17–40 天：EC46 集合统计（虚线 + P10–P90 阴影），只表达趋势与概率
            </span>
          </div>

          {/* 概览指标 */}
          <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
            <MetricCard
              label="7天平均温度"
              value={String(current.trends?.avgTemp ?? '--')}
              unit="°C"
              tone={C.ink}
              hint={`${current.trends?.tempTrendDesc ?? ''} · 区间 ${current.trends?.avgTempMin}~${current.trends?.avgTempMax}°C`}
            />
            <MetricCard
              label="7天雨天数"
              value={String(current.trends?.rainDays ?? 0)}
              unit="天"
              tone={C.link}
              hint="降水概率 > 30% 记雨天（weather 项目口径）"
            />
            <MetricCard
              label="7天平均湿度"
              value={String(current.trends?.avgHumidity ?? '--')}
              unit="%"
              tone={C.connect}
              hint={`最高 ${current.trends?.hottestDay.tempMax ?? '--'}°C · 最低 ${current.trends?.coldestDay.tempMin ?? '--'}°C`}
            />
            <MetricCard
              label="未来天气分布"
              value={String(Object.keys(current.trends?.weatherTypes ?? {}).length)}
              unit="种"
              tone={C.bar}
              hint={Object.entries(current.trends?.weatherTypes ?? {}).map(([k, v]) => `${k}${v}天`).join(' · ')}
            />
          </div>

          {/* 40 天长期展望（EC46 集合统计） */}
          <div className="mt-4 border border-edge bg-surface-card p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-[13px] font-semibold">40 天长期展望</h3>
                <span className="rounded-full bg-surface-subtle px-2 py-0.5 text-[11px] text-ink-secondary">
                  {current.longterm?.model ?? 'ECMWF EC46'} · {current.longterm?.members ?? '—'} 个集合成员
                </span>
                {current.longterm?.stale && (
                  <span className="rounded-full bg-stage-peak-bg px-2 py-0.5 text-[11px] text-stage-peak-fg">历史缓存</span>
                )}
              </div>
              <div className="text-[11px] text-ink-muted">
                {current.longterm?.updatedAt && (
                  <span>长期数据更新于 {new Date(current.longterm.updatedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</span>
                )}
                {current.longterm?.expiresAt && (
                  <span> · 有效期至 {new Date(current.longterm.expiresAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</span>
                )}
              </div>
            </div>

            {!current.longterm?.available || !current.longterm.summary ? (
              <p className="mt-3 text-[12px] text-ink-muted">
                长期预测暂不可用（接口失败且无有效历史缓存），已降级为 16 天数值预报。
              </p>
            ) : (
              <>
                <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-3">
                  <div>
                    <div className="text-[11px] text-ink-muted">40 天最高温区间（P10–P90）</div>
                    <div className="mt-1 flex items-end gap-1">
                      <span className="text-[26px] font-bold leading-none text-ink-primary">
                        {current.longterm.summary.bandP10 ?? '—'}~{current.longterm.summary.bandP90 ?? '—'}
                      </span>
                      <span className="mb-0.5 text-[12px] text-ink-muted">°C</span>
                    </div>
                    <div className="mt-1.5 text-[11px] text-ink-muted">
                      P50 最高温 {current.longterm.summary.tempMaxMin ?? '—'}~{current.longterm.summary.tempMaxMax ?? '—'}°C ·
                      P50 最低温 {current.longterm.summary.tempMinMin ?? '—'}~{current.longterm.summary.tempMinMax ?? '—'}°C
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-ink-muted">平均降水概率</div>
                    <div className="mt-1 flex items-end gap-1">
                      <span className="text-[26px] font-bold leading-none" style={{ color: C.link }}>
                        {current.longterm.summary.avgPrecipProbability ?? '—'}
                      </span>
                      <span className="mb-0.5 text-[12px] text-ink-muted">%</span>
                    </div>
                    <div className="mt-1.5 text-[11px] text-ink-muted">
                      日降水 ≥ {current.longterm.precipThresholdMm}mm 的集合成员占比
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-ink-muted">周平均温度</div>
                    <div className="mt-1.5 space-y-1">
                      {(current.longterm.weekly ?? []).map((w) => (
                        <div key={w.start} className="flex items-center gap-2 text-[11.5px]">
                          <span className="w-24 shrink-0 text-ink-muted">{w.start.slice(5)}–{w.end.slice(5)}</span>
                          <span className="w-12 text-right font-semibold text-ink-primary">{w.avgTemp ?? '—'}°C</span>
                          <span className="text-[10.5px] text-ink-faint">
                            {w.bandP10 != null && w.bandP90 != null ? `P10–P90 ${w.bandP10}~${w.bandP90}°C` : '预报段'}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
                <p className="mt-3 text-[11px] leading-4 text-ink-muted">
                  长期预测来自集合预报：温度给 P50 与 P10–P90 区间，降水只给“达到阈值的成员占比”，
                  不展示确定性的天气现象/湿度/风力结论；越往后区间越宽属正常现象。
                </p>
              </>
            )}
          </div>

          {/* 图表 */}
          <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-2">
            <div className="border border-edge bg-surface-card p-5">
              <h3 className="mb-3 text-[13px] font-semibold">{range}日温度趋势</h3>
              <TempChart forecast={visibleDays} />
              <div className="mt-2 flex flex-wrap gap-4 text-[11px] text-ink-muted">
                <span className="flex items-center gap-1.5"><span className="inline-block h-[2px] w-4" style={{ background: C.ink }} /> 最高温（16天预报）</span>
                <span className="flex items-center gap-1.5"><span className="inline-block h-[2px] w-4" style={{ background: C.faint }} /> 最低温（16天预报）</span>
                <span className="flex items-center gap-1.5"><span className="inline-block h-[2px] w-4 border-t border-dashed" style={{ borderColor: C.connect }} /> 长期集合中位数（虚线）</span>
                <span className="flex items-center gap-1.5"><span className="inline-block h-2.5 w-4" style={{ background: C.band, border: `1px solid ${C.bar2}` }} /> P10–P90 区间</span>
              </div>
            </div>
            <div className="border border-edge bg-surface-card p-5">
              <h3 className="mb-3 text-[13px] font-semibold">{range}日降水概率</h3>
              <PrecipChart forecast={visibleDays} />
              <div className="mt-2 flex flex-wrap gap-4 text-[11px] text-ink-muted">
                <span className="flex items-center gap-1.5"><span className="inline-block h-2.5 w-2.5" style={{ background: C.link }} /> 预报雨天（&gt;30%）</span>
                <span className="flex items-center gap-1.5"><span className="inline-block h-2.5 w-2.5" style={{ background: C.bar }} /> 预报非雨天</span>
                <span className="flex items-center gap-1.5"><span className="inline-block h-2.5 w-2.5" style={{ background: C.bar2 }} /> 长期集合（≥{current.longterm?.precipThresholdMm ?? 1}mm 概率）</span>
              </div>
              {hasLongterm && (
                <p className="mt-2 text-[11px] text-ink-muted">
                  长期段为集合成员中“日降水 ≥ {current.longterm?.precipThresholdMm ?? 1}mm”的占比，不是确定性降水量。
                </p>
              )}
            </div>
          </div>

          {/* 预报明细（窄屏横向滚动）：1–16 天数数值预报 + 17–40 天集合统计 */}
          <div className="mt-4 border border-edge bg-surface-card">
            <div className="flex flex-wrap items-center justify-between gap-1 border-b border-edge px-5 py-3">
              <div className="text-[13px] font-semibold">{range}天预报明细</div>
              <div className="text-[11px] text-ink-muted">
                1–16 天：数值预报；17–40 天：EC46 集合统计（天气/湿度/风力/紫外线无集合口径，显示「—」）
              </div>
            </div>
            <div className="overflow-x-auto">
            <table className="w-full min-w-[780px] text-[12px]">
              <thead>
                <tr className="border-b border-edge-muted text-left text-[11px] text-ink-muted">
                  <th className="px-5 py-2 font-normal">日期</th>
                  <th className="px-2 py-2 font-normal">来源</th>
                  <th className="px-2 py-2 font-normal">天气</th>
                  <th className="px-2 py-2 text-right font-normal">温度</th>
                  <th className="px-2 py-2 text-right font-normal">降水</th>
                  <th className="px-2 py-2 text-right font-normal">湿度</th>
                  <th className="px-2 py-2 text-right font-normal">风力</th>
                  <th className="px-2 py-2 text-right font-normal">紫外线</th>
                </tr>
              </thead>
              <tbody>
                {visibleDays.map((d, i) => {
                  const long = isLong(d);
                  const b = bandOf(d);
                  const pp = precipOf(d);
                  return (
                    <tr key={d.date} className={`border-b border-edge-muted last:border-0 ${i === 0 ? 'bg-surface-subtle' : ''}`}>
                      <td className="px-5 py-2 text-ink-primary">
                        {d.date} {d.week}
                        {i === 0 && <span className="ml-2 rounded bg-action-primary px-1.5 py-0.5 text-[10px] text-surface-card">今天</span>}
                      </td>
                      <td className="px-2 py-2">
                        <span className={`rounded px-1.5 py-0.5 text-[10px] ${long ? 'bg-surface-subtle text-ink-secondary' : 'bg-stage-connect-bg text-stage-connect-fg'}`}>
                          {long ? '长期集合' : '16天预报'}
                        </span>
                      </td>
                      <td className="px-2 py-2 text-ink-secondary">{d.weather ?? '—'}</td>
                      <td className="px-2 py-2 text-right text-ink-primary">
                        {d.tempMin}~{d.tempMax}°C
                        {b && <div className="text-[10px] text-ink-faint">P10–P90 {b[0]}~{b[1]}°C</div>}
                      </td>
                      <td className="px-2 py-2 text-right" style={{ color: pp != null && pp > 30 ? C.link : C.ink }}>
                        {pp == null ? '—' : `${pp}%`}
                        {long && <div className="text-[10px] text-ink-faint">≥{current.longterm?.precipThresholdMm ?? 1}mm 成员占比</div>}
                      </td>
                      <td className="px-2 py-2 text-right text-ink-secondary">{d.humidity != null ? `${d.humidity}%` : '—'}</td>
                      <td className="px-2 py-2 text-right text-ink-secondary">{d.windScale != null ? `${d.windScale}级` : '—'}</td>
                      <td className="px-2 py-2 text-right text-ink-secondary">{d.uvIndex ?? '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            </div>
          </div>

          {/* 场景规则命中 */}
          <div className="mt-4 border border-edge bg-surface-card">
            <div className="flex items-center justify-between border-b border-edge px-5 py-3">
              <div className="text-[13px] font-semibold">场景规则命中（{city}）</div>
              <div className="text-[11px] text-ink-muted">阈值来自配置后台「场景规则库」，判定口径对齐 weather 项目配置</div>
            </div>
            <div className="divide-y divide-edge-muted">
              {hits.map((hit) => {
                const badge = HIT_BADGE[hit.status];
                return (
                  <div key={hit.key} className={`flex flex-wrap items-center gap-x-4 gap-y-1 px-5 py-3 ${hit.enabled ? '' : 'opacity-50'}`}>
                    <span className={`w-14 shrink-0 rounded-full px-2 py-0.5 text-center text-[11px] ${badge.cls}`}>{badge.text}</span>
                    <div className="w-40 shrink-0 text-[12.5px] font-semibold text-ink-primary">{hit.name}</div>
                    <div className="min-w-44 shrink-0 text-[11.5px] text-ink-secondary">
                      {hit.metric} <span className="text-ink-faint">/ 阈值 {hit.threshold}</span>
                    </div>
                    <div className="ml-auto text-right text-[11.5px] text-ink-muted">{hit.action}</div>
                  </div>
                );
              })}
            </div>
            <p className="border-t border-edge-muted px-5 py-2.5 text-[11px] text-ink-muted">
              命中只代表天气条件满足，实际提权/降权动作由商品侧按配置后台的动作文案执行；「人工判定」类规则（大促期 / 节庆）需结合日历。
            </p>
          </div>
        </>
      )}
    </div>
  );
}
