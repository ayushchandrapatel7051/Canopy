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


def number_in_range(value, low, high):
    return type(value) in (int, float) and low <= value <= high


def scenario_weather(inputs, model):
    if not isinstance(inputs, dict) or inputs.keys() - WEATHER_LIMITS.keys():
        raise ValueError("Send weather fields for each scenario.")
    weather = {}
    for key, (low, high) in WEATHER_LIMITS.items():
        value = inputs.get(key)
        if value is None and key in ("wind_dir_deg", "fuel_moisture"):
            continue
        if not number_in_range(value, low, high):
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
    local_now = now.astimezone(IST)
    current = local_now.replace(minute=0, second=0, microsecond=0)
    times = hourly["time"]
    if not isinstance(times, list):
        raise ValueError("Hourly timestamps must be an array.")
    frames = []
    for day in DAYS:
        timestamp = current.replace(hour=VALID_HOUR) + timedelta(days=day)
        index = times.index(timestamp.strftime("%Y-%m-%dT%H:%M"))
        start = index - 167
        expected_times = [
            (timestamp - timedelta(hours=offset)).strftime("%Y-%m-%dT%H:%M")
            for offset in range(167, -1, -1)
        ]
        if start < 0 or times[start:index + 1] != expected_times:
            raise ValueError("Hourly weather is incomplete.")

        rain = []
        for index_in_window in range(start, index + 1):
            components = (hourly["rain"][index_in_window], hourly["showers"][index_in_window])
            if not all(number_in_range(value, 0, WEATHER_LIMITS["rain_24h_mm"][1])
                       for value in components):
                raise ValueError("Hourly rainfall is incomplete.")
            rain.append(sum(components))

        weather = {key: hourly[field][index] for key, field in FORECAST_FIELDS.items()}
        weather.update(rain_24h_mm=round(sum(rain[-24:]), 2), rain_7d_mm=round(sum(rain), 2))
        for key, value in weather.items():
            if not number_in_range(value, *WEATHER_LIMITS[key]):
                raise ValueError(f"Hourly weather has an invalid {key} value.")

        hours = round((timestamp - current).total_seconds() / 3600)
        frames.append(dict(day=day, hours=hours, time=timestamp.isoformat(),
                           past=timestamp < local_now, weather=weather))
    return frames


class LiveWeather:
    def __init__(self):
        self.lock = Lock()
        self.hourly = None
        self.fetched_at = None
        self.expires = 0

    def get(self):
        with self.lock:
            now = datetime.now(timezone.utc)
            if (time.monotonic() < self.expires
                    and self.fetched_at.astimezone(IST).date() == now.astimezone(IST).date()):
                frames = forecast_frames(self.hourly, now)
            else:
                with urlopen(WEATHER_URL, timeout=7) as response:
                    payload = json.loads(response.read(256_000))
                frames = forecast_frames(payload["hourly"], now)
                self.hourly = payload["hourly"]
                self.fetched_at = now
                self.expires = time.monotonic() + 600

            return dict(source="Open-Meteo", fetched_at=self.fetched_at.isoformat(), frames=frames)
