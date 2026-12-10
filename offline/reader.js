// Scores are stored in runs along one shared cell order, preserving every native byte.
const bundleText = document.getElementById("canopy-data").textContent.trim();
const fromBase64 = text => Uint8Array.from(atob(text), ch => ch.charCodeAt(0));
let imported;
async function openBundle() {
  const stream = new Blob([fromBase64(bundleText)]).stream().pipeThrough(new DecompressionStream("gzip"));
  const data = await new Response(stream).json();
  const bytes = fromBase64(data.order);
  const view = new DataView(bytes.buffer);
  data.order = Uint32Array.from({length: bytes.length / 4}, (_, i) => view.getUint32(i * 4, true));
  return data;
}

function floatsFromBase64(text) {
  const bytes = fromBase64(text);
  const view = new DataView(bytes.buffer);
  return Float32Array.from({ length: bytes.length / 4 }, (_, i) => view.getFloat32(i * 4, true));
}

// Keep these request limits aligned with forecast.py.
const offlineMaxFrames = 7;
const offlineWeatherLimits = {
  temp_c: [-80, 65], rh_pct: [0, 100], wind_ms: [0, 120], wind_dir_deg: [0, 360],
  rain_24h_mm: [0, 2000], rain_7d_mm: [0, 14000], fuel_moisture: [0, 1],
};

function validateOfflineWeather(inputs) {
  if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)
      || Object.keys(inputs).some(key => !Object.hasOwn(offlineWeatherLimits, key))) {
    throw new Error("Send weather fields for each scenario.");
  }
  const weather = {};
  for (const [key, [low, high]] of Object.entries(offlineWeatherLimits)) {
    const value = inputs[key];
    if (value == null && (key === "wind_dir_deg" || key === "fuel_moisture")) continue;
    if (!Number.isFinite(value) || value < low || value > high) {
      throw new Error(`${key} must be a number between ${low} and ${high}.`);
    }
    weather[key] = value;
  }
  if (weather.rain_7d_mm < weather.rain_24h_mm) {
    throw new Error("7-day rainfall must include the last 24 hours.");
  }
  return weather;
}

function predictOffline(data, inputs) {
  data.offlineBaseline ||= floatsFromBase64(data.baseline);
  data.offlineSlope ||= floatsFromBase64(data.slope);
  const model = data.catalog.moisture_model;
  const { temp_c: t, rh_pct: rh, wind_ms: wind, rain_24h_mm: r24, rain_7d_mm: r7 } = inputs;
  const p = model.parameters;
  const estimate = p.intercept + p.humidity * rh / 100 + p.temperature * (t - 25) / 10
    - p.rain_7d_gain * Math.expm1(-r7 / p.rain_7d_scale_mm) - p.rain_24h_gain * Math.expm1(-r24 / p.rain_24h_scale_mm);
  const moisture = inputs.fuel_moisture ?? Math.min(model.bounds[1], Math.max(model.bounds[0], estimate));
  const weather = { ...inputs, fuel_moisture: moisture, moisture_estimated: inputs.fuel_moisture == null,
    outside_archive: Object.entries(model.weather_ranges).filter(([k, [low, high]]) => inputs[k] < low || inputs[k] > high).map(([k]) => k) };
  // Browser equivalent of native/score.hpp for validated weather inputs.
  const weatherOffset = 4 * (0.15 - moisture) + 0.03 * (t - 25) + 0.012 * (50 - rh) + 0.08 * (Math.min(wind, 25) - 2)
    - 0.025 * Math.min(r24, 80);
  const pixels = new Uint8Array(data.offlineBaseline.length).fill(255);
  let sum = 0, high = 0, active = 0;
  for (const i of data.order) {
    const logit = data.offlineBaseline[i] + weatherOffset + 0.015 * (Math.min(data.offlineSlope[i], 45) - 10);
    const score = 100 / (1 + Math.exp(-logit));
    pixels[i] = Math.round(score);
    sum += score;
    high += pixels[i] >= 70;
    active++;
  }
  const chunks = [];
  for (let i = 0; i < pixels.length; i += 8192) chunks.push(String.fromCharCode(...pixels.subarray(i, i + 8192)));
  return { backend: "browser", weather, pixels: btoa(chunks.join("")), stats: {
    active_cells: active, mean_score: Math.round(100 * sum / active) / 100,
    high_percent: Math.round(10000 * high / active) / 100,
  } };
}

window.canopyFetch = async function(path, options = {}) {
  options.signal?.throwIfAborted();
  imported ||= openBundle();
  const data = await imported;
  options.signal?.throwIfAborted();
  const url = new URL(path, "https://atlas.invalid");
  if (url.pathname === "/api/catalog") return Response.json(data.catalog);
  if (url.pathname === "/api/dataset") {
    const dates = data.catalog.dates;
    const pageSize = 100;
    const pages = url.searchParams.getAll("page");
    const value = pages[0] ?? "1";
    const page = Number(value);
    if (pages.length > 1 || !/^[1-9][0-9]*$/.test(value) || page > Math.ceil(dates.length / pageSize)) {
      return Response.json({ error: "Select an available dataset page." }, { status: 400 });
    }
    const start = (page - 1) * pageSize;
    const rows = dates.slice(start, start + pageSize).map(date => ({ date, ...data.days[date].frame.weather }));
    return Response.json({ page, page_size: pageSize, total: dates.length, rows });
  }
  if (url.pathname === "/api/predict") {
    let scenarios;
    try {
      const { weather } = JSON.parse(options.body) ?? {};
      if (!Array.isArray(weather) || weather.length < 1 || weather.length > offlineMaxFrames) {
        throw new Error(`Send between 1 and ${offlineMaxFrames} weather frames.`);
      }
      scenarios = weather.map(validateOfflineWeather);
    } catch (error) {
      const message = error instanceof SyntaxError ? "Send a valid JSON request." : error.message;
      return Response.json({ error: message }, { status: 400 });
    }
    return Response.json({ frames: scenarios.map(inputs => predictOffline(data, inputs)) });
  }
  if (url.pathname === "/api/terrain/elevation") return new Response(fromBase64(data.elevation));
  if (url.pathname === "/api/terrain/fuel") return new Response(fromBase64(data.fuel));
  const date = url.searchParams.get("date");
  if (!Object.hasOwn(data.days, date)) return Response.json({error: "Unknown archive date"}, {status: 400});
  const {frame, runs} = data.days[date];
  if (url.pathname === "/api/frame") {
    return Response.json({...frame, hotspots: data.observations[date.slice(0, 4)] || [], precomputed: true});
  }
  if (url.pathname === "/api/scores") {
    const pixels = new Uint8Array(data.catalog.grid.rows * data.catalog.grid.cols).fill(255);
    let i = 0;
    for (const [length, score] of runs) {
      const end = i + length;
      while (i < end) pixels[data.order[i++]] = score;
    }
    return new Response(pixels);
  }
  return Response.json({error: "Unknown archive resource"}, {status: 404});
};
