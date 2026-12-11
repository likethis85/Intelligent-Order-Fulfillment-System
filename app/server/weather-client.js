// 天气客户端：Open-Meteo 免费 API（无需 key），移植自 weather 项目 weather_service.py
//
// 两套数据并行拉取、彼此独立失败：
//   1) 16 天数值预报（api.open-meteo.com/v1/forecast）——确定性预报，1 小时缓存；
//   2) 40 天长期预测（seasonal-api.open-meteo.com/v1/seasonal，ECMWF EC46 集合预报）
//      ——只取集合成员自己算 P10/P50/P90 与降水概率，6 小时缓存。
// 合并口径：按日期合并（1~16 天用数值预报，17~40 天用集合统计），不按数组下标拼。
// 长期接口只返回温度与降水概率；天气现象/湿度/风力/紫外线/日出日落没有可靠的
// 集合统计口径，一律返回 null，不拿确定性结论冒充长期预测。
const BASE_URL = 'https://api.open-meteo.com/v1/forecast';
const SEASONAL_URL = 'https://seasonal-api.open-meteo.com/v1/seasonal';

export const WEATHER_CITIES = {
  北京: { lat: 39.904989, lon: 116.405285 },
  上海: { lat: 31.231706, lon: 121.472644 },
  广州: { lat: 23.125178, lon: 113.280637 },
  江苏: { lat: 32.060255, lon: 118.796877 },
  浙江: { lat: 30.274084, lon: 120.155070 },
};

const WMO_CODES = {
  0: '晴', 1: '多云', 2: '多云', 3: '阴', 45: '雾', 48: '雾凇',
  51: '毛毛雨', 53: '小雨', 55: '中雨', 56: '冻雨', 57: '冻雨',
  61: '小雨', 63: '中雨', 65: '大雨', 66: '冻雨', 67: '冻雨',
  71: '小雪', 73: '中雪', 75: '大雪', 77: '雪粒',
  80: '阵雨', 81: '阵雨', 82: '暴雨', 85: '阵雪', 86: '阵雪',
  95: '雷雨', 96: '雷雨伴冰雹', 99: '雷雨伴冰雹',
};

const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

export const LONGTERM_MODEL = 'ECMWF EC46';
export const FORECAST_MODEL = 'Open-Meteo 16天数值预报';
export const LONGTERM_DAYS = 40;
// 长期“有雨”口径：集合成员中日降水量 ≥ 阈值 的占比。默认 1mm，可用环境变量改。
export const PRECIP_THRESHOLD_MM = Number(process.env.WEATHER_PRECIP_THRESHOLD_MM) || 1;

// 风速 km/h → 蒲福风力等级（Open-Meteo 返回 km/h）
function windScale(kmh) {
  if (kmh == null) return '3';
  if (kmh < 1) return '0';
  if (kmh < 5.5) return '1';
  if (kmh < 11) return '2';
  if (kmh < 19) return '3';
  if (kmh < 28) return '4';
  if (kmh < 38) return '5';
  if (kmh < 49) return '6';
  if (kmh < 61) return '7';
  return '8';
}

function uvLevel(uv) {
  if (uv == null || uv < 0) return '0';
  if (uv < 3) return '1';
  if (uv < 6) return '3';
  if (uv < 8) return '5';
  if (uv < 11) return '7';
  return '10';
}

function wmoText(code) {
  return WMO_CODES[code] ?? '未知';
}

const round1 = (v) => (v == null ? null : Math.round(v * 10) / 10);

function weekOf(date) {
  return WEEKDAYS[(new Date(date + 'T00:00:00+08:00').getDay() + 6) % 7];
}

async function fetchCity(cityName) {
  const c = WEATHER_CITIES[cityName];
  if (!c) throw new Error(`不支持的城市: ${cityName}`);
  const daily = [
    'weather_code', 'temperature_2m_max', 'temperature_2m_min',
    'precipitation_probability_max', 'relative_humidity_2m_mean',
    'wind_speed_10m_max', 'uv_index_max', 'sunrise', 'sunset',
  ].join(',');
  const qs = new URLSearchParams({
    latitude: String(c.lat),
    longitude: String(c.lon),
    daily,
    timezone: 'Asia/Shanghai',
    forecast_days: '16',
  });
  const res = await fetch(`${BASE_URL}?${qs}`, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}`);
  const data = await res.json();
  const d = data.daily;
  if (!d || !Array.isArray(d.time)) throw new Error('Open-Meteo 未返回 daily 数据');

  const at = (arr, i) => (Array.isArray(arr) && i < arr.length ? arr[i] : null);
  const fetchedAt = new Date().toISOString();
  return d.time.map((date, i) => ({
    date,
    week: weekOf(date),
    tempMax: Math.round(at(d.temperature_2m_max, i) ?? 0),
    tempMin: Math.round(at(d.temperature_2m_min, i) ?? 0),
    weather: wmoText(at(d.weather_code, i)),
    precip: Math.round(at(d.precipitation_probability_max, i) ?? 0),
    humidity: Math.round(at(d.relative_humidity_2m_mean, i) ?? 50),
    windScale: windScale(at(d.wind_speed_10m_max, i)),
    uvIndex: uvLevel(at(d.uv_index_max, i)),
    sunrise: (at(d.sunrise, i) || '').slice(11, 16),
    sunset: (at(d.sunset, i) || '').slice(11, 16),
    // 数据来源标注（16 天预报段）
    source: 'forecast',
    model: FORECAST_MODEL,
    leadDays: i + 1,
    fetchedAt,
    tempMaxP10: null,
    tempMaxP90: null,
    tempMinP10: null,
    tempMinP90: null,
    precipProbability: null,
  }));
}

// ---------- 集合统计 ----------
// 线性插值分位数（type 7），比最近秩在 50 个成员上更平滑。
export function quantile(values, p) {
  const v = values.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (v.length === 0) return null;
  if (v.length === 1) return v[0];
  const pos = (v.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return v[lo] + (v[hi] - v[lo]) * (pos - lo);
}

export function ensembleStats(values) {
  return {
    p10: round1(quantile(values, 0.1)),
    p50: round1(quantile(values, 0.5)),
    p90: round1(quantile(values, 0.9)),
    members: values.filter((n) => Number.isFinite(n)).length,
  };
}

// 集合成员中日降水量 ≥ 阈值 的占比（%）；没有有效成员时返回 null。
export function precipProbability(values, thresholdMm = PRECIP_THRESHOLD_MM) {
  const valid = values.filter((n) => Number.isFinite(n));
  if (valid.length === 0) return null;
  return Math.round((valid.filter((v) => v >= thresholdMm).length / valid.length) * 100);
}

function memberFields(daily, field) {
  return Object.keys(daily).filter((k) => k.startsWith(`${field}_member`) && /_member\d+$/.test(k));
}

async function fetchSeasonalCity(cityName) {
  const c = WEATHER_CITIES[cityName];
  if (!c) throw new Error(`不支持的城市: ${cityName}`);
  const qs = new URLSearchParams({
    latitude: String(c.lat),
    longitude: String(c.lon),
    daily: 'temperature_2m_max,temperature_2m_min,temperature_2m_mean,precipitation_sum',
    models: 'ecmwf_ec46',
    forecast_days: String(LONGTERM_DAYS),
    timezone: 'Asia/Shanghai',
  });
  const res = await fetch(`${SEASONAL_URL}?${qs}`, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`Open-Meteo Seasonal HTTP ${res.status}`);
  const data = await res.json();
  const d = data.daily;
  if (!d || !Array.isArray(d.time)) throw new Error('Open-Meteo Seasonal 未返回 daily 数据');

  const at = (arr, i) => (Array.isArray(arr) && i < arr.length ? arr[i] : null);
  const pick = (field, i) =>
    memberFields(d, field).map((k) => at(d[k], i)).filter((n) => Number.isFinite(n));
  const fMax = memberFields(d, 'temperature_2m_max');
  const fMin = memberFields(d, 'temperature_2m_min');
  const fMean = memberFields(d, 'temperature_2m_mean');
  const fPrecip = memberFields(d, 'precipitation_sum');
  if (fMax.length === 0) throw new Error('EC46 未返回集合成员');

  const fetchedAt = new Date().toISOString();
  const days = d.time.map((date, i) => {
    const mx = pick('temperature_2m_max', i);
    const mn = pick('temperature_2m_min', i);
    const mean = pick('temperature_2m_mean', i);
    const pr = pick('precipitation_sum', i);
    const smx = ensembleStats(mx);
    const smn = ensembleStats(mn);
    const smean = ensembleStats(mean);
    return {
      date,
      week: weekOf(date),
      // P50（中位数）作为最可能值；区间用 P10~P90 表达不确定性
      tempMax: smx.p50,
      tempMin: smn.p50,
      tempMean: smean.p50,
      tempMaxP10: smx.p10,
      tempMaxP90: smx.p90,
      tempMinP10: smn.p10,
      tempMinP90: smn.p90,
      // 降水只给“达到阈值的成员占比”，不给确定性降水量
      precipProbability: precipProbability(pr),
      precip: null,
      weather: null,
      humidity: null,
      windScale: null,
      uvIndex: null,
      sunrise: null,
      sunset: null,
      source: 'longterm',
      model: LONGTERM_MODEL,
      leadDays: i + 1,
      fetchedAt,
    };
  });
  // 集合成员数挂在数组上（只在服务端用，不随 JSON 下发）
  days.members = fMax.length;
  return days;
}

// 按日期合并：1~16 天数值预报 + 17~40 天集合统计；同一天以数值预报为准。
export function mergeDays(forecast, longterm) {
  const byDate = new Map();
  for (const d of longterm || []) byDate.set(d.date, d);
  for (const d of forecast || []) byDate.set(d.date, d);
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

const avg = (arr) => (arr.length ? arr.reduce((s, v) => s + v, 0) / arr.length : null);

// 40 天周平均（每 7 天一组；最后不足 7 天也算一组）。
export function weeklyAverages(days) {
  const out = [];
  for (let i = 0; i < days.length; i += 7) {
    const chunk = days.slice(i, i + 7);
    const maxes = chunk.map((d) => d.tempMax).filter((v) => v != null);
    const mins = chunk.map((d) => d.tempMin).filter((v) => v != null);
    const probs = chunk.map((d) => d.precipProbability).filter((v) => v != null);
    const p90s = chunk.map((d) => d.tempMaxP90).filter((v) => v != null);
    const p10s = chunk.map((d) => d.tempMaxP10).filter((v) => v != null);
    out.push({
      start: chunk[0].date,
      end: chunk[chunk.length - 1].date,
      days: chunk.length,
      avgTempMax: round1(avg(maxes)),
      avgTempMin: round1(avg(mins)),
      avgTemp: round1((avg(maxes) + avg(mins)) / 2),
      bandP10: round1(p10s.length ? Math.min(...p10s) : null),
      bandP90: round1(p90s.length ? Math.max(...p90s) : null),
      precipProbabilityAvg: probs.length ? Math.round(avg(probs)) : null,
    });
  }
  return out;
}

// 长期部分汇总：P50 温度的整体范围 + P10~P90 包络。
export function summarizeLongterm(days) {
  const lt = (days || []).filter((d) => d.source === 'longterm');
  if (lt.length === 0) return null;
  const maxes = lt.map((d) => d.tempMax).filter((v) => v != null);
  const mins = lt.map((d) => d.tempMin).filter((v) => v != null);
  const p10s = lt.map((d) => d.tempMaxP10).filter((v) => v != null);
  const p90s = lt.map((d) => d.tempMaxP90).filter((v) => v != null);
  const probs = lt.map((d) => d.precipProbability).filter((v) => v != null);
  return {
    days: lt.length,
    from: lt[0].date,
    to: lt[lt.length - 1].date,
    tempMaxMin: maxes.length ? Math.min(...maxes) : null,
    tempMaxMax: maxes.length ? Math.max(...maxes) : null,
    tempMinMin: mins.length ? Math.min(...mins) : null,
    tempMinMax: mins.length ? Math.max(...mins) : null,
    bandP10: p10s.length ? Math.min(...p10s) : null,
    bandP90: p90s.length ? Math.max(...p90s) : null,
    avgPrecipProbability: probs.length ? Math.round(avg(probs)) : null,
  };
}

// 7 天窗口趋势分析（对齐 weather 项目 analyze_weather_trends）。
// 注意：只用前 7 天确定性预报，40 天集合数据不参与，避免改变既有趋势语义。
function analyzeTrends(forecast) {
  const window = forecast.slice(0, 7);
  if (window.length === 0) return null;
  const tempsMax = window.map((d) => d.tempMax);
  const tempsMin = window.map((d) => d.tempMin);
  let tempTrend = 'stable';
  if (tempsMax.length >= 2) {
    if (tempsMax[tempsMax.length - 1] > tempsMax[0] + 3) tempTrend = 'rising';
    else if (tempsMax[tempsMax.length - 1] < tempsMax[0] - 3) tempTrend = 'falling';
  }
  const trendDesc = { rising: '升温趋势', falling: '降温趋势', stable: '气温平稳' };
  const weatherTypes = {};
  for (const d of window) weatherTypes[d.weather] = (weatherTypes[d.weather] || 0) + 1;
  const avgArr = (arr) => arr.reduce((s, v) => s + v, 0) / arr.length;
  return {
    avgTempMax: Math.round(avgArr(tempsMax) * 10) / 10,
    avgTempMin: Math.round(avgArr(tempsMin) * 10) / 10,
    avgTemp: Math.round((avgArr(tempsMax) + avgArr(tempsMin)) / 2 * 10) / 10,
    tempTrend,
    tempTrendDesc: trendDesc[tempTrend],
    rainDays: window.filter((d) => d.precip > 30).length,
    weatherTypes,
    avgHumidity: Math.round(avgArr(window.map((d) => d.humidity)) * 10) / 10,
    hottestDay: window.reduce((a, b) => (b.tempMax > a.tempMax ? b : a)),
    coldestDay: window.reduce((a, b) => (b.tempMin < a.tempMin ? b : a)),
  };
}

// ---------- 缓存 ----------
let cache = null; // 16 天预报 { at, cities: Map<name, forecast>, failed: [] }
const CACHE_TTL_MS = 60 * 60 * 1000;

// 长期预测独立缓存：6 小时有效；失败时最多回退到 48 小时内的历史缓存。
let seasonalCache = null; // { at, cities: Map<name, days>, failed: [] }
const SEASONAL_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const SEASONAL_MAX_STALE_MS = 48 * 60 * 60 * 1000;
let seasonalPromise = null;

async function loadForecast({ fresh }) {
  if (!fresh && cache && Date.now() - cache.at < CACHE_TTL_MS) {
    return { ...cache, state: 'cache' };
  }
  const names = Object.keys(WEATHER_CITIES);
  const settled = await Promise.allSettled(names.map((n) => fetchCity(n)));
  const cities = new Map();
  const failed = [];
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') cities.set(names[i], r.value);
    else failed.push({ city: names[i], error: r.reason?.message || String(r.reason) });
  });
  if (cities.size === 0) {
    // 全失败时允许用仍在有效期内的旧缓存兜底，避免整个面板空白
    if (cache) return { ...cache, state: 'stale', failed };
    const err = new Error('所有城市天气拉取失败: ' + failed.map((f) => `${f.city} ${f.error}`).join('; '));
    err.failed = failed;
    throw err;
  }
  cache = { at: Date.now(), cities, failed };
  return { ...cache, state: 'live' };
}

async function loadSeasonal({ fresh }) {
  if (!fresh && seasonalCache && Date.now() - seasonalCache.at < SEASONAL_CACHE_TTL_MS) {
    return { ...seasonalCache, state: 'cache', stale: false };
  }
  if (seasonalPromise) return seasonalPromise;

  seasonalPromise = (async () => {
    const names = Object.keys(WEATHER_CITIES);
    const settled = await Promise.allSettled(names.map((n) => fetchSeasonalCity(n)));
    const cities = new Map();
    const failed = [];
    let ok = 0;
    settled.forEach((r, i) => {
      if (r.status === 'fulfilled') {
        cities.set(names[i], r.value);
        ok += 1;
      } else {
        failed.push({ city: names[i], error: r.reason?.message || String(r.reason) });
      }
    });
    if (ok === 0) {
      // 长期接口整体失败：有效历史缓存优先，过期太久就降级（只剩 16 天预报）
      if (seasonalCache && Date.now() - seasonalCache.at < SEASONAL_MAX_STALE_MS) {
        return { ...seasonalCache, state: 'stale', stale: true, failed };
      }
      return { at: 0, cities: new Map(), failed, state: 'unavailable', stale: true };
    }
    // 部分城市失败：沿用它上一轮的长期数据，别让单个城市掉成 16 天
    if (seasonalCache) {
      for (const [name, days] of seasonalCache.cities) {
        if (!cities.has(name)) cities.set(name, days);
      }
    }
    seasonalCache = { at: Date.now(), cities, failed };
    return { ...seasonalCache, state: failed.length ? 'partial' : 'live', stale: false };
  })();

  try {
    return await seasonalPromise;
  } finally {
    seasonalPromise = null;
  }
}

export async function getWeather({ fresh = false } = {}) {
  const [f, l] = await Promise.allSettled([
    loadForecast({ fresh }),
    loadSeasonal({ fresh }),
  ]);
  const seasonal = l.status === 'fulfilled'
    ? l.value
    : { at: 0, cities: new Map(), failed: [{ city: '*', error: l.reason?.message || String(l.reason) }], state: 'unavailable', stale: true };
  if (f.status === 'rejected') {
    // 16 天预报整体失败：长期数据还在就降级展示，否则按原逻辑报错
    if (seasonal.cities.size === 0) throw f.reason;
    return formatResult({ at: 0, cities: new Map(), failed: f.reason?.failed || [], state: 'unavailable' }, seasonal);
  }
  return formatResult(f.value, seasonal);
}

function formatResult(forecastCache, seasonal) {
  const { at, cities, failed, state: forecastState } = forecastCache;
  const seasonalAt = seasonal?.at || 0;
  const seasonalCities = seasonal?.cities || new Map();
  const seasonalState = seasonal?.state || 'unavailable';

  const names = [...new Set([...cities.keys(), ...seasonalCities.keys()])];
  // 保持城市配置顺序
  names.sort((a, b) => Object.keys(WEATHER_CITIES).indexOf(a) - Object.keys(WEATHER_CITIES).indexOf(b));

  const cityResults = names.map((name) => {
    const forecastDays = cities.get(name) || [];
    const allLongterm = seasonalCities.get(name) || [];
    const lastForecastDate = forecastDays.length ? forecastDays[forecastDays.length - 1].date : '';
    // 长期展示段严格从数值预报之后开始；没有数值预报时（降级）才整段使用
    const longtermDays = lastForecastDate
      ? allLongterm.filter((d) => d.date > lastForecastDate)
      : allLongterm;
    const days40 = mergeDays(forecastDays, longtermDays);
    const available = longtermDays.length > 0;
    return {
      name,
      forecast: forecastDays,
      trends: analyzeTrends(forecastDays),
      days40,
      longterm: {
        available,
        source: available ? seasonalState : 'unavailable',
        stale: Boolean(seasonal?.stale),
        model: LONGTERM_MODEL,
        members: allLongterm.members || null,
        precipThresholdMm: PRECIP_THRESHOLD_MM,
        days: longtermDays,
        summary: summarizeLongterm(days40),
        weekly: weeklyAverages(days40),
        updatedAt: available && seasonalAt ? new Date(seasonalAt).toISOString() : null,
        expiresAt: available && seasonalAt ? new Date(seasonalAt + SEASONAL_CACHE_TTL_MS).toISOString() : null,
      },
    };
  });

  const topAt = Math.max(at || 0, seasonalAt || 0) || Date.now();
  return {
    updateTime: new Date(topAt).toISOString(),
    cachedSecondsAgo: Math.round((Date.now() - topAt) / 1000),
    cities: cityResults,
    failed,
    cache: {
      forecast: {
        updatedAt: at ? new Date(at).toISOString() : null,
        expiresAt: at ? new Date(at + CACHE_TTL_MS).toISOString() : null,
        ttlSeconds: CACHE_TTL_MS / 1000,
        state: forecastState,
      },
      longterm: {
        updatedAt: seasonalAt ? new Date(seasonalAt).toISOString() : null,
        expiresAt: seasonalAt ? new Date(seasonalAt + SEASONAL_CACHE_TTL_MS).toISOString() : null,
        ttlSeconds: SEASONAL_CACHE_TTL_MS / 1000,
        maxStaleSeconds: SEASONAL_MAX_STALE_MS / 1000,
        state: seasonalState,
        stale: Boolean(seasonal?.stale),
      },
    },
    longterm: {
      model: LONGTERM_MODEL,
      days: LONGTERM_DAYS,
      precipThresholdMm: PRECIP_THRESHOLD_MM,
      failed: seasonal?.failed || [],
    },
  };
}

export function clearWeatherCache() {
  cache = null;
  seasonalCache = null;
}
