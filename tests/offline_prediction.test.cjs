const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { gzipSync } = require("node:zlib");

const model = require("../data/derived/moisture.json");
const bundle = gzipSync(JSON.stringify({
  order: "AAAAAA==",
  baseline: "AAAAAA==",
  slope: "AAAAAA==",
  catalog: { moisture_model: model },
})).toString("base64");
const window = {};
const document = { getElementById: () => ({ textContent: bundle }) };
const reader = readFileSync(join(__dirname, "../offline/reader.js"), "utf8");
new Function("window", "document", reader)(window, document);

const weather = { temp_c: 31, rh_pct: 27, wind_ms: 3.6, rain_24h_mm: 0, rain_7d_mm: 2 };

function predict(body) {
  return window.canopyFetch("/api/predict", { method: "POST", body });
}

test("offline prediction estimates missing or null moisture and preserves explicit values", async () => {
  const response = await predict(JSON.stringify({ weather: [
    weather,
    { ...weather, wind_dir_deg: null, fuel_moisture: null },
    { ...weather, wind_dir_deg: 0, fuel_moisture: 0 },
  ] }));
  assert.equal(response.status, 200);
  const { frames: [missing, empty, explicit] } = await response.json();
  assert.deepEqual(empty, missing);
  assert.equal(missing.weather.moisture_estimated, true);
  assert.ok(Number.isFinite(missing.stats.mean_score));
  assert.equal(Buffer.from(missing.pixels, "base64").length, 1);
  assert.equal(explicit.weather.moisture_estimated, false);
  assert.equal(explicit.weather.fuel_moisture, 0);
  assert.equal(explicit.weather.wind_dir_deg, 0);
});

test("offline prediction rejects malformed weather before returning scores", async () => {
  for (const [frames, message] of [
    [[], /between 1 and 7/],
    [Array(8).fill(weather), /between 1 and 7/],
    [[null], /Send weather fields/],
    [[{ ...weather, unknown: 2 }], /Send weather fields/],
    [[{}], /temp_c must be a number/],
    [[{ ...weather, wind_ms: "3.6" }], /wind_ms must be a number/],
    [[{ ...weather, rh_pct: 101 }], /rh_pct must be a number/],
    [[weather, { ...weather, rain_24h_mm: 3 }], /7-day rainfall/],
  ]) {
    const response = await predict(JSON.stringify({ weather: frames }));
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, message);
  }
  const response = await predict("{");
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /valid JSON/);
});
