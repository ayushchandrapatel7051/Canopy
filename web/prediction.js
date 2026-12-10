"use strict";

const clockFormat = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const dayFormat = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", weekday: "short" });
const shortDateFormat = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" });
// Illustrative afternoon conditions: a dry spell broken by rain on day 4.
const predictionExample = [
  [0, 31, 27, 3.6, 0, 2], [1, 33, 21, 4.2, 0, 2], [2, 34, 18, 4.8, 0, 2],
  [3, 25, 78, 2.4, 14, 16], [4, 28, 55, 2.0, 0, 16],
].map(([day, temp_c, rh_pct, wind_ms, rain_24h_mm, rain_7d_mm]) => ({
  day, weather: { temp_c, rh_pct, wind_ms, rain_24h_mm, rain_7d_mm },
}));

let predictionView = false;
let predictionMode = "forecast";
let forecastResult;
let scenarioResult;
let forecastIndex = 0;
let pendingForecast;
let forecastError = false;
let forecastMessage = "";
let playTimer;

function formattedTime(time) {
  return clockFormat.format(new Date(time)) + " IST";
}

async function scorePrediction(steps, signal) {
  const response = await getResponse("/api/predict", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ weather: steps.map(step => step.weather) }), signal,
  });
  const { frames } = await response.json();
  if (frames.length !== steps.length) throw new Error("Prediction returned an incomplete timeline.");
  return frames.map(({ pixels, ...result }, index) => {
    const scores = Uint8Array.from(atob(pixels), c => c.charCodeAt(0));
    if (scores.length !== elevations.length) throw new Error("Prediction does not match the study grid.");
    return { ...steps[index], ...result, scores };
  });
}

function setPredictionView(enabled) {
  if (predictionView === enabled || !catalog) return;
  predictionView = enabled;
  history.replaceState(null, "", enabled ? "#forecast" : location.pathname + location.search);
  pending?.abort();
  clearTimeout(seasonTimer);
  pauseForecast();
  get("archive-tab").setAttribute("aria-pressed", String(!enabled));
  get("prediction-tab").setAttribute("aria-pressed", String(enabled));
  get("archive-controls").hidden = enabled;
  get("prediction-controls").hidden = !enabled;
  get("season").hidden = enabled || !seasonDates.length;
  get("fire-layer-control").hidden = enabled;
  get("detection-summary").hidden = enabled;
  get("prediction-note").hidden = !enabled;
  get("location-summary").textContent = enabled ? "Weather-driven wildfire susceptibility outlook" : "Historical wildfire susceptibility across the study landscape";
  get("about-label").textContent = enabled ? "About the model" : "About this data";
  get("about-title").textContent = get("about-label").textContent;
  get("map-heading").textContent = enabled ? "Prediction map" : "Landscape map";
  get("map-subtitle").textContent = enabled ? "Weather-adjusted susceptibility · 0–100" : "Relative susceptibility and annual fire detections";
  if (enabled) {
    renderPredictionMode();
    if (predictionMode === "forecast" && !forecastResult && !forecastError) requestForecast();
  } else {
    get("scenario-card").hidden = true;
    get("forecast-timeline").hidden = true;
    get("weather-subtitle").textContent = "Inputs for the selected day";
    if (archiveSelection) applyFrame(archiveSelection.result, archiveSelection.pixels);
    else clearPredictionFrame("Loading selected day…");
    renderSeason();
    if (archiveSelection?.result.date !== get("date").value) loadFrame();
  }
}

function clearPredictionFrame(message) {
  applyFrame(null, null);
  get("map-state").textContent = message;
}

function forecastVisible() {
  return predictionView && predictionMode === "forecast";
}

function renderPredictionMode() {
  const isForecast = predictionMode === "forecast";
  get("forecast-mode").setAttribute("aria-pressed", String(isForecast));
  get("scenario-mode").setAttribute("aria-pressed", String(!isForecast));
  get("scenario-card").hidden = isForecast;
  get("refresh-forecast").hidden = !isForecast || Boolean(window.canopyFetch);
  get("forecast-timeline").hidden = !isForecast || !forecastResult;
  if (isForecast) {
    get("prediction-status").textContent = forecastMessage;
    get("weather-subtitle").textContent = "Forecast day, 14:00 IST";
    if (forecastResult) showForecastStep(forecastIndex, false);
    else if (forecastError) {
      clearPredictionFrame("");
      showMapError("Could not score the example.", requestForecast);
    } else clearPredictionFrame("Preparing forecast…");
  } else {
    get("prediction-status").textContent = "Custom weather · " + (scenarioResult ? backendLabel(scenarioResult.backend) + " model" : "Ready to score");
    get("weather-subtitle").textContent = "Inputs from the last scenario run";
    if (scenarioResult) applyFrame({ ...scenarioResult, displayDate: "Custom scenario" }, scenarioResult.scores);
    else clearPredictionFrame("Enter conditions and run a scenario");
  }
}

function requestForecast() {
  if (pendingForecast) return pendingForecast;
  forecastError = false;
  forecastMessage = window.canopyFetch ? "Scoring example weather…" : "Fetching weather for Bandipur–Mudumalai…";
  const refresh = get("refresh-forecast");
  refresh.disabled = true;
  if (forecastVisible()) renderPredictionMode();
  pendingForecast = startForecast().finally(() => {
    pendingForecast = undefined;
    refresh.disabled = false;
    if (forecastVisible()) renderPredictionMode();
  });
  return pendingForecast;
}

async function startForecast() {
  if (!window.canopyFetch) await loadLiveForecast();
  if (forecastResult) return;
  try {
    const steps = await scorePrediction(predictionExample);
    setForecast(steps, "example");
    forecastMessage = window.canopyFetch ? "Example weather · Start the server for live weather" : "Live weather unavailable · Showing example";
  } catch (error) {
    forecastError = true;
    forecastMessage = error.message;
  }
}

async function loadLiveForecast() {
  try {
    const signal = AbortSignal.timeout(20000);
    const source = await getResponse("/api/forecast-weather", { signal }).then(response => response.json());
    const steps = await scorePrediction(source.frames, signal);
    setForecast(steps, "live");
    forecastMessage = "Open-Meteo · Fetched " + formattedTime(source.fetched_at) + " · " + backendLabel(steps[0].backend);
  } catch (error) {
    if (forecastResult?.kind === "live") forecastMessage = "Refresh unavailable · Showing last forecast";
    else if (forecastResult) forecastMessage = "Live weather unavailable · Showing example";
    else forecastMessage = "Live weather unavailable · Loading example…";
    if (!forecastResult && forecastVisible()) get("prediction-status").textContent = forecastMessage;
  }
}

function setForecast(steps, kind) {
  pauseForecast();
  forecastResult = { steps, kind };
  forecastIndex = 0;
  get("timeline-heading").textContent = kind === "example" ? "5-day outlook · illustrative weather" : "5-day outlook";
  const buttons = steps.map((step, i) => {
    const button = document.createElement("button");
    const when = step.time ? new Date(step.time) : null;
    const title = !when ? "Day " + (step.day + 1) : step.day === 0 ? "Today" : dayFormat.format(when);
    const score = indexValue(step.stats.mean_score);
    const { temp_c, rh_pct, wind_ms } = step.weather;
    button.type = "button";
    button.setAttribute("aria-label", title + ", mean index " + score + " of 100");
    button.title = (when ? formattedTime(step.time) + " · " : "") + "Area ≥ 70: " + number(step.stats.high_percent, "%");
    const label = document.createElement("span");
    label.className = "step-day";
    label.textContent = title;
    const value = document.createElement("strong");
    value.textContent = score;
    const date = document.createElement("span");
    date.className = "step-date";
    date.textContent = when ? shortDateFormat.format(when) : "Example";
    const meter = document.createElement("span");
    meter.className = "forecast-meter";
    const fill = document.createElement("span");
    fill.style.width = step.stats.mean_score + "%";
    fill.style.background = scoreColor(step.stats.mean_score);
    meter.append(fill);
    const conditions = document.createElement("span");
    conditions.className = "step-weather";
    conditions.textContent = number(temp_c, "°") + " · " + number(rh_pct, "%") + " · " + number(wind_ms, " m/s");
    button.append(label, value, date, meter, conditions);
    button.addEventListener("click", () => {
      pauseForecast();
      showForecastStep(i, true);
    });
    return button;
  });
  get("forecast-steps").replaceChildren(...buttons);
}

function showForecastStep(index, animate) {
  forecastIndex = index;
  const step = forecastResult.steps[index];
  const date = step.time ? formattedTime(step.time) : "Example · Day " + (step.day + 1);
  get("timeline-description").textContent = "Mean index per day, scored at 14:00 IST with each day's afternoon weather";
  [...get("forecast-steps").children].forEach((button, i) => button.setAttribute("aria-pressed", String(i === index)));
  applyFrame({ ...step, displayDate: date }, step.scores, animate);
}

function pauseForecast() {
  clearInterval(playTimer);
  playTimer = undefined;
  get("play-forecast-label").textContent = "Play";
  get("play-forecast-icon").textContent = "▶";
}

function playForecast() {
  if (playTimer) {
    pauseForecast();
    return;
  }
  const last = forecastResult.steps.length - 1;
  if (forecastIndex === last) showForecastStep(0, true);
  get("play-forecast-label").textContent = "Pause";
  get("play-forecast-icon").textContent = "Ⅱ";
  playTimer = setInterval(() => {
    showForecastStep(forecastIndex + 1, true);
    if (forecastIndex === last) pauseForecast();
  }, 840);
}

function seedScenario(initial, includeMoisture = false) {
  for (const field of get("scenario-form").querySelectorAll("input")) {
    field.value = field.name === "fuel_moisture"
      ? (includeMoisture && initial.fuel_moisture != null ? (initial.fuel_moisture * 100).toFixed(2) : "")
      : initial[field.name];
  }
}

async function copyArchiveWeather() {
  const date = get("date").value;
  const copy = get("copy-archive");
  const submit = get("run-scenario");
  const feedback = get("scenario-feedback");
  copy.disabled = true;
  submit.disabled = true;
  feedback.classList.remove("error");
  feedback.textContent = "Loading archive weather…";
  try {
    const result = archiveSelection?.result.date === date ? archiveSelection.result :
      await getResponse("/api/frame?date=" + encodeURIComponent(date), { signal: AbortSignal.timeout(20000) })
        .then(response => response.json());
    seedScenario(result.weather, true);
    feedback.textContent = "Weather copied from " + fullDate(date) + ".";
  } catch (error) {
    feedback.classList.add("error");
    feedback.textContent = "Could not copy weather for " + fullDate(date) + ". " + error.message;
  } finally {
    copy.disabled = false;
    submit.disabled = false;
  }
}

async function runScenario(event) {
  event.preventDefault();
  const form = get("scenario-form");
  const submit = get("run-scenario");
  if (submit.disabled) return;
  const copy = get("copy-archive");
  const feedback = get("scenario-feedback");
  const fields = Object.fromEntries([...new FormData(form)].filter(([, value]) => value !== "")
    .map(([key, value]) => [key, Number(value) / (key === "fuel_moisture" ? 100 : 1)]));
  feedback.classList.remove("error");
  if (fields.rain_7d_mm < fields.rain_24h_mm) {
    feedback.classList.add("error");
    feedback.textContent = "7-day rainfall must include the last 24 hours.";
    return;
  }
  submit.disabled = true;
  copy.disabled = true;
  feedback.textContent = "Scoring scenario…";
  try {
    [scenarioResult] = await scorePrediction([{ weather: fields }], AbortSignal.timeout(20000));
    feedback.textContent = "Scenario applied · " + backendLabel(scenarioResult.backend);
    if (predictionView && predictionMode === "scenario") {
      get("prediction-status").textContent = "Custom weather · " + backendLabel(scenarioResult.backend) + " model";
      applyFrame({ ...scenarioResult, displayDate: "Custom scenario" }, scenarioResult.scores, true);
    }
  } catch (error) {
    feedback.classList.add("error");
    feedback.textContent = error.message;
  } finally {
    submit.disabled = false;
    copy.disabled = false;
  }
}

function initializePrediction() {
  get("archive-tab").addEventListener("click", () => setPredictionView(false));
  get("prediction-tab").addEventListener("click", () => setPredictionView(true));
  get("forecast-mode").addEventListener("click", () => {
    predictionMode = "forecast";
    renderPredictionMode();
    if (!forecastResult && !forecastError) requestForecast();
  });
  get("scenario-mode").addEventListener("click", () => {
    predictionMode = "scenario";
    pauseForecast();
    if (get("scenario-temp").value === "") seedScenario(archiveSelection?.result.weather || predictionExample[0].weather);
    renderPredictionMode();
  });
  get("scenario-form").addEventListener("submit", runScenario);
  get("copy-archive").addEventListener("click", copyArchiveWeather);
  get("refresh-forecast").addEventListener("click", requestForecast);
  get("play-forecast").addEventListener("click", playForecast);
  document.addEventListener("visibilitychange", () => { if (document.hidden) pauseForecast(); });
}
