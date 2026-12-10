"""Local historical wildfire atlas and native raster scoring service."""
import argparse
import base64
import csv
import hashlib
import json
import logging
import mimetypes
import re
from collections import defaultdict
from functools import lru_cache
from http.client import HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import struct
import subprocess
import tempfile
from threading import BoundedSemaphore
from urllib.parse import parse_qs, urlsplit

import numpy as np

from forecast import MAX_FRAMES, LiveWeather, scenario_weather

ROOT = Path(__file__).resolve().parent
SOURCE = ROOT / "data/model"
DERIVED = ROOT / "data/derived"
WEB = ROOT / "web"
BINARY = ROOT / "build/susceptibility"
DEFAULT_DATE = "2025-03-15"
DATASET_PAGE_SIZE = 100


def read_csv(path):
    with path.open(newline="", encoding="utf-8") as stream:
        return list(csv.DictReader(stream))


def respond_json(status, data):
    return status, "application/json; charset=utf-8", json.dumps(data, allow_nan=False).encode()


class Atlas:
    def __init__(self, backend="auto"):
        self.backend = backend
        self.workers = BoundedSemaphore(2)
        self.live_weather = LiveWeather()
        self.grid = json.loads((SOURCE / "grid.json").read_text())
        shape = (self.grid["rows"], self.grid["cols"])
        self.elevation = np.fromfile(SOURCE / "elev.f32", "<f4").reshape(shape)
        self.fuel = np.fromfile(SOURCE / "fuel.u8", "u1").reshape(shape)
        self.baseline = np.fromfile(DERIVED / "baseline.f32", "<f4").reshape(shape)
        self.training = json.loads((DERIVED / "model.json").read_text())
        self.moisture_model = json.loads((DERIVED / "moisture.json").read_text())
        if hashlib.sha256(self.baseline.tobytes()).hexdigest() != self.training["provenance"]["baseline_sha256"]:
            raise ValueError("baseline.f32 and model.json belong to different training runs")
        if not np.array_equal(np.isfinite(self.baseline), self.fuel != 0):
            raise ValueError("Model mask does not match the supplied fuel grid")
        dr, dc = np.gradient(self.elevation.astype(float), self.grid["cell_m"])
        self.slope = np.degrees(np.arctan(np.hypot(dr, dc))).astype("<f4")
        self.weather = {}
        for record in read_csv(SOURCE / "scenarios_all.csv"):
            date = record.pop("date")
            self.weather[date] = {k: float(v) for k, v in record.items()}
        self.dates = sorted(self.weather)
        self.hotspots = defaultdict(set)
        for split in ("fit", "val", "test"):
            for record in read_csv(SOURCE / f"hotspots_{split}.csv"):
                row, col = int(record["row"]), int(record["col"])
                if not (0 <= row < shape[0] and 0 <= col < shape[1]):
                    raise ValueError(f"Hotspot outside study grid: {record}")
                self.hotspots[record["year"]].add((row, col))
        self.places = []
        for p in read_csv(ROOT / "data/context/places.csv"):
            self.places.append(dict(
                name=p["name"], kind=p["kind"], url=p["url"],
                row=(self.grid["y0"] - float(p["northing_m"])) / self.grid["cell_m"] - 0.5,
                col=(float(p["easting_m"]) - self.grid["x0"]) / self.grid["cell_m"] - 0.5,
            ))

    def catalog(self):
        return {
            "location": "Bandipur–Mudumalai", "grid": self.grid, "dates": self.dates,
            "moisture_series": [self.weather[d]["fuel_moisture"] for d in self.dates],
            "default_date": DEFAULT_DATE, "training": self.training, "places": self.places,
            "moisture_model": self.moisture_model,
            "terrain": {"elevation_min": float(self.elevation.min()), "elevation_max": float(self.elevation.max())},
            "sources": [
                {"name": "ESA WorldCover 2021 v200", "detail": "Supplied land-cover raster, aggregated to 100 m. Fuel classes retain their supplied numeric codes. © ESA WorldCover, CC BY 4.0.", "url":"https://doi.org/10.5281/zenodo.7254221"},
                {"name": "Copernicus DEM GLO-30", "detail": "Supplied elevation surface, resampled to the study grid. Source: ESA / Airbus."},
                {"name": "Open-Meteo · ERA5", "detail": "Supplied archive at 11.700° N, 76.600° E. January–May, 2012–2025. One weather scenario per day, with conditions at 14:00 IST.", "url":"https://open-meteo.com/en/docs/historical-weather-api"},
                {"name": "Open-Meteo Forecast", "detail": "Forecast model weather at the same point. Each of the next five days is scored at 14:00 IST, the hour used by the archive and the fitted models.", "url":"https://open-meteo.com/en/docs"},
                {"name": "Historical hotspot records", "detail": "Unique observed grid cells for the selected year. The supplied archive omits sensor identity and exact observation dates."},
                {"name": "© OpenStreetMap contributors", "detail": "Village and landmark coordinates. ODbL. Each record in data/context/places.csv links to its source.", "url":"https://www.openstreetmap.org/copyright"},
                {"name": "Gazette of India", "detail": "Moyar village coordinates from the Mudumalai eco-sensitive zone notification, S.O. 4498(E).", "url":self.places[-1]["url"]},
            ],
        }

    def scores(self, date, backend):
        return self.score_weather(self.weather[date], backend)

    def score_weather(self, weather, backend):
        rows, cols = self.baseline.shape
        values = (self.baseline, weather["fuel_moisture"], weather["temp_c"], weather["rh_pct"],
                  weather["wind_ms"], self.slope, weather["rain_24h_mm"])
        with self.workers, tempfile.TemporaryDirectory(prefix="canopy-") as temp:
            inputs, output = Path(temp) / "input.bin", Path(temp) / "scores.f32"
            with inputs.open("wb") as f:
                f.write(struct.pack("<4sII", b"WFS1", cols, rows))
                for item in values:
                    plane = item if isinstance(item, np.ndarray) else np.full((rows, cols), item, dtype="<f4")
                    plane.tofile(f)
            try:
                p = subprocess.run([BINARY, "--backend", backend, "--input", inputs, "--output", output],
                                   capture_output=True, text=True, timeout=30)
            except FileNotFoundError as exc:
                raise RuntimeError("Native scorer missing. Run make from the project directory.") from exc
            if p.returncode:
                raise RuntimeError(p.stderr.strip() or "Native scoring failed")
            report = json.loads(p.stdout)
            scores = np.fromfile(output, "<f4").reshape(rows, cols)
            if report["cells"] != scores.size or not np.array_equal(np.isfinite(scores), self.fuel != 0):
                raise RuntimeError("Native scorer returned an invalid grid")
            return scores, report["backend"]

    @lru_cache(maxsize=32)
    def frame(self, date):
        frame, pixels = self.weather_frame(self.weather[date])
        frame.update(date=date, hotspots=sorted(self.hotspots[date[:4]]), score_url="/api/scores?date=" + date)
        return frame, pixels

    def weather_frame(self, weather):
        scores, backend = self.score_weather(weather, self.backend)
        active = self.fuel != 0
        units = np.full(scores.shape, 255, dtype="u1")
        units[active] = np.rint(100 * scores[active]).astype("u1")
        stats = {
            "active_cells": int(active.sum()),
            "mean_score": round(float(100 * scores[active].mean()), 2),
            "high_percent": round(float(100 * np.mean(units[active] >= 70)), 2),
        }
        return {"backend": backend, "weather": weather, "stats": stats}, units.tobytes()

    def predict(self, body):
        if not isinstance(body, dict) or not isinstance(inputs := body.get("weather"), list) or not 1 <= len(inputs) <= MAX_FRAMES:
            raise ValueError(f"Send between 1 and {MAX_FRAMES} weather frames.")
        scenarios = [scenario_weather(item, self.moisture_model) for item in inputs]
        frames = []
        for weather in scenarios:
            frame, pixels = self.weather_frame(weather)
            frame["pixels"] = base64.b64encode(pixels).decode("ascii")
            frames.append(frame)
        return {"frames": frames}

    def route(self, url):
        parts = urlsplit(url)
        path = parts.path
        if path == "/api/catalog":
            return respond_json(200, self.catalog())
        if path == "/api/dataset":
            pages = parse_qs(parts.query, keep_blank_values=True).get("page", ["1"])
            last_page = (len(self.dates) + DATASET_PAGE_SIZE - 1) // DATASET_PAGE_SIZE
            if len(pages) != 1 or len(pages[0]) > len(str(last_page)) or not re.fullmatch(r"[1-9][0-9]*", pages[0]):
                return respond_json(400, {"error": "Select an available dataset page."})
            page = int(pages[0])
            if page > last_page:
                return respond_json(400, {"error": "Select an available dataset page."})
            start = (page - 1) * DATASET_PAGE_SIZE
            dates = self.dates[start:start + DATASET_PAGE_SIZE]
            return respond_json(200, {
                "page": page, "page_size": DATASET_PAGE_SIZE, "total": len(self.dates),
                "rows": [dict(date=date, **self.weather[date]) for date in dates],
            })
        if path == "/api/forecast-weather":
            try:
                return respond_json(200, self.live_weather.get())
            except (OSError, HTTPException, ValueError, IndexError, KeyError, TypeError):
                logging.warning("Could not load Open-Meteo forecast", exc_info=True)
                return respond_json(502, {"error": "Open-Meteo weather is unavailable. You can still run a custom scenario."})
        if path in ("/api/frame", "/api/scores"):
            dates = parse_qs(parts.query).get("date", [])
            if len(dates) != 1 or dates[0] not in self.weather:
                return respond_json(400, {"error": "Select an available archive date."})
            frame, pixels = self.frame(dates[0])
            if path == "/api/scores":
                return 200, "application/octet-stream", pixels
            return respond_json(200, frame)
        if path in ("/api/terrain/fuel", "/api/terrain/elevation"):
            data = self.fuel if path.endswith("/fuel") else self.elevation
            return 200, "application/octet-stream", data.tobytes()
        # Serve only the web application's immediate assets.
        asset = path[1:] if path != "/" else "index.html"
        if "/" not in asset and not asset.startswith(".") and (WEB / asset).is_file():
            return 200, mimetypes.guess_type(asset)[0] or "application/octet-stream", (WEB / asset).read_bytes()
        return respond_json(404, {"error": "Resource not found."})


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        try:
            response = self.server.atlas.route(self.path)
        except (OSError, RuntimeError, ValueError, subprocess.TimeoutExpired):
            logging.exception("Archive request failed")
            response = respond_json(503, {"error": "Scoring unavailable. Check server output."})
        self.send_body(response)

    def do_POST(self):
        if self.path != "/api/predict":
            self.send_body(respond_json(404, {"error": "Resource not found."}))
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length < 1 or length > 8192:
                raise ValueError("Send a JSON request of at most 8192 bytes.")
            if self.headers.get_content_type() != "application/json":
                raise ValueError("Use application/json for predictions.")
            data = json.loads(self.rfile.read(length))
            response = respond_json(200, self.server.atlas.predict(data))
        except ValueError as error:
            response = respond_json(400, {"error": str(error)})
        except (OSError, RuntimeError, subprocess.TimeoutExpired):
            logging.exception("Prediction failed")
            response = respond_json(503, {"error": "Prediction scoring unavailable. Check server output."})
        self.send_body(response)

    def send_body(self, response):
        status, kind, body = response
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--backend", choices=["auto", "cpu", "cuda"], default="auto",
                        help="auto uses CUDA when available and falls back to CPU (default)")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--check", action="store_true", help="Score the default archive date and exit")
    parser.add_argument("--verify-cuda", action="store_true", help="Compare full-resolution CPU and GPU scores and exit")
    args = parser.parse_args()
    atlas = Atlas(args.backend)
    if args.verify_cuda:
        for date in (atlas.dates[0], DEFAULT_DATE, atlas.dates[-1]):
            cpu, _ = atlas.scores(date, "cpu")
            cuda, used = atlas.scores(date, "cuda")
            np.testing.assert_allclose(cpu, cuda, atol=1e-6, rtol=1e-6, equal_nan=True)
            print(f"{date} {used}: {cuda.size} cells match CPU (max Δ {np.nanmax(abs(cuda-cpu)):.3g})")
        return
    try:
        frame, _ = atlas.frame(DEFAULT_DATE)
    except RuntimeError as error:
        if args.backend == "cuda":
            raise RuntimeError(f"{error}\nTo use the atlas with CPU fallback, rerun with --backend auto.") from error
        raise
    print(f"Canopy · {frame['backend'].upper()} · {len(atlas.dates):,} archive days · {frame['stats']['active_cells']:,} scored cells", flush=True)
    if args.check:
        print(json.dumps(frame["stats"]))
        return
    with ThreadingHTTPServer((args.host, args.port), Handler) as httpd:
        httpd.atlas = atlas
        print(f"http://{args.host}:{httpd.server_port}", flush=True)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, subprocess.TimeoutExpired) as error:
        raise SystemExit(str(error)) from error
