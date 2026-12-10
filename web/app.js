"use strict";

const icons = {
  flame: '<path d="M12 22c4.1 0 7-2.9 7-6.8 0-2.9-1.7-5-3.1-6.2.1 2.2-.8 3.3-1.8 4C14 7.7 11 4 9.2 2.5c.2 4-2.5 6.5-3.8 8.5-1 1.5-1.5 2.8-1.5 4.4A6.6 6.6 0 0 0 12 22Z"/><path d="M10 21c-2-1.3-2.1-3.2-.5-5.1l2.1-2.3c.2 1.6.8 2.4 1.7 3.3 1.2 1.3 1 3-.3 4.1"/>',
  pin: '<path d="M20 10c0 5-8 10-8 10S4 15 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="2.5"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/>',
  left: '<path d="m14 6-6 6 6 6"/>',
  right: '<path d="m10 6 6 6-6 6"/>',
  north: '<path d="M12 3 5 20l7-4 7 4-7-17Z" fill="currentColor"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  target: '<circle cx="12" cy="12" r="6"/><path d="M12 2v4m0 12v4M2 12h4m12 0h4"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  activity: '<path d="M2 12h5l3-7 4 14 3-7h5"/>',
  thermometer: '<path d="M9 14.8V5a3 3 0 1 1 6 0v9.8a5 5 0 1 1-6 0Z"/><path d="M12 10v7"/><circle cx="12" cy="18" r="1"/>',
  droplet: '<path d="M12 3c3 4 6 7 6 11a6 6 0 1 1-12 0c0-4 3-7 6-11Z"/>',
  wind: '<path d="M3 8h12a2 2 0 1 0-2-2M3 12h16a2 2 0 1 1-2 2M3 16h9a2 2 0 1 1-2 2"/>',
  rain: '<path d="M6 15a4 4 0 0 1-1-8 6 6 0 0 1 11-1 4.5 4.5 0 1 1 2 9H6Zm2 3-1 3m6-3-1 3m6-3-1 3"/>',
  cloud: '<path d="M6 17a4 4 0 0 1-1-8 6 6 0 0 1 11-1 4.5 4.5 0 1 1 2 9H6Z"/>',
  leaf: '<path d="M5 18C-1 9 10 4 20 4c0 9-4 16-12 15m-4 2c3-6 7-10 12-13"/>',
  calendar: '<rect x="4" y="6" width="16" height="15" rx="2"/><path d="M8 3v6m8-6v6M4 11h16"/>',
  refresh: '<path d="M20 7v5h-5M4 17v-5h5m-4-3a8 8 0 0 1 13-3l2 2M4 16l2 2a8 8 0 0 0 13-3"/>',
};

document.querySelectorAll("[data-icon]").forEach((element) => {
  element.insertAdjacentHTML("afterbegin", '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' + icons[element.dataset.icon] + "</svg>");
});

const get = (id) => document.getElementById(id);
const canvas = get("landscape");
const ctx = canvas.getContext("2d");
const raster = document.createElement("canvas");
const rasterCtx = raster.getContext("2d");
const previousRaster = document.createElement("canvas");
const previousCtx = previousRaster.getContext("2d");
let rasterFade = 0;
let fadeRequest;
const seasonInput = get("season-date");
const seasonPlot = get("season-plot");
const seasonCtx = seasonPlot.getContext("2d");
const monthFormat = new Intl.DateTimeFormat("en-GB", { month: "short", timeZone: "UTC" });
let seasonDates = [];
let seasonStart = 0;
let seasonMaximum = 1;
let seasonTimer;
const dateFormat = new Intl.DateTimeFormat("en-GB", { dateStyle: "long", timeZone: "UTC" });
const integer = new Intl.NumberFormat("en-GB");
const shortNumber = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 1 });
const activeLayers = { risk: get("risk-layer"), terrain: get("terrain-layer"), fire: get("fire-layer") };
const view = { width: 0, height: 0, base: 1, zoom: 1, panX: 0, panY: 0 };
// Keep in step with --risk-ramp in styles.css.
const colorStops = [[0, 76, 107, 99], [25, 135, 157, 124], [48, 217, 196, 122], [64, 232, 154, 82], [80, 212, 88, 58], [100, 142, 33, 48]];
const palette = Array.from({ length: 101 }, (_, score) => {
  const next = colorStops.findIndex(([threshold]) => threshold >= score);
  const upper = colorStops[next];
  const lower = colorStops[Math.max(0, next - 1)];
  const step = (score - lower[0]) / (upper[0] - lower[0]) || 0;
  return lower.slice(1).map((value, channel) => value + step * (upper[channel + 1] - value));
});

const scoreColor = (score) => "rgb(" + palette[Math.round(Math.max(0, Math.min(100, score)))].map(Math.round).join(",") + ")";

let catalog;
let elevations;
let fuel;
let terrainColors;
let scores;
let frame;
let archiveSelection;
let pending;
let selectedCell;
let drag;
let activeView = "archive";
let datasetPage = 0;
let datasetLoading = false;
const pointers = new Map();

const fullDate = (date) => dateFormat.format(new Date(date + "T00:00:00Z"));
const limit = (value, min, max) => Math.max(min, Math.min(max, value));
const number = (value, suffix = "") => Number.isFinite(value) ? shortNumber.format(value) + suffix : "—";
const indexFormat = new Intl.NumberFormat("en-GB", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const indexValue = (value) => Number.isFinite(value) ? indexFormat.format(value) : "—";
const datasetNumber = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 2 });

async function getResponse(url, options) {
  const response = await (window.canopyFetch || window.fetch.bind(window))(url, options);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.detail || body.error || "HTTP " + response.status);
  }
  return response;
}

function setView(view) {
  if (view === activeView) return;
  activeView = view;
  const dataset = view === "dataset";
  const forecast = view === "forecast";
  const url = new URL(location.href);
  url.hash = view === "archive" ? "" : view;
  history.replaceState(null, "", url);
  get("archive-tab").setAttribute("aria-pressed", String(view === "archive"));
  get("prediction-tab").setAttribute("aria-pressed", String(forecast));
  get("dataset-tab").setAttribute("aria-pressed", String(dataset));
  get("archive-controls").hidden = view !== "archive";
  get("prediction-controls").hidden = !forecast;
  get("map-workspace").hidden = dataset;
  get("dataset-panel").hidden = !dataset;
  get("footer-model-note").hidden = dataset;
  get("location-summary").textContent = dataset ? "Daily archive weather at 14:00 IST" : forecast
    ? "Weather-driven wildfire susceptibility outlook" : "Historical wildfire susceptibility across the study landscape";
  get("about-label").textContent = forecast ? "About the model" : "About this data";
  get("about-title").textContent = get("about-label").textContent;
  if (dataset) {
    pauseForecast();
    if (!datasetPage) loadDataset(1);
  } else {
    setPredictionView(forecast);
  }
}

async function loadDataset(requestedPage) {
  if (datasetLoading) return;
  datasetLoading = true;
  const status = get("dataset-status");
  const retry = get("dataset-retry");
  retry.hidden = true;
  status.classList.remove("error");
  status.textContent = "Loading page " + requestedPage + "…";
  try {
    const response = await getResponse("/api/dataset?page=" + requestedPage, { signal: AbortSignal.timeout(20000) });
    const { page, page_size: pageSize, total, rows } = await response.json();
    const tbody = get("dataset-rows");
    tbody.replaceChildren(...rows.map(record => {
      const row = document.createElement("tr");
      const date = document.createElement("th");
      date.scope = "row";
      date.textContent = record.date;
      row.append(date);
      const values = [record.temp_c, record.rh_pct, record.wind_ms, record.wind_dir_deg,
        record.rain_24h_mm, record.rain_7d_mm, record.fuel_moisture * 100];
      for (const value of values) {
        row.insertCell().textContent = Number.isFinite(value) ? datasetNumber.format(value) : "—";
      }
      return row;
    }));
    datasetPage = page;
    const start = (page - 1) * pageSize;
    const pageCount = Math.ceil(total / pageSize);
    status.textContent = `Rows ${integer.format(start + 1)}–${integer.format(start + rows.length)} of ${integer.format(total)} · Page ${page} of ${pageCount}`;
    get("dataset-table-scroll").scrollTop = 0;
    get("dataset-previous").disabled = page === 1;
    get("dataset-next").disabled = page === pageCount;
  } catch (error) {
    status.classList.add("error");
    status.textContent = "Could not load dataset page " + requestedPage + ". " + error.message;
    retry.onclick = () => loadDataset(requestedPage);
    retry.hidden = false;
  } finally {
    datasetLoading = false;
  }
}

function initializeArchive() {
  const { grid, dates } = catalog;
  raster.width = grid.cols;
  raster.height = grid.rows;
  previousRaster.width = grid.cols;
  previousRaster.height = grid.rows;
  const years = [...new Set(dates.map((date) => date.slice(0, 4)))];
  get("year").replaceChildren(...years.map((year) => new Option(year, year)));
  get("resolution").textContent = grid.cell_m + " m grid · " + grid.crs;
  get("footer-detail").textContent = catalog.location || "Historical wildfire analysis";
  const initialDate = dates.includes(catalog.default_date) ? catalog.default_date : dates.at(-1);
  get("year").value = initialDate.slice(0, 4);
  const series = catalog.moisture_series;
  if (Array.isArray(series) && series.length === dates.length && series.some(Number.isFinite)) {
    get("season").hidden = false;
    seasonMaximum = Math.max(...series.filter(Number.isFinite));
  }
  fillDates(initialDate);
  get("year").disabled = false;
  get("date").disabled = false;
  renderAbout();
}

function fillDates(preferred) {
  const year = get("year").value;
  const dates = catalog.dates.filter((date) => date.startsWith(year));
  get("date").replaceChildren(...dates.map((date) => new Option(fullDate(date), date)));
  get("date").value = dates.includes(preferred) ? preferred : dates.at(-1);
  if (!get("season").hidden) {
    seasonDates = dates;
    seasonStart = catalog.dates.indexOf(dates[0]);
    const months = dates.flatMap((date, index) => {
      if (index > 0 && date.slice(5, 7) === dates[index - 1].slice(5, 7)) return [];
      const label = document.createElement("span");
      label.textContent = monthFormat.format(new Date(date + "T00:00:00Z"));
      label.style.left = 100 * index / Math.max(1, dates.length - 1) + "%";
      return [label];
    });
    get("season-months").replaceChildren(...months);
    seasonInput.max = dates.length - 1;
  }
  updateNavigation();
}

function updateNavigation() {
  const index = catalog.dates.indexOf(get("date").value);
  get("previous").disabled = index <= 0;
  get("next").disabled = index >= catalog.dates.length - 1;
  if (seasonDates.length) {
    seasonInput.value = index - seasonStart;
    renderSeason();
  }
}

function showMapError(message, retry) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Retry";
  button.addEventListener("click", retry, { once: true });
  get("map-state").replaceChildren(message, button);
}

async function initialize() {
  get("map-state").textContent = "Loading landscape…";
  try {
    const [archive, elevationData, fuelData] = await Promise.all([
      getResponse("/api/catalog").then((response) => response.json()),
      getResponse("/api/terrain/elevation").then((response) => response.arrayBuffer()),
      getResponse("/api/terrain/fuel").then((response) => response.arrayBuffer()),
    ]);
    const size = archive.grid.rows * archive.grid.cols;
    if (!archive.dates.length || elevationData.byteLength !== size * 4 || fuelData.byteLength !== size) {
      throw new Error("Archive data does not match the study grid");
    }
    catalog = archive;
    const elevationView = new DataView(elevationData);
    elevations = Float32Array.from({ length: size }, (_, index) => elevationView.getFloat32(index * 4, true));
    fuel = new Uint8Array(fuelData);
    initializeArchive();
    buildTerrainColors();
    updateRaster();
    resizeMap();
    get("prediction-tab").disabled = false;
    if (location.hash === "#forecast") setView("forecast");
    await loadFrame();
  } catch (error) {
    showMapError("Could not load the archive. " + error.message, initialize);
  }
}

async function loadFrame() {
  clearTimeout(seasonTimer);
  const date = get("date").value;
  if (pending) pending.abort();
  const request = new AbortController();
  pending = request;
  const status = get("frame-status");
  status.classList.remove("error");
  status.textContent = "Loading " + fullDate(date) + "…";
  if (!predictionView) get("map-state").textContent = frame ? "" : "Loading selected day…";
  updateNavigation();
  try {
    const result = await getResponse("/api/frame?date=" + encodeURIComponent(date), { signal: request.signal }).then((response) => response.json());
    const scoreData = new Uint8Array(await getResponse(result.score_url, { signal: request.signal }).then((response) => response.arrayBuffer()));
    if (request.signal.aborted) return;
    if (scoreData.length !== elevations.length) throw new Error("Score data does not match the study grid");
    archiveSelection = { result, pixels: scoreData };
    const computation = result.precomputed ? "Archived computation" : "Model backend";
    status.textContent = result.backend ? computation + " · " + backendLabel(result.backend) : "Viewing " + fullDate(result.date);
    if (!predictionView) applyFrame(result, scoreData);
  } catch (error) {
    if (request.signal.aborted) return;
    status.classList.add("error");
    status.textContent = archiveSelection ? "Showing " + fullDate(archiveSelection.result.date) : "Selected day unavailable";
    if (!predictionView) showMapError("Could not load " + fullDate(date) + ". " + error.message, loadFrame);
  }
}

function applyFrame(result, pixels, animate = false) {
  cancelAnimationFrame(fadeRequest);
  rasterFade = 0;
  const fade = animate && activeLayers.risk.checked && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (fade) previousCtx.drawImage(raster, 0, 0);
  frame = result;
  scores = pixels;
  get("map-state").textContent = "";
  updateSummary();
  updateRaster();
  updateCellDetails();
  if (fade) {
    rasterFade = 1;
    const started = performance.now();
    const step = (now) => {
      rasterFade = Math.max(0, 1 - (now - started) / 430) ** 2;
      renderMap();
      if (rasterFade > 0) fadeRequest = requestAnimationFrame(step);
    };
    fadeRequest = requestAnimationFrame(step);
  }
  renderMap();
}

function backendLabel(backend) {
  return { cpu: "CPU", cuda: "CUDA", browser: "Browser", numpy: "NumPy", cupy: "CuPy" }[String(backend).toLowerCase()] || backend;
}

function updateSummary() {
  const { stats = {}, weather = {}, hotspots = [] } = frame || {};
  const year = frame?.date?.slice(0, 4);
  get("overview-date").textContent = frame?.displayDate || (year ? fullDate(frame.date) : "Awaiting model results");
  get("mean-score").textContent = indexValue(stats.mean_score);
  if (Number.isFinite(stats.mean_score)) {
    const denominator = document.createElement("small");
    denominator.textContent = "/ 100";
    get("mean-score").append(denominator);
  }
  get("high-area").textContent = number(stats.high_percent, "%");
  get("high-area").title = "Percentage of scored cells with a susceptibility score of 70 or higher";
  get("scored-cells").textContent = Number.isFinite(stats.active_cells) ? integer.format(stats.active_cells) : "—";
  get("fire-count").textContent = integer.format(hotspots.length) + (hotspots.length === 1 ? " fire detection" : " fire detections");
  get("fire-period").textContent = year ? "Unique grid cells observed in " + year : "Observed across the selected year";
  get("temperature").textContent = number(weather.temp_c, " °C");
  get("humidity").textContent = number(weather.rh_pct, "%");
  const directions = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  const direction = Number.isFinite(weather.wind_dir_deg) ? directions[(Math.round(weather.wind_dir_deg / 45) % 8 + 8) % 8] : "";
  get("wind").textContent = number(weather.wind_ms, " m/s") + (direction ? " · " + direction : "");
  get("rain").textContent = number(weather.rain_24h_mm, " mm");
  get("weekly-rain").textContent = number(weather.rain_7d_mm, " mm");
  const moisture = weather.fuel_moisture;
  get("fuel-moisture").textContent = number(Number.isFinite(moisture) ? moisture * 100 : null, "%");
  get("fuel-label").textContent = weather.moisture_estimated ? "Estimated fuel moisture" : "Fuel moisture";
  const outsideSeason = frame?.time && Number(frame.time.slice(5, 7)) > 5;
  get("prediction-note").textContent = outsideSeason
    ? "Outside the January–May fire season the model was built on. Treat as exploratory."
    : weather.outside_archive?.length
      ? "Some inputs exceed the archive’s weather range. Treat this score as exploratory."
      : "Relative index. One weather point applies to the whole landscape.";
}

function renderAbout() {
  const content = get("about-content");
  const training = catalog.training || {};
  const moisture = catalog.moisture_model;
  const paragraph = (text) => Object.assign(document.createElement("p"), { textContent: text });
  const heading = (text) => Object.assign(document.createElement("h3"), { textContent: text });
  content.replaceChildren(
    paragraph("The index combines a spatial baseline fitted to historical hotspot locations with slope and a weather adjustment. Weather comes from one point for the whole landscape, so it shifts every cell by the same amount; the spatial ranking comes from the baseline and slope."),
    paragraph("The archive and both fitted models use 14:00 IST weather. The forecast therefore scores each of the next five days at 14:00 IST rather than at night-time hours, which the model never saw. Values are relative index scores, not fire probabilities. Hotspots are dated only to the year, so daily forecast skill is unverified."),
  );
  const metrics = training.test_metrics || {};
  const rows = [
    ["Uniform background", metrics.uniform],
    ["Baseline, fit years only", metrics.selected_fit_years_only],
    ["Baseline, served", metrics.selected],
    ["Served baseline + slope", metrics.native_slope_adjusted],
  ].filter(([, value]) => Number.isFinite(value?.pooled_auc));
  if (rows.length) {
    content.append(heading("Held-out evaluation, " + (training.samples?.test?.year_range || []).join("–")));
    const table = document.createElement("table");
    table.innerHTML = "<thead><tr><th>Model</th><th>ROC AUC</th><th>Top 10% capture</th></tr></thead>";
    const body = document.createElement("tbody");
    for (const [name, value] of rows) {
      const row = body.insertRow();
      row.insertCell().textContent = name;
      row.insertCell().textContent = value.pooled_auc.toFixed(3);
      row.insertCell().textContent = number(value.pooled_top_10_percent_capture * 100, "%");
    }
    table.append(body);
    content.append(table, paragraph(integer.format(training.samples?.test?.cell_years || 0) +
      " held-out hotspot cell-years, none in cells seen during fitting or selection. Evaluated with neutral weather."));
  }
  if (moisture) {
    content.append(heading("Fuel moisture estimator"), paragraph(number(moisture.test_mae_percentage_points) +
      " percentage points mean absolute error on " + integer.format(moisture.test_days) +
      " held-out days (constant baseline: " + number(moisture.constant_mae_percentage_points) + "). Measured against the archive's moisture proxy, not field samples."));
  }
  const sources = document.createElement("dl");
  for (const source of catalog.sources || []) {
    const group = document.createElement("div");
    const name = document.createElement("dt");
    const detail = document.createElement("dd");
    name.textContent = source.name;
    detail.textContent = source.detail;
    if (source.url) {
      const link = document.createElement("a");
      link.href = source.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = source.name;
      name.replaceChildren(link);
    }
    group.append(name, detail);
    sources.append(group);
  }
  content.append(heading("Sources"), sources);
}

function hasElevation(value) {
  return Number.isFinite(value) && value > -999;
}

function buildTerrainColors() {
  const { rows, cols } = catalog.grid;
  const minimum = catalog.terrain.elevation_min;
  const range = Math.max(1, catalog.terrain.elevation_max - minimum);
  terrainColors = new Uint8ClampedArray(elevations.length * 3);
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const index = row * cols + col;
      const altitude = elevations[index];
      if (!hasElevation(altitude)) {
        terrainColors.set([70, 72, 74], index * 3);
        continue;
      }
      const t = limit((altitude - minimum) / range, 0, 1);
      const left = elevations[row * cols + Math.max(0, col - 1)];
      const right = elevations[row * cols + Math.min(cols - 1, col + 1)];
      const up = elevations[Math.max(0, row - 1) * cols + col];
      const down = elevations[Math.min(rows - 1, row + 1) * cols + col];
      const dx = (hasElevation(right) ? right : altitude) - (hasElevation(left) ? left : altitude);
      const dy = (hasElevation(down) ? down : altitude) - (hasElevation(up) ? up : altitude);
      const shade = limit((dx + dy * 0.85) * 1.37, -43, 42);
      const contour = altitude % 100 < 9 ? -8 : 0;
      const grey = 92 + t * 70 + shade + contour;
      terrainColors.set([grey, grey + 2, grey + 1], index * 3);
    }
  }
}

function updateRaster() {
  if (!elevations) return;
  const { rows, cols } = catalog.grid;
  const data = rasterCtx.createImageData(cols, rows);
  const showTerrain = activeLayers.terrain.checked;
  const showRisk = activeLayers.risk.checked && scores;
  for (let cell = 0; cell < elevations.length; cell++) {
    const pixel = cell * 4;
    const basemap = cell * 3;
    const risk = showRisk && palette[scores[cell]];
    for (let channel = 0; channel < 3; channel++) {
      const terrain = showTerrain ? terrainColors[basemap + channel] : [58, 61, 64][channel];
      // Multiply-style relief keeps hillshade readable under the score colours.
      data.data[pixel + channel] = risk ? (showTerrain ? risk[channel] * (0.55 + terrain / 300) : risk[channel]) : terrain;
    }
    data.data[pixel + 3] = 255;
  }
  rasterCtx.putImageData(data, 0, 0);
}

function resizeMap() {
  const bounds = canvas.getBoundingClientRect();
  if (!bounds.width || !bounds.height) return;
  const density = window.devicePixelRatio || 1;
  view.width = bounds.width;
  view.height = bounds.height;
  canvas.width = Math.round(bounds.width * density);
  canvas.height = Math.round(bounds.height * density);
  ctx.setTransform(density, 0, 0, density, 0, 0);
  if (catalog) {
    const margin = bounds.width < 500 ? 16 : 32;
    view.base = Math.min((view.width - margin * 2) / catalog.grid.cols, (view.height - margin * 2) / catalog.grid.rows);
    clampPan();
  }
  renderMap();
}

function mapExtent() {
  const scale = view.base * view.zoom;
  const width = catalog.grid.cols * scale;
  const height = catalog.grid.rows * scale;
  return { x: (view.width - width) / 2 + view.panX, y: (view.height - height) / 2 + view.panY, width, height, scale };
}

function drawBackdrop() {
  ctx.fillStyle = "#191b1e";
  ctx.fillRect(0, 0, view.width, view.height);
}

function renderMap() {
  if (!view.width || !view.height) return;
  drawBackdrop();
  if (!catalog || !elevations) return;
  const extent = mapExtent();
  ctx.save();
  ctx.imageSmoothingEnabled = view.zoom < 2.6;
  ctx.drawImage(raster, extent.x, extent.y, extent.width, extent.height);
  ctx.restore();
  if (rasterFade > 0) {
    ctx.save();
    ctx.imageSmoothingEnabled = view.zoom < 2.6;
    ctx.globalAlpha = rasterFade;
    ctx.drawImage(previousRaster, extent.x, extent.y, extent.width, extent.height);
    ctx.restore();
  }
  ctx.strokeStyle = "#ffffff40";
  ctx.lineWidth = 1;
  ctx.strokeRect(extent.x, extent.y, extent.width, extent.height);

  if (!predictionView && activeLayers.fire.checked && frame?.hotspots) drawDetections(extent);
  drawPlaces(extent);
  if (selectedCell) {
    const x = extent.x + selectedCell.col * extent.scale;
    const y = extent.y + selectedCell.row * extent.scale;
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#ffffff";
    ctx.strokeRect(x, y, extent.scale, extent.scale);
    ctx.beginPath();
    ctx.arc(x + extent.scale / 2, y + extent.scale / 2, Math.max(7, extent.scale), 0, Math.PI * 2);
    ctx.stroke();
  }

  const metersPerPixel = catalog.grid.cell_m / extent.scale;
  const target = metersPerPixel * 100;
  const power = 10 ** Math.floor(Math.log10(target));
  const distance = ([1, 2, 5].filter((factor) => factor * power <= target).at(-1) || 1) * power;
  const scale = get("scale");
  scale.style.width = distance / metersPerPixel + "px";
  scale.textContent = distance >= 1000 ? number(distance / 1000, " km") : number(distance, " m");
  if (!drag) resetCoordinates();
}

function drawDetections(extent) {
  const radius = view.zoom >= 2 ? 3.2 : 2.3;
  ctx.lineWidth = 0.95;
  ctx.strokeStyle = "#673523dd";
  ctx.fillStyle = "#ffd78fdf";
  ctx.beginPath();
  for (const [row, col] of frame.hotspots) {
    const x = extent.x + (col + 0.5) * extent.scale;
    const y = extent.y + (row + 0.5) * extent.scale;
    if (x < -radius || x > view.width + radius || y < -radius || y > view.height + radius) continue;
    ctx.moveTo(x + radius, y);
    ctx.arc(x, y, radius, 0, 2 * Math.PI);
  }
  ctx.fill();
  ctx.stroke();
}

function drawPlaces(extent) {
  const places = catalog.places || [];
  const occupied = [];
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  for (const place of places) {
    const x = extent.x + (place.col + 0.5) * extent.scale;
    const y = extent.y + (place.row + 0.5) * extent.scale;
    const isTown = place.kind === "town" || place.kind === "village";
    if (isTown && view.width < 560 && view.zoom < 1.4) continue;
    ctx.font = (isTown ? "500 11px" : "600 12px") + " system-ui, -apple-system, 'Segoe UI', sans-serif";
    const width = ctx.measureText(place.name).width;
    const box = { left: x - 3, right: x + width + 11, top: y - 9, bottom: y + 9 };
    if (box.left < 6 || box.right > view.width - 6 || box.top < 12 || box.bottom > view.height - 20) continue;
    if (occupied.some((item) => item.left < box.right && item.right > box.left && item.top < box.bottom && item.bottom > box.top)) continue;
    occupied.push(box);
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.arc(x, y, isTown ? 1.7 : 2.45, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "#111315d9";
    ctx.lineWidth = 3.5;
    ctx.strokeText(place.name, x + 7, y);
    ctx.fillText(place.name, x + 7, y);
  }
}

function clampPan() {
  const { width, height } = mapExtent();
  const maxX = Math.max(0, (width - view.width) / 2 + view.width * 0.36);
  const maxY = Math.max(0, (height - view.height) / 2 + view.height * 0.36);
  view.panX = limit(view.panX, -maxX, maxX);
  view.panY = limit(view.panY, -maxY, maxY);
}

function setZoom(newZoom, x = view.width / 2, y = view.height / 2) {
  if (!catalog) return;
  const zoom = limit(newZoom, 1, 12);
  const ratio = zoom / view.zoom;
  const anchorX = x - view.width / 2;
  const anchorY = y - view.height / 2;
  view.panX = anchorX - (anchorX - view.panX) * ratio;
  view.panY = anchorY - (anchorY - view.panY) * ratio;
  view.zoom = zoom;
  clampPan();
  renderMap();
}

function resetMap() {
  view.zoom = 1;
  view.panX = 0;
  view.panY = 0;
  renderMap();
}

function cellAt(x, y) {
  if (!catalog) return null;
  const extent = mapExtent();
  const col = Math.floor((x - extent.x) / extent.scale);
  const row = Math.floor((y - extent.y) / extent.scale);
  return row >= 0 && col >= 0 && row < catalog.grid.rows && col < catalog.grid.cols ? { row, col } : null;
}

function coordinateText(cell) {
  const { x0, y0, cell_m } = catalog.grid;
  return integer.format(x0 + (cell.col + 0.5) * cell_m) + " E · " + integer.format(y0 - (cell.row + 0.5) * cell_m) + " N";
}

function resetCoordinates() {
  get("coordinates").textContent = selectedCell ? coordinateText(selectedCell) : catalog.grid.crs;
}

function updateCellDetails() {
  const tooltip = get("map-tooltip");
  tooltip.hidden = !selectedCell;
  if (!selectedCell) return;
  const { row, col } = selectedCell;
  const index = row * catalog.grid.cols + col;
  const lines = [
    "Row " + (row + 1) + ", col " + (col + 1),
    hasElevation(elevations[index]) ? "Elevation " + number(elevations[index], " m") : "Elevation unavailable",
    fuel[index] ? "Fuel class " + fuel[index] : "Fuel masked",
  ];
  if (scores) lines.push(scores[index] <= 100 ? "Index " + scores[index] + " / 100" : "Index unavailable");
  const heading = document.createElement("strong");
  heading.textContent = "Cell";
  get("cell-content").replaceChildren(heading, ...lines.map((line) => {
    const item = document.createElement("div");
    item.textContent = line;
    return item;
  }));
}

function inspect(x, y) {
  selectedCell = cellAt(x, y);
  updateCellDetails();
  renderMap();
  if (catalog) resetCoordinates();
}

function localPosition(event) {
  const bounds = canvas.getBoundingClientRect();
  return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
}

function pinchDetails() {
  const [first, second] = pointers.values();
  return { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2, distance: Math.hypot(first.x - second.x, first.y - second.y) };
}

canvas.addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || !catalog) return;
  const position = localPosition(event);
  pointers.set(event.pointerId, position);
  canvas.setPointerCapture(event.pointerId);
  if (pointers.size === 1) drag = { ...position, moved: false };
  else drag.moved = true;
});

canvas.addEventListener("pointermove", (event) => {
  const position = localPosition(event);
  const previous = pointers.get(event.pointerId);
  if (!previous) {
    const hover = cellAt(position.x, position.y);
    if (catalog) get("coordinates").textContent = hover ? coordinateText(hover) : catalog.grid.crs;
    return;
  }
  const before = pointers.size === 2 ? pinchDetails() : null;
  pointers.set(event.pointerId, position);
  if (before) {
    const current = pinchDetails();
    view.panX += current.x - before.x;
    view.panY += current.y - before.y;
    setZoom(view.zoom * current.distance / Math.max(1, before.distance), current.x, current.y);
    return;
  }
  if (pointers.size !== 1 || !drag) return;
  if (Math.hypot(position.x - drag.x, position.y - drag.y) > 3) drag.moved = true;
  if (!drag.moved) return;
  canvas.classList.add("is-dragging");
  view.panX += position.x - previous.x;
  view.panY += position.y - previous.y;
  clampPan();
  renderMap();
});

function finishPointer(event) {
  if (!pointers.delete(event.pointerId) || pointers.size) return;
  if (drag && !drag.moved && event.type === "pointerup") {
    const { x, y } = localPosition(event);
    inspect(x, y);
  }
  drag = null;
  canvas.classList.remove("is-dragging");
}
canvas.addEventListener("pointerup", finishPointer);
canvas.addEventListener("pointercancel", finishPointer);
canvas.addEventListener("pointerleave", () => { if (catalog) resetCoordinates(); });
canvas.addEventListener("wheel", (event) => {
  if (!event.ctrlKey && !event.metaKey && document.activeElement !== canvas) return;
  event.preventDefault();
  const { x, y } = localPosition(event);
  setZoom(view.zoom * Math.exp(-event.deltaY * 0.002), x, y);
}, { passive: false });
canvas.addEventListener("keydown", (event) => {
  if (!catalog) return;
  const movements = { ArrowUp: [0, 36], ArrowDown: [0, -36], ArrowLeft: [36, 0], ArrowRight: [-36, 0] };
  const move = movements[event.key];
  if (move) {
    event.preventDefault();
    view.panX += move[0];
    view.panY += move[1];
    clampPan();
    renderMap();
  } else if (event.key === "+" || event.key === "=") {
    setZoom(view.zoom * 1.3);
  } else if (event.key === "-") {
    setZoom(view.zoom / 1.3);
  } else if (event.key === "Enter") {
    inspect(view.width / 2, view.height / 2);
  } else if (event.key === "Escape") {
    inspect(-Infinity, -Infinity);
  }
});

function stepDate(step) {
  const date = catalog.dates[catalog.dates.indexOf(get("date").value) + step];
  if (!date) return;
  get("year").value = date.slice(0, 4);
  fillDates(date);
  loadFrame();
}

get("year").addEventListener("change", () => {
  const previous = get("date").value;
  fillDates(get("year").value + previous.slice(4));
  loadFrame();
});
get("date").addEventListener("change", loadFrame);
get("previous").addEventListener("click", () => stepDate(-1));
get("next").addEventListener("click", () => stepDate(1));
get("about-button").addEventListener("click", () => get("about-dialog").showModal());
get("dismiss-cell").addEventListener("click", () => inspect(-Infinity, -Infinity));
get("zoom-in").addEventListener("click", () => setZoom(view.zoom * 1.3));
get("zoom-out").addEventListener("click", () => setZoom(view.zoom / 1.3));
get("map-reset").addEventListener("click", resetMap);
for (const layer of Object.values(activeLayers)) {
  layer.addEventListener("change", () => {
    cancelAnimationFrame(fadeRequest);
    rasterFade = 0;
    updateRaster();
    renderMap();
  });
}

function renderSeason() {
  if (!seasonDates.length) return;
  const selected = Number(seasonInput.value);
  const selectedDate = fullDate(seasonDates[selected]);
  const moisture = catalog.moisture_series[seasonStart + selected];
  const display = Number.isFinite(moisture) ? number(moisture * 100, "%") : "Unavailable";
  get("season-value").textContent = display + " · " + selectedDate;
  seasonInput.setAttribute("aria-valuetext", selectedDate + ", fuel moisture " + display);
  const { width, height } = seasonPlot.getBoundingClientRect();
  if (!width || !height) return;
  const density = window.devicePixelRatio || 1;
  seasonPlot.width = Math.round(width * density);
  seasonPlot.height = Math.round(height * density);
  seasonCtx.setTransform(density, 0, 0, density, 0, 0);
  seasonCtx.clearRect(0, 0, width, height);
  const xAt = (index) => 3 + index * (width - 6) / Math.max(1, seasonDates.length - 1);
  const yAt = (value) => height - 4 - value / Math.max(0.01, seasonMaximum) * (height - 9);
  seasonCtx.beginPath();
  let linked = false;
  for (let index = 0; index < seasonDates.length; index++) {
    const value = catalog.moisture_series[seasonStart + index];
    if (!Number.isFinite(value)) {
      linked = false;
      continue;
    }
    const x = xAt(index);
    const y = yAt(value);
    if (linked) seasonCtx.lineTo(x, y);
    else seasonCtx.moveTo(x, y);
    linked = true;
  }
  seasonCtx.strokeStyle = "#3d434a";
  seasonCtx.lineWidth = 1.4;
  seasonCtx.stroke();
  const x = xAt(selected);
  seasonCtx.beginPath();
  seasonCtx.moveTo(x, 1);
  seasonCtx.lineTo(x, height - 1);
  seasonCtx.strokeStyle = "#9aa0a6";
  seasonCtx.stroke();
  if (Number.isFinite(moisture)) {
    seasonCtx.beginPath();
    seasonCtx.arc(x, yAt(moisture), 3, 0, 2 * Math.PI);
    seasonCtx.fillStyle = "#15181b";
    seasonCtx.fill();
  }
}

seasonInput.addEventListener("input", () => {
  get("date").value = seasonDates[Number(seasonInput.value)];
  updateNavigation();
  clearTimeout(seasonTimer);
  seasonTimer = setTimeout(loadFrame, 140);
});
seasonInput.addEventListener("change", () => {
  clearTimeout(seasonTimer);
  loadFrame();
});
new ResizeObserver(renderSeason).observe(seasonPlot);

new ResizeObserver(resizeMap).observe(canvas);
initializePrediction();
get("archive-tab").addEventListener("click", () => setView("archive"));
get("prediction-tab").addEventListener("click", () => setView("forecast"));
get("dataset-tab").addEventListener("click", () => setView("dataset"));
get("dataset-previous").addEventListener("click", () => loadDataset(datasetPage - 1));
get("dataset-next").addEventListener("click", () => loadDataset(datasetPage + 1));
if (location.hash === "#dataset") setView("dataset");
initialize();
