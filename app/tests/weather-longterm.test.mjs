// 天气 40 天长期预测：集合统计 / 按日期合并 / 降级口径。
// 长期接口（Open-Meteo Seasonal，ECMWF EC46）只给温度与降水概率：
// 温度用 P50 + P10/P90 区间，降水用“成员中 ≥ 阈值 的占比”，不伪造确定性天气。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  quantile,
  ensembleStats,
  precipProbability,
  mergeDays,
  weeklyAverages,
  summarizeLongterm,
  PRECIP_THRESHOLD_MM,
  LONGTERM_MODEL,
  LONGTERM_DAYS,
} from '../server/weather-client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.resolve(__dirname, '../server/weather-client.js'), 'utf8');

test('分位数：线性插值 P10/P50/P90', () => {
  const v = [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
  assert.equal(quantile(v, 0.5), 50);
  assert.equal(quantile(v, 0.1), 10);
  assert.equal(quantile(v, 0.9), 90);
  assert.deepEqual(ensembleStats(v), { p10: 10, p50: 50, p90: 90, members: 11 });
});

test('分位数：缺测成员被剔除；全缺测返回 null', () => {
  assert.deepEqual(ensembleStats([null, 10, undefined, 20, NaN]), { p10: 11, p50: 15, p90: 19, members: 2 });
  assert.deepEqual(ensembleStats([null, undefined]), { p10: null, p50: null, p90: null, members: 0 });
});

test('降水概率：按成员占比计算，阈值默认 1mm', () => {
  assert.equal(PRECIP_THRESHOLD_MM, 1);
  // 10 个成员，4 个 ≥1mm → 40%
  assert.equal(precipProbability([0, 0, 0, 0, 0, 0, 1, 2, 3, 5]), 40);
  // 0.9mm 不算
  assert.equal(precipProbability([0.9, 0.9, 1.2, 0.5]), 25);
  // 阈值可配置
  assert.equal(precipProbability([0.5, 1.2, 3], 2), 33);
  assert.equal(precipProbability([]), null);
});

const day = (date, extra = {}) => ({
  date,
  week: '周一',
  tempMax: 10,
  tempMin: 2,
  tempMaxP10: 7,
  tempMaxP90: 13,
  tempMinP10: 0,
  tempMinP90: 4,
  precip: null,
  precipProbability: 30,
  weather: null,
  humidity: null,
  windScale: null,
  uvIndex: null,
  sunrise: null,
  sunset: null,
  source: 'longterm',
  model: LONGTERM_MODEL,
  leadDays: 17,
  ...extra,
});

test('合并按日期而不是数组下标：1–16 天预报 + 17–40 天长期，连续且无重复', () => {
  const dates = Array.from({ length: 40 }, (_, i) => {
    const d = new Date(Date.UTC(2026, 11, 11 + i));
    return d.toISOString().slice(0, 10);
  });
  const forecast = dates.slice(0, 16).map((date) => day(date, { source: 'forecast', precip: 20, weather: '晴', leadDays: 0 }));
  const longterm = dates.slice(16).map((date, i) => day(date, { leadDays: 17 + i }));
  const merged = mergeDays(forecast, longterm);
  assert.equal(merged.length, 40);
  assert.deepEqual(merged.map((d) => d.date), dates);
  assert.equal(merged[15].source, 'forecast');
  assert.equal(merged[16].source, 'longterm');
  // 日期重叠时以数值预报为准
  const overlap = mergeDays(forecast, [day(dates[3], { tempMax: 99 })]);
  assert.equal(overlap[3].tempMax, 10);
  assert.equal(overlap.length, 16);
});

test('长期汇总：P10–P90 包络与 P50 温度范围', () => {
  const days = [day('2026-12-27', { tempMax: 9, tempMaxP10: 5, tempMaxP90: 14 }), day('2026-12-28', { tempMax: 12, tempMaxP10: 6, tempMaxP90: 18, tempMin: -1, tempMinP10: -3, tempMinP90: 2 })];
  const s = summarizeLongterm(days);
  assert.equal(s.days, 2);
  assert.equal(s.bandP10, 5);
  assert.equal(s.bandP90, 18);
  assert.equal(s.tempMaxMin, 9);
  assert.equal(s.tempMaxMax, 12);
  assert.equal(s.tempMinMin, -1);
  assert.equal(s.avgPrecipProbability, 30);
  // 全预报段时没有长期汇总
  assert.equal(summarizeLongterm([day('2026-12-11', { source: 'forecast' })]), null);
});

test('周平均：每 7 天一组，最后不足 7 天也保留', () => {
  const days = Array.from({ length: 40 }, (_, i) => day(`2026-12-${String(11 + i).padStart(2, '0')}`, { tempMax: 10 + i, tempMin: i }));
  const w = weeklyAverages(days);
  assert.equal(w.length, 6);
  assert.equal(w[0].days, 7);
  assert.equal(w[0].avgTempMax, 13);
  assert.equal(w[5].days, 5);
  assert.equal(w[5].start, days[35].date);
});

test('长期接口接线：EC46、40 天、6 小时独立缓存、并行拉取、失败可降级', () => {
  assert.ok(src.includes("SEASONAL_URL = 'https://seasonal-api.open-meteo.com/v1/seasonal'"), '长期接口地址');
  assert.ok(src.includes("models: 'ecmwf_ec46'"), 'EC46 模型');
  assert.ok(src.includes('forecast_days: String(LONGTERM_DAYS)'), '请求 40 天');
  assert.equal(LONGTERM_DAYS, 40);
  assert.ok(src.includes('SEASONAL_CACHE_TTL_MS = 6 * 60 * 60 * 1000'), '长期缓存 6 小时');
  assert.ok(src.includes('SEASONAL_MAX_STALE_MS'), '失败时允许回退有效历史缓存');
  assert.ok(src.includes('Promise.allSettled([\n    loadForecast({ fresh }),\n    loadSeasonal({ fresh }),'), '两个接口并行、独立失败');
  assert.ok(src.includes("state: 'unavailable'"), '长期失败时降级为 16 天');
  assert.ok(src.includes('seasonalPromise'), '长期刷新要单飞');
});

test('长期字段口径：不支持字段返回 null，不拿确定性天气冒充长期结论', () => {
  const fn = src.slice(src.indexOf('async function fetchSeasonalCity'), src.indexOf('// 按日期合并'));
  assert.ok(fn.includes('weather: null'), '长期天气现象为 null');
  assert.ok(fn.includes('humidity: null'), '长期湿度为 null');
  assert.ok(fn.includes('windScale: null'), '长期风力为 null');
  assert.ok(fn.includes('uvIndex: null'), '长期紫外线为 null');
  assert.ok(fn.includes('precipProbability: precipProbability(pr)'), '降水只给成员占比');
  assert.ok(fn.includes("source: 'longterm'"), '标注数据来源');
  assert.ok(fn.includes('model: LONGTERM_MODEL'), '标注模型');
  assert.ok(fn.includes('leadDays: i + 1'), '标注预测提前天数');
  assert.ok(fn.includes('fetchedAt'), '标注数据获取时间');
});

test('趋势分析语义不变：只用前 7 天确定性预报，长期数据不参与', () => {
  const fn = src.slice(src.indexOf('function analyzeTrends'), src.indexOf('// ---------- 缓存 ----------'));
  assert.ok(fn.includes('forecast.slice(0, 7)'), '趋势窗口仍是 7 天');
  assert.ok(fn.includes('+ 3') && fn.includes('- 3'), '±3°C 阈值不变');
  assert.ok(!fn.includes('precipProbability'), '不把长期概率混进 7 天雨天数');
});
