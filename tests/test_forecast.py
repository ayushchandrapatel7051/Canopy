import json
import unittest
from datetime import datetime, timedelta
from io import BytesIO
from unittest.mock import patch

from forecast import FORECAST_FIELDS, IST, LiveWeather, forecast_frames


def hourly_weather():
    start = datetime(2025, 12, 24, tzinfo=IST)
    times = [(start + timedelta(hours=i)).strftime("%Y-%m-%dT%H:%M") for i in range(336)]
    hourly = {field: [20] * len(times) for field in FORECAST_FIELDS.values()}
    hourly.update(time=times, rain=[0] * len(times), showers=[0] * len(times))
    return hourly


class ForecastTests(unittest.TestCase):
    def test_rejects_missing_timestamp_array(self):
        hourly = hourly_weather()
        hourly["time"] = None
        with self.assertRaisesRegex(ValueError, "Hourly timestamps"):
            forecast_frames(hourly, datetime(2025, 12, 31, 12, tzinfo=IST))

    def test_rejects_duplicate_timestamp_in_rainfall_window(self):
        hourly = hourly_weather()
        hourly["time"][100] = hourly["time"][99]
        with self.assertRaisesRegex(ValueError, "Hourly weather is incomplete"):
            forecast_frames(hourly, datetime(2025, 12, 31, 12, tzinfo=IST))

    def test_rejects_invalid_rainfall_component_even_if_hourly_sum_is_valid(self):
        hourly = hourly_weather()
        hourly["rain"][100] = -1
        hourly["showers"][100] = 2
        with self.assertRaisesRegex(ValueError, "Hourly rainfall is incomplete"):
            forecast_frames(hourly, datetime(2025, 12, 31, 12, tzinfo=IST))

    def test_refetches_after_missing_temperature(self):
        hourly = hourly_weather()
        invalid = dict(hourly, temperature_2m=[None] * len(hourly["time"]))
        responses = [BytesIO(json.dumps({"hourly": payload}).encode()) for payload in (invalid, hourly)]
        with patch("forecast.urlopen", side_effect=responses) as fetch, patch("forecast.datetime") as clock:
            clock.now.return_value = datetime(2025, 12, 31, 12, tzinfo=IST)
            live = LiveWeather()
            with self.assertRaisesRegex(ValueError, "invalid temp_c"):
                live.get()
            self.assertEqual(live.get()["frames"][0]["weather"]["temp_c"], 20)
        self.assertEqual(fetch.call_count, 2)

    def test_cached_frames_use_current_hour_and_actual_snapshot_time(self):
        payload = BytesIO(json.dumps({"hourly": hourly_weather()}).encode())
        with patch("forecast.urlopen", return_value=payload) as fetch, patch("forecast.datetime") as clock:
            clock.now.side_effect = (
                datetime(2025, 12, 31, 13, 58, tzinfo=IST),
                datetime(2025, 12, 31, 14, 1, tzinfo=IST),
            )
            live = LiveWeather()
            first = live.get()["frames"][0]
            second = live.get()["frames"][0]

        self.assertEqual((first["hours"], first["past"]), (1, False))
        self.assertEqual((second["hours"], second["past"]), (0, True))
        fetch.assert_called_once()

    def test_refetches_when_ist_date_rolls_over_within_cache_lifetime(self):
        encoded = json.dumps({"hourly": hourly_weather()}).encode()
        with patch("forecast.urlopen", side_effect=[BytesIO(encoded), BytesIO(encoded)]) as fetch:
            with patch("forecast.datetime") as clock:
                clock.now.side_effect = (
                    datetime(2025, 12, 31, 23, 58, tzinfo=IST),
                    datetime(2026, 1, 1, 0, 1, tzinfo=IST),
                )
                live = LiveWeather()
                first = live.get()
                second = live.get()

        self.assertEqual(first["frames"][0]["time"], "2025-12-31T14:00:00+05:30")
        self.assertEqual(second["frames"][0]["time"], "2026-01-01T14:00:00+05:30")
        self.assertEqual(second["frames"][-1]["time"], "2026-01-05T14:00:00+05:30")
        self.assertEqual(fetch.call_count, 2)
