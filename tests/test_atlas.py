"""Integration checks for the native service and its self-contained export."""
import base64
import gzip
import json
import re
import unittest
from datetime import datetime, timedelta
from http.client import IncompleteRead
from unittest.mock import patch

import numpy as np

from forecast import DAYS, FORECAST_FIELDS, IST, estimate_moisture, forecast_frames
from server import Atlas, DEFAULT_DATE, ROOT


class ArchiveTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.atlas = Atlas("cpu")
        page = (ROOT / "Canopy.html").read_text()
        payload = re.search(r'<script id="canopy-data"[^>]*>([A-Za-z0-9+/=]+)</script>', page)
        cls.bundle = json.loads(gzip.decompress(base64.b64decode(payload.group(1))))

    def test_full_date_and_terrain_coverage(self):
        catalog = self.atlas.catalog()
        self.assertEqual(list(self.bundle["days"]), catalog["dates"])
        self.assertEqual(len(catalog["moisture_series"]), len(catalog["dates"]))
        self.assertEqual(catalog["training"], self.bundle["catalog"]["training"])
        self.assertEqual(base64.b64decode(self.bundle["elevation"]), self.atlas.elevation.tobytes())
        self.assertEqual(base64.b64decode(self.bundle["fuel"]), self.atlas.fuel.tobytes())

    def test_lossless_scores_and_observations(self):
        order = np.frombuffer(base64.b64decode(self.bundle["order"]), "<u4")
        np.testing.assert_array_equal(np.sort(order), np.flatnonzero(self.atlas.fuel.ravel()))
        for date in ("2012-02-29", "2019-03-15", DEFAULT_DATE, self.atlas.dates[-1]):
            with self.subTest(date=date):
                day = self.bundle["days"][date]
                lengths, values = np.array(day["runs"]).T
                decoded = np.full(self.atlas.fuel.size, 255, "u1")
                decoded[order] = np.repeat(values, lengths)
                status, _, result = self.atlas.route("/api/frame?date=" + date)
                self.assertEqual(status, 200)
                live = json.loads(result)
                self.assertEqual(decoded.tobytes(), self.atlas.route(live["score_url"])[2])
                self.assertEqual(live["hotspots"], self.bundle["observations"][date[:4]])
                self.assertEqual(live["weather"], day["frame"]["weather"])

    def test_dataset_pages_cover_the_archive_in_date_order(self):
        dates = self.atlas.dates
        for start in range(0, len(dates), 100):
            page = start // 100 + 1
            path = "/api/dataset" if page == 1 else f"/api/dataset?page={page}"
            status, _, body = self.atlas.route(path)
            with self.subTest(page=page):
                self.assertEqual(status, 200)
                expected = [dict(date=date, **self.bundle["days"][date]["frame"]["weather"])
                            for date in dates[start:start + 100]]
                self.assertEqual(json.loads(body), dict(page=page, page_size=100, total=len(dates), rows=expected))
        for invalid in ("", "0", "1.5", "9999", "1&page=2"):
            self.assertEqual(self.atlas.route(f"/api/dataset?page={invalid}")[0], 400)

    def test_routes_reject_unavailable_dates_and_paths(self):
        for path in ("/api/frame", "/api/scores?date=2025-06-01", "/api/frame?date=bad"):
            self.assertEqual(self.atlas.route(path)[0], 400)
        for path in ("/data/model/fuel.u8", "/../server.py"):
            self.assertEqual(self.atlas.route(path)[0], 404)

    def test_interrupted_weather_transfer_returns_gateway_error(self):
        with patch("forecast.urlopen", side_effect=IncompleteRead(b"")), self.assertLogs(level="WARNING"):
            status, _, body = self.atlas.route("/api/forecast-weather")
        self.assertEqual(status, 502)
        self.assertIn("error", json.loads(body))

    def test_custom_weather_changes_the_native_score_and_preserves_the_mask(self):
        wet = dict(temp_c=23, rh_pct=85, wind_ms=1, rain_24h_mm=16, rain_7d_mm=40)
        dry = dict(temp_c=34, rh_pct=21, wind_ms=4, rain_24h_mm=0, rain_7d_mm=2)
        low, high, measured = self.atlas.predict({"weather": [wet, dry, dict(dry, fuel_moisture=0.2)]})["frames"]
        self.assertGreater(high["stats"]["mean_score"], low["stats"]["mean_score"])
        self.assertGreater(high["stats"]["mean_score"], measured["stats"]["mean_score"])
        self.assertTrue(low["weather"]["moisture_estimated"])
        self.assertFalse(measured["weather"]["moisture_estimated"])
        for frame in (low, high, measured):
            pixels = np.frombuffer(base64.b64decode(frame["pixels"]), "u1")
            np.testing.assert_array_equal(pixels == 255, self.atlas.fuel.ravel() == 0)
        with self.assertRaisesRegex(ValueError, "7-day rainfall"):
            self.atlas.predict({"weather": [dict(wet, rain_7d_mm=10)]})

    def test_live_forecast_scores_each_day_at_the_training_hour(self):
        start = datetime(2025, 12, 24, tzinfo=IST)
        hourly = {field: [20] * 320 for field in FORECAST_FIELDS.values()}
        hourly["time"] = [(start + timedelta(hours=i)).strftime("%Y-%m-%dT%H:%M") for i in range(320)]
        hourly["rain"] = [0.0] * 320
        hourly["showers"] = [0.0] * 320
        hourly["showers"][180] = 5.0
        hourly["rain"][181] = 3.0
        now = start + timedelta(hours=180, minutes=15)
        frames = forecast_frames(hourly, now)
        self.assertEqual(tuple(frame["day"] for frame in frames), DAYS)
        self.assertEqual(frames[0]["time"], "2025-12-31T14:00:00+05:30")
        self.assertEqual(frames[-1]["time"], "2026-01-04T14:00:00+05:30")
        self.assertEqual([frame["hours"] for frame in frames], [2, 26, 50, 74, 98])
        self.assertFalse(frames[0]["past"])
        self.assertEqual([frame["weather"]["rain_24h_mm"] for frame in frames], [8, 0, 0, 0, 0])
        self.assertEqual([frame["weather"]["rain_7d_mm"] for frame in frames], [8, 8, 8, 8, 8])

    def test_moisture_estimate_tracks_the_archive_proxy(self):
        model = self.atlas.moisture_model
        errors = [abs(estimate_moisture(weather, model) - weather["fuel_moisture"])
                  for date, weather in self.atlas.weather.items() if date >= "2022"]
        self.assertLess(sum(errors) / len(errors), 0.006)

if __name__ == "__main__":
    unittest.main()
