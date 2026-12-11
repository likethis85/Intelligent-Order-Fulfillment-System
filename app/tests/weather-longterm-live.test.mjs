// 真实接口验收（需要外网）：WEATHER_LIVE=1 node --test tests/weather-longterm-live.test.mjs
// 覆盖 5 个城市：40 天日期连续、无重复、无缺口；16 天预报仍可用；
// 长期段 P10 ≤ P50 ≤ P90、降水概率 0–100、确定性字段为 null。
import test from 'node:test';
import assert from 'node:assert/strict';
import { getWeather } from '../server/weather-client.js';

const LIVE = process.env.WEATHER_LIVE === '1';

test('5 城市真实接口：40 天合并 + EC46 集合统计', { skip: !LIVE, timeout: 180000 }, async () => {
  const w = await getWeather({ fresh: true });
  assert.deepEqual(w.failed, []);
  assert.equal(w.cities.length, 5);
  assert.ok(w.cache?.longterm?.updatedAt, '长期缓存要标记更新时间');
  assert.ok(w.cache?.longterm?.expiresAt, '长期缓存要标记过期时间');

  for (const c of w.cities) {
    assert.equal(c.days40.length, 40, `${c.name} 应有 40 天`);
    const dates = c.days40.map((d) => d.date);
    assert.equal(new Set(dates).size, dates.length, `${c.name} 日期无重复`);
    for (let i = 1; i < dates.length; i++) {
      const gap = (new Date(dates[i]) - new Date(dates[i - 1])) / 86400000;
      assert.equal(gap, 1, `${c.name} ${dates[i - 1]}→${dates[i]} 日期不连续`);
    }
    assert.ok(c.forecast.length === 16, `${c.name} 16 天预报仍可用`);
    assert.equal(c.forecast[0].source, 'forecast');

    const lt = c.longterm.days;
    assert.equal(lt.length, 24, `${c.name} 17–40 天长期段 24 天`);
    assert.ok(c.longterm.available);
    assert.equal(c.longterm.members, 50);
    for (const d of lt) {
      assert.equal(d.source, 'longterm');
      assert.equal(d.model, 'ECMWF EC46');
      assert.ok(d.leadDays >= 17 && d.leadDays <= 40);
      assert.ok(d.fetchedAt);
      assert.ok(d.tempMaxP10 <= d.tempMax && d.tempMax <= d.tempMaxP90, `${d.date} P10≤P50≤P90`);
      assert.ok(d.tempMinP10 <= d.tempMin && d.tempMin <= d.tempMinP90, `${d.date} min P10≤P50≤P90`);
      assert.ok(d.precipProbability >= 0 && d.precipProbability <= 100);
      assert.equal(d.weather, null);
      assert.equal(d.humidity, null);
      assert.equal(d.windScale, null);
      assert.equal(d.uvIndex, null);
    }
    assert.ok(c.longterm.summary.bandP10 < c.longterm.summary.bandP90);
    assert.equal(c.longterm.weekly.length, 6);
  }
});
