"""Fit a fuel-moisture proxy from the bundled daily scenario weather."""

import csv
import json
from pathlib import Path

import numpy as np
from scipy.optimize import least_squares

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "data/model/scenarios_all.csv"
OUTPUT = ROOT / "data/derived/moisture.json"
BOUNDS = (0.02, 0.40)
PARAMETERS = ("intercept", "humidity", "temperature", "rain_7d_gain", "rain_7d_scale_mm",
              "rain_24h_gain", "rain_24h_scale_mm")
INITIAL = (0.02, 0.16, -0.02, 0.25, 50.0, 0.01, 10.0)
LIMITS = ((-1, -1, -1, 0, 1, -1, 0.5), (1, 1, 1, 1, 500, 1, 500))


def predict(p, t, rh, r24, r7):
    # Equilibrium moisture is close to linear in afternoon humidity and
    # temperature; rain wets fuels with a saturating response.
    linear = p[0] + p[1] * rh / 100 + p[2] * (t - 25) / 10
    wetting = p[3] * (1 - np.exp(-r7 / p[4])) + p[5] * (1 - np.exp(-r24 / p[6]))
    return np.clip(linear + wetting, *BOUNDS)


def main():
    with SOURCE.open(newline="") as source:
        rows = list(csv.DictReader(source))
    year = np.array([int(row["date"][:4]) for row in rows])
    t, rh, r24, r7, moisture = np.array([
        [float(row[key]) for row in rows]
        for key in ("temp_c", "rh_pct", "rain_24h_mm", "rain_7d_mm", "fuel_moisture")
    ])
    fit = year <= 2018
    test = year >= 2022
    result = least_squares(lambda p: predict(p, t[fit], rh[fit], r24[fit], r7[fit]) - moisture[fit],
                           INITIAL, bounds=LIMITS)
    if not result.success:
        raise RuntimeError(result.message)
    error = predict(result.x, t[test], rh[test], r24[test], r7[test]) - moisture[test]
    output = {
        "form": "clip(intercept + humidity*RH/100 + temperature*(T-25)/10"
                " + rain_7d_gain*(1-exp(-rain_7d/rain_7d_scale_mm))"
                " + rain_24h_gain*(1-exp(-rain_24h/rain_24h_scale_mm)), bounds)",
        "parameters": dict(zip(PARAMETERS, result.x.tolist())),
        "bounds": list(BOUNDS),
        "valid_hour_ist": 14,
        "fit_years": "2012–2018",
        "test_years": "2022–2025",
        "test_days": int(test.sum()),
        "test_mae_percentage_points": round(float(100 * np.mean(abs(error))), 2),
        "test_p95_error_percentage_points": round(float(100 * np.percentile(abs(error), 95)), 2),
        "previous_linear_mae_percentage_points": 1.48,
        "constant_mae_percentage_points": round(float(100 * np.mean(abs(np.median(moisture[fit]) - moisture[test]))), 2),
        "weather_ranges": {key: [float(series.min()), float(series.max())] for key, series in
                           zip(("temp_c", "rh_pct", "rain_24h_mm", "rain_7d_mm"), (t, rh, r24, r7))},
    }
    OUTPUT.write_text(json.dumps(output, indent=2, ensure_ascii=False) + "\n")
    print(f"Fuel moisture test MAE: {output['test_mae_percentage_points']:.2f} percentage points")


if __name__ == "__main__":
    main()
