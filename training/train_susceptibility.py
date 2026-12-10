#!/usr/bin/env python3
"""Fit a static, presence-background spatial susceptibility model."""

import argparse
import ctypes
import hashlib
import json
import struct
import subprocess
import tempfile
from pathlib import Path

import numpy as np
from scipy import __version__ as scipy_version
from scipy.ndimage import gaussian_filter
from scipy.optimize import minimize
from scipy.special import logsumexp

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "data" / "model"
OUTPUT = ROOT / "data" / "derived"
PERIODS = {"fit": (2012, 2018), "validation": (2019, 2021), "test": (2022, 2025)}
HOTSPOT_FILES = {
    "fit": "hotspots_fit.csv",
    "validation": "hotspots_val.csv",
    "test": "hotspots_test.csv",
}
BANDWIDTH_M = (300, 700, 1500, 3000)
DENSITY_WEIGHT = (0, 0.25, 0.5, 0.75, 1)
RIDGE = 0.01
CUDA_LIBRARY = ROOT / "build" / "libwildfire_smoothing.so"


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--backend", choices=("cpu", "cuda"), default="cpu",
                        help="Gaussian smoothing backend (default: cpu)")
    parser.add_argument("--cuda-library", type=Path, default=CUDA_LIBRARY,
                        help="Path to the smoothing library built by make cuda")
    parser.add_argument("--native-score", type=Path,
                        help="Path to a prebuilt native susceptibility scorer")
    return parser, parser.parse_args()


class CudaGaussianFilter:
    def __init__(self, library):
        try:
            self.library = ctypes.CDLL(str(library.resolve()))
            self.smooth = self.library.wildfire_gaussian_smooth
        except (OSError, AttributeError) as error:
            raise RuntimeError(f"Could not load CUDA smoothing library {library}: {error}") from error
        array = np.ctypeslib.ndpointer(dtype=np.float64, flags=("C_CONTIGUOUS", "ALIGNED"))
        self.smooth.argtypes = [
            array, array, ctypes.c_size_t, ctypes.c_size_t, array, ctypes.c_int,
            ctypes.POINTER(ctypes.c_char), ctypes.c_size_t,
        ]
        self.smooth.restype = ctypes.c_int

    def __call__(self, values, sigma, *, mode):
        if mode != "constant":
            raise ValueError("CUDA Gaussian smoothing requires zero padding")
        radius = int(4.0 * sigma + 0.5)
        offsets = np.arange(-radius, radius + 1, dtype=np.float64)
        weights = np.exp((-0.5 / sigma**2) * offsets**2)
        weights /= weights.sum()
        output = np.empty_like(values)
        error = ctypes.create_string_buffer(512)
        status = self.smooth(values, output, *values.shape, weights, radius, error, len(error))
        if status:
            detail = error.value.decode(errors="replace")
            raise RuntimeError(f"CUDA Gaussian smoothing failed (status {status}): {detail}")
        return output


def read_hotspots(path, period, shape, burnable, indices):
    records = np.loadtxt(path, delimiter=",", skiprows=1, dtype=np.int64, ndmin=2)
    row, col, year = records.T
    if not ((row >= 0) & (row < shape[0]) & (col >= 0) & (col < shape[1])).all():
        raise ValueError(f"Out-of-grid record in {path.name}")
    if not ((year >= period[0]) & (year <= period[1])).all():
        raise ValueError(f"Out-of-period record in {path.name}")
    unique = np.unique(records, axis=0)
    row, col, year = unique.T
    selected = burnable[row, col]
    samples = {
        int(y): indices[row[selected & (year == y)], col[selected & (year == y)]]
        for y in np.unique(year[selected])
    }
    stats = {
        "year_range": list(period),
        "input_rows": len(records),
        "duplicate_cell_year_rows": len(records) - len(unique),
        "nonburnable_cell_year_rows": int((~selected).sum()),
        "cell_years": int(selected.sum()),
        "unique_cells": len(np.unique(unique[selected, :2], axis=0)),
        "cell_years_by_year": {y: len(points) for y, points in samples.items()},
    }
    return samples, stats


def fit_terrain(features, fit):
    # Give each fit year equal weight so an unusually large detection year
    # cannot dominate the estimated spatial distribution.
    positive_mean = np.mean([features[points].mean(axis=0) for points in fit.values()], axis=0)

    def objective(coefficients):
        scores = features @ coefficients
        normalizer = logsumexp(scores)
        probabilities = np.exp(scores - normalizer)
        loss = normalizer - positive_mean @ coefficients + 0.5 * RIDGE * (coefficients @ coefficients)
        gradient = probabilities @ features - positive_mean + RIDGE * coefficients
        return loss, gradient

    result = minimize(objective, np.zeros(features.shape[1]), jac=True, method="L-BFGS-B")
    if not result.success:
        raise RuntimeError(result.message)
    return result.x


def fit_density(fit, burnable, bandwidth_cells, smooth):
    # Smooth equal-weight yearly distributions, then put the mass back onto
    # burnable cells. Mix in 5% uniform mass for cells far from historical points.
    counts = np.zeros(burnable.shape)
    burnable_indices = np.flatnonzero(burnable)
    for points in fit.values():
        np.add.at(counts.ravel(), burnable_indices[points], 1 / (len(fit) * len(points)))
    density = smooth(counts, bandwidth_cells, mode="constant")[burnable]
    return 0.95 * density / density.sum() + 0.05 / len(density)


def native_adjusted_scores(baseline, grade, native_score):
    """Use the serving kernel with spatially constant, neutral weather."""
    neutral_moisture = np.full_like(baseline, 0.15)
    neutral_temperature = np.full_like(baseline, 25)
    neutral_humidity = np.full_like(baseline, 50)
    neutral_wind = np.full_like(baseline, 2)
    slope = np.degrees(np.arctan(grade)).astype("<f4")
    neutral_rain = np.zeros_like(baseline)
    planes = (
        baseline, neutral_moisture, neutral_temperature, neutral_humidity,
        neutral_wind, slope, neutral_rain,
    )
    with tempfile.TemporaryDirectory(prefix="wildfire-score-") as directory:
        temporary = Path(directory)
        if native_score is None:
            build = subprocess.run(
                ["make", "cpu", f"BUILD_DIR={temporary}"], cwd=ROOT,
                text=True, capture_output=True,
            )
            if build.returncode:
                raise RuntimeError(f"Could not build native scorer: {build.stderr.strip()}")
            native_score = temporary / "susceptibility"
        packet = temporary / "input.bin"
        output = temporary / "scores.f32"
        with packet.open("wb") as stream:
            rows, cols = baseline.shape
            stream.write(struct.pack("<4sII", b"WFS1", cols, rows))
            for plane in planes:
                plane.tofile(stream)
        result = subprocess.run(
            [str(native_score.resolve()), "--backend", "cpu", "--input", str(packet), "--output", str(output)],
            text=True, capture_output=True,
        )
        if result.returncode:
            raise RuntimeError(f"Native score evaluation failed: {result.stderr.strip()}")
        scores = np.fromfile(output, "<f4").reshape(baseline.shape)
    if not np.array_equal(np.isfinite(scores), np.isfinite(baseline)):
        raise ValueError("Native evaluation returned an unexpected valid-cell mask")
    return scores


def evaluate(values, samples, *, spatial_likelihood=True):
    area = np.sort(values)
    size = len(area)
    cutoff = area[-int(np.ceil(0.10 * size))]
    low, high = np.searchsorted(area, cutoff, side="left"), np.searchsorted(area, cutoff, side="right")
    tie_credit = (0.10 * size - (size - high)) / (high - low)
    yearly = {}
    for year, points in samples.items():
        scores = values[points]
        left = np.searchsorted(area, scores, side="left")
        right = np.searchsorted(area, scores, side="right")
        yearly[year] = {
            "auc": float(((left + right) / (2 * size)).mean()),
            "top_10_percent_capture": float(np.mean((scores > cutoff) + tie_credit * (scores == cutoff))),
        }
        if spatial_likelihood:
            yearly[year]["mean_log_lift"] = float(np.mean(np.log(scores * size)))
    observations = np.concatenate(list(samples.values()))
    observed_scores = values[observations]
    left = np.searchsorted(area, observed_scores, side="left")
    right = np.searchsorted(area, observed_scores, side="right")
    metrics = {
        "pooled_auc": float(((left + right) / (2 * size)).mean()),
        "pooled_top_10_percent_capture": float(
            np.mean((observed_scores > cutoff) + tie_credit * (observed_scores == cutoff))
        ),
        "by_year": yearly,
    }
    if spatial_likelihood:
        metrics["macro_mean_log_lift"] = float(np.mean([year["mean_log_lift"] for year in yearly.values()]))
    return metrics


def train(args):
    smooth = gaussian_filter if args.backend == "cpu" else CudaGaussianFilter(args.cuda_library)
    grid = json.loads((SOURCE / "grid.json").read_text())
    shape = (grid["rows"], grid["cols"])
    fuel = np.fromfile(SOURCE / "fuel.u8", dtype="u1").reshape(shape)
    elevation = np.fromfile(SOURCE / "elev.f32", dtype="<f4").reshape(shape).astype(float)
    if not np.isin(fuel, np.arange(5)).all() or not np.isfinite(elevation).all():
        raise ValueError("Unrecognized fuel code or nonfinite source elevation")
    burnable = fuel != 0
    n = int(burnable.sum())
    indices = np.full(shape, -1, dtype=int)
    indices[burnable] = np.arange(n)

    fit, fit_stats = read_hotspots(SOURCE / HOTSPOT_FILES["fit"], PERIODS["fit"], shape, burnable, indices)
    val, val_stats = read_hotspots(
        SOURCE / HOTSPOT_FILES["validation"], PERIODS["validation"], shape, burnable, indices
    )
    fuel_features = np.eye(4)[fuel[burnable] - 1]
    drow, dcol = np.gradient(elevation, grid["cell_m"])
    grade = np.hypot(drow, dcol)
    terrain = np.column_stack([elevation[burnable], grade[burnable]])
    terrain = (terrain - terrain.mean(axis=0)) / terrain.std(axis=0)
    features = np.column_stack([fuel_features, terrain, terrain**2])
    terrain_coefficients = fit_terrain(features, fit)
    fuel_coefficients = fit_terrain(fuel_features, fit)
    terrain_scores = features @ terrain_coefficients
    fuel_scores = fuel_features @ fuel_coefficients
    terrain_probabilities = np.exp(terrain_scores - logsumexp(terrain_scores))
    fuel_probabilities = np.exp(fuel_scores - logsumexp(fuel_scores))
    density = {
        meters: fit_density(fit, burnable, meters / grid["cell_m"], smooth)
        for meters in BANDWIDTH_M
    }

    candidates = []
    for weight in DENSITY_WEIGHT:
        for meters in BANDWIDTH_M if weight else (None,):
            probabilities = terrain_probabilities if meters is None else (
                (1 - weight) * terrain_probabilities + weight * density[meters]
            )
            metrics = evaluate(probabilities, val)
            candidates.append((metrics, weight, meters, probabilities))

    def validation_score(candidate):
        return candidate[0]["macro_mean_log_lift"]

    val_metrics, weight, meters, selected_fit_only = max(candidates, key=validation_score)
    density_candidate = max((candidate for candidate in candidates if candidate[1] == 1), key=validation_score)
    # With the configuration frozen, refit it on fit and validation years so
    # the served baseline reflects 2019–2021 hotspots as well.
    refit = {**fit, **val}
    refit_terrain = features @ fit_terrain(features, refit)
    refit_terrain = np.exp(refit_terrain - logsumexp(refit_terrain))
    chosen = refit_terrain if meters is None else (
        (1 - weight) * refit_terrain + weight * fit_density(refit, burnable, meters / grid["cell_m"], smooth)
    )
    scores = np.full(shape, np.nan, dtype="<f4")
    scores[burnable] = np.log(chosen * n)
    # Open the held-out records only after freezing the model selection.
    test, test_stats = read_hotspots(
        SOURCE / HOTSPOT_FILES["test"], PERIODS["test"], shape, burnable, indices
    )
    footprint = np.unique(np.concatenate(list(fit.values()) + list(val.values())))
    unseen_test = {year: points[~np.isin(points, footprint)] for year, points in test.items()}
    unseen_test = {year: points for year, points in unseen_test.items() if len(points)}
    models = {
        "selected": np.exp(scores[burnable].astype(float)) / n,
        "selected_fit_years_only": selected_fit_only,
        "uniform": np.full(n, 1 / n),
        "fuel_only": fuel_probabilities,
        "fuel_and_terrain": terrain_probabilities,
        "fit_density_only": density_candidate[3],
    }
    sources = ["grid.json", "fuel.u8", "elev.f32", "provenance.txt", *HOTSPOT_FILES.values()]
    native_scores = native_adjusted_scores(scores, grade, args.native_score)
    test_metrics = {name: evaluate(probs, test) for name, probs in models.items()}
    test_metrics["native_slope_adjusted"] = evaluate(native_scores[burnable], test, spatial_likelihood=False)
    metadata = {
        "schema_version": 1,
        "grid": grid,
        "raster": {
            "file": "baseline.f32",
            "dtype": "<f4",
            "order": "C",
            "masked_value": "NaN",
            "quantity": "log odds for equal prior hotspot vs uniform burnable background",
            "interpretation": "relative spatial susceptibility for recorded hotspot locations",
        },
        "burnable_fuel_codes": [1, 2, 3, 4],
        "burnable_cells": n,
        "fuel_counts": {int(code): int(count) for code, count in zip(*np.unique(fuel, return_counts=True))},
        "method": {
            "terrain": "ridge-penalized conditional spatial likelihood over all burnable cells",
            "terrain_features": ["fuel_1", "fuel_2", "fuel_3", "fuel_4", "elevation_z", "grade_z",
                                 "elevation_z_squared", "grade_z_squared"],
            "terrain_coefficients": terrain_coefficients.tolist(),
            "fuel_only_coefficients": fuel_coefficients.tolist(),
            "ridge": RIDGE,
            "training_backend": {
                "gaussian_smoothing": args.backend,
                "terrain_optimization": "cpu",
            },
            "density": "Gaussian smoothing of equal-weight fit-year hotspot distributions; 5% uniform mass",
            "density_bandwidth_candidates_m": list(BANDWIDTH_M),
            "density_weight_candidates": list(DENSITY_WEIGHT),
            "selection_metric": "validation macro_mean_log_lift",
            "selected_density_weight": weight,
            "selected_density_bandwidth_m": meters,
            "served_fit_years": [PERIODS["fit"][0], PERIODS["validation"][1]],
            "density_only_bandwidth_m": density_candidate[2],
        },
        "samples": {"fit": fit_stats, "validation": val_stats, "test": test_stats},
        "validation_metrics": val_metrics,
        "test_metrics": test_metrics,
        "native_test_evaluation": {
            "backend": "cpu",
            "scorer": "native/score.hpp via native/main.cpp",
            "score_header_sha256": hashlib.sha256((ROOT / "native" / "score.hpp").read_bytes()).hexdigest(),
            "weather": "spatially constant neutral values for all held-out observations",
            "temporal_skill_evaluated": False,
            "limitation": "Hotspot dates are only known to the year, so daily weather effects were not evaluated.",
        },
        "test_unseen_cells": {
            "definition": "held-out cell-years whose cells have no fit or validation hotspot",
            "cell_years": sum(map(len, unseen_test.values())),
            "selected_metrics": evaluate(models["selected"], unseen_test) if unseen_test else None,
        },
        "metric_definitions": {
            "auc": "probability a hotspot cell outranks a uniformly drawn burnable cell; ties count half",
            "top_10_percent_capture": "fraction of cell-years in highest-ranked 10% of burnable area, with fractional credit at cutoff ties",
            "mean_log_lift": "mean log of hotspot spatial density divided by uniform burnable spatial density",
            "macro": "equal weight per year",
            "pooled": "equal weight per observed cell-year",
        },
        "provenance": {
            "source_sha256": {file: hashlib.sha256((SOURCE / file).read_bytes()).hexdigest() for file in sources},
            "baseline_sha256": hashlib.sha256(scores.tobytes()).hexdigest(),
            "numpy": np.__version__,
            "scipy": scipy_version,
            "land_cover": "ESA WorldCover 2021 v200",
            "elevation": "Copernicus DEM GLO-30",
            "hotspot_resolution": "year only; sensor, temporal coverage within years and observation effort unspecified",
            "notes": [
                "Fuel and elevation align directly to zero-based CSV row and column indices.",
                "Fuel code 0 is treated as nonburnable; supplied files lack a definitive fuel legend or affine transform.",
                "2021 land cover is reused for all years and may differ from land cover during earlier events.",
                "Uniform background is burnable area, not confirmed absence; detection effort and repeated areas can affect metrics.",
                "This retrospective ranking evaluates reported hotspot locations, with no absolute probability or daily timing.",
            ],
        },
    }
    OUTPUT.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=OUTPUT) as directory:
        stage = Path(directory)
        scores.tofile(stage / "baseline.f32")
        (stage / "model.json").write_text(json.dumps(metadata, indent=2) + "\n")
        (stage / "baseline.f32").replace(OUTPUT / "baseline.f32")
        (stage / "model.json").replace(OUTPUT / "model.json")


if __name__ == "__main__":
    parser, args = parse_args()
    try:
        train(args)
    except (OSError, RuntimeError, ValueError) as error:
        parser.exit(1, f"{error}\n")
