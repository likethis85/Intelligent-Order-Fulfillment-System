// 降级验收（不访问外网）：两个接口各自失败时互不拖死。
//   长期接口全挂 → 只剩 16 天数值预报，longterm.available=false；
//   16 天预报全挂 → 仍能用长期数据展示 40 天（标注来源，不冒充确定性预报）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { getWeather, clearWeatherCache } from '../server/weather-client.js';

const dates = Array.from({ length: 40 }, (_, i) =>
  new Date(Date.UTC(2026, 11, 11 + i)).toISOString().slice(0, 10));

function forecastPayload() {
  const daily = {
    time: dates.slice(0, 16),
    weather_code: dates.slice(0, 16).map(() => 1),
    temperature_2m_max: dates.slice(0, 16).map(() => 12),
    temperature_2m_min: dates.slice(0, 16).map(() => 4),
    precipitation_probability_max: dates.slice(0, 16).map(() => 20),
    relative_humidity_2m_mean: dates.slice(0, 16).map(() => 60),
    wind_speed_10m_max: dates.slice(0, 16).map(() => 12),
    uv_index_max: dates.slice(0, 16).map(() => 3),
    sunrise: dates.slice(0, 16).map(() => '2026-12-11T06:40'),
    sunset: dates.slice(0, 16).map(() => '2026-12-11T16:55'),
  };
  return { daily };
}

function seasonalPayload() {
  const daily = { time: dates };
  const fields = {
    temperature_2m_max: 12,
    temperature_2m_min: 4,
    temperature_2m_mean: 8,
    precipitation_sum: 0,
  };
  for (const [field, base] of Object.entries(fields)) {
    daily[field] = dates.map(() => base);
    for (let m = 1; m <= 50; m++) {
      daily[`${field}_member${String(m).padStart(2, '0')}`] = dates.map(() => base + (m % 5) - 2);
    }
  }
  return { daily };
}

function stubFetch({ forecastOk = true, seasonalOk = true } = {}) {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const isSeasonal = String(url).includes('seasonal');
    const ok = isSeasonal ? seasonalOk : forecastOk;
    if (!ok) throw new Error(isSeasonal ? 'seasonal down' : 'forecast down');
    return { ok: true, json: async () => (isSeasonal ? seasonalPayload() : forecastPayload()) };
  };
  return () => { globalThis.fetch = orig; };
}

test('长期接口全挂：降级为 16 天数值预报', async () => {
  clearWeatherCache();
  const restore = stubFetch({ seasonalOk: false });
  try {
    const w = await getWeather({ fresh: true });
    assert.equal(w.cities.length, 5);
    for (const c of w.cities) {
      assert.equal(c.longterm.available, false);
      assert.equal(c.longterm.source, 'unavailable');
      assert.equal(c.days40.length, 16);
      assert.ok(c.days40.every((d) => d.source === 'forecast'));
      assert.ok(c.forecast.length === 16);
      assert.equal(c.trends.avgTemp > 0, true);
    }
    assert.equal(w.cache.longterm.state, 'unavailable');
    assert.equal(w.longterm.failed.length, 5);
  } finally {
    restore();
  }
});

test('16 天预报全挂：长期数据单独也能出 40 天（来源标注为 longterm）', async () => {
  clearWeatherCache();
  const restore = stubFetch({ forecastOk: false });
  try {
    const w = await getWeather({ fresh: true });
    assert.equal(w.cities.length, 5);
    for (const c of w.cities) {
      assert.equal(c.forecast.length, 0);
      assert.equal(c.days40.length, 40);
      assert.ok(c.days40.every((d) => d.source === 'longterm'));
      assert.ok(c.longterm.available);
      assert.ok(c.longterm.days.every((d) => d.weather === null));
      assert.equal(c.days40[0].tempMaxP10 <= c.days40[0].tempMax, true);
    }
    assert.equal(w.cache.forecast.state, 'unavailable');
  } finally {
    restore();
  }
});

test('两个接口都挂且无缓存：按原逻辑返回错误', async () => {
  clearWeatherCache();
  const restore = stubFetch({ forecastOk: false, seasonalOk: false });
  try {
    await assert.rejects(() => getWeather({ fresh: true }), /所有城市天气拉取失败/);
  } finally {
    restore();
  }
});
