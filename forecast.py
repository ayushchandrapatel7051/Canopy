"""Weather inputs for the Bandipur–Mudumalai susceptibility forecast."""

import json
import math
import time
from datetime import datetime, timedelta, timezone
from threading import Lock
from urllib.parse import urlencode
from urllib.request import urlopen
from zoneinfo import ZoneInfo

IST = ZoneInfo("Asia/Kolkata")
LATITUDE, LONGITUDE = 11.7, 76.6
# The archive and both fitted models use 14:00 IST weather, near the daily
# peak of burning conditions, so each forecast day is scored at that hour.
VALID_HOUR = 14
DAYS = (0, 1, 2, 3, 4)
MAX_FRAMES = 7
FORECAST_FIELDS = {"temp_c": "temperature_2m", "rh_pct": "relative_humidity_2m",
                   "wind_ms": "wind_speed_10m", "wind_dir_deg": "wind_direction_10m"}
WEATHER_LIMITS = {"temp_c": (-80, 65), "rh_pct": (0, 100), "wind_ms": (0, 120),
                  "wind_dir_deg": (0, 360), "rain_24h_mm": (0, 2000),
                  "rain_7d_mm": (0, 14000), "fuel_moisture": (0, 1)}
WEATHER_URL = "https://api.open-meteo.com/v1/forecast?" + urlencode({
    "latitude": LATITUDE, "longitude": LONGITUDE, "timezone": "Asia/Kolkata",
    "hourly": ",".join([*FORECAST_FIELDS.values(), "rain", "showers"]),
    "wind_speed_unit": "ms", "past_days": 8, "forecast_days": 5,
})


def estimate_moisture(weather, model):
    p = model["parameters"]
    estimate = (p["intercept"] + p["humidity"] * weather["rh_pct"] / 100
                + p["temperature"] * (weather["temp_c"] - 25) / 10
                + p["rain_7d_gain"] * -math.expm1(-weather["rain_7d_mm"] / p["rain_7d_scale_mm"])
                + p["rain_24h_gain"] * -math.expm1(-weather["rain_24h_mm"] / p["rain_24h_scale_mm"]))
    low, high = model["bounds"]
    return min(high, max(low, estimate))


def scenario_weather(inputs, model):
    if not isinstance(inputs, dict) or inputs.keys() - WEATHER_LIMITS.keys():
        raise ValueError("Send weather fields for each scenario.")
    weather = {}
    for key, (low, high) in WEATHER_LIMITS.items():
        value = inputs.get(key)
        if value is None and key in ("wind_dir_deg", "fuel_moisture"):
            continue
        if type(value) not in (int, float) or not low <= value <= high:
            raise ValueError(f"{key} must be a number between {low} and {high}.")
        weather[key] = float(value)
    if weather["rain_7d_mm"] < weather["rain_24h_mm"]:
        raise ValueError("7-day rainfall must include the last 24 hours.")
    weather["moisture_estimated"] = "fuel_moisture" not in weather
    if weather["moisture_estimated"]:
        weather["fuel_moisture"] = estimate_moisture(weather, model)
    weather["outside_archive"] = [key for key, (low, high) in model["weather_ranges"].items()
                                  if not low <= weather[key] <= high]
    return weather


def forecast_frames(hourly, now):
    current = now.astimezone(IST).replace(minute=0, second=0, microsecond=0)
    times = hourly["time"]
    frames = []
    for day in DAYS:
        timestamp = current.replace(hour=VALID_HOUR) + timedelta(days=day)
        index = times.index(timestamp.strftime("%Y-%m-%dT%H:%M"))
        if index < 167 or times[index - 167] != (timestamp - timedelta(hours=167)).strftime("%Y-%m-%dT%H:%M"):
            raise ValueError("Hourly weather is incomplete.")
        rain = [sum(pair) for pair in zip(hourly["rain"][index - 167:index + 1],
                                         hourly["showers"][index - 167:index + 1], strict=True)]
        weather = {key: hourly[field][index] for key, field in FORECAST_FIELDS.items()}
        if len(rain) != 168 or any(not math.isfinite(value) or value < 0 for value in rain):
            raise ValueError("Hourly rainfall is incomplete.")
        weather.update(rain_24h_mm=round(sum(rain[-24:]), 2), rain_7d_mm=round(sum(rain), 2))
        hours = round((timestamp - current).total_seconds() / 3600)
        frames.append(dict(day=day, hours=hours, time=timestamp.isoformat(),
                           past=timestamp < current, weather=weather))
    return frames


class LiveWeather:
    def __init__(self):
        self.lock = Lock()
        self.cached = None
        self.expires = 0

    def get(self):
        with self.lock:
            if time.monotonic() < self.expires:
                return self.cached
            now = datetime.now(timezone.utc)
            with urlopen(WEATHER_URL, timeout=7) as response:
                payload = json.loads(response.read(256_000))
            self.cached = dict(source="Open-Meteo", fetched_at=now.isoformat(),
                               frames=forecast_frames(payload["hourly"], now))
            self.expires = time.monotonic() + 600
            return self.cached
