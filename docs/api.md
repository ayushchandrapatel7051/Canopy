# Canopy local HTTP API

[Run Canopy](../README.md) · [How Canopy works](architecture.md)

The server binds to `127.0.0.1:8765` by default and serves the browser app at `/`. The app and API share the same origin. Each prediction uses the server's selected backend and bundled model artifacts.

## Endpoints

| Method and path | Response |
| --- | --- |
| `GET /api/catalog` | JSON with grid geometry, available dates, the default date, the archive moisture series, model metadata, landmarks and sources. The moisture series follows the same order as `dates`. |
| `GET /api/dataset?page=1` | JSON with `page`, `page_size` (100), `total` and `rows`. Each row contains the date and archived weather fields. Rows are ordered by date, oldest first. `page` defaults to 1. |
| `GET /api/frame?date=YYYY-MM-DD` | JSON with date, backend, archived weather, summary statistics, annual hotspot coordinates and a `score_url`. |
| `GET /api/scores?date=YYYY-MM-DD` | Binary archive score raster. |
| `GET /api/terrain/elevation` | Binary elevation raster. |
| `GET /api/terrain/fuel` | Binary fuel code raster. |
| `GET /api/forecast-weather` | JSON with `source`, UTC `fetched_at` and five `frames`, one per day at 14:00 IST. Each frame has `day`, a relative `hours` offset, `past`, an ISO timestamp in IST and a `weather` object. |
| `POST /api/predict` | JSON with a `frames` array in input order. Each frame has `backend`, normalized `weather`, `stats` and base64-encoded `pixels`. |

The frame and scores routes require a date present in the catalog. Hotspots are zero-based `[row, col]` pairs for the selected year. Backend values from the server are `cpu` or `cuda`.

## Score a custom scenario

Send `Content-Type: application/json` with a `weather` array containing one to seven objects. Request bodies can be up to 8,192 bytes. To score the live forecast via the API, take the `weather` object from each forecast frame and submit those objects in order. The prediction response follows that order. Keep timestamps and offsets from the forecast feed for labelling the results.

```bash
curl --fail-with-body http://127.0.0.1:8765/api/predict \
  -H 'Content-Type: application/json' \
  --data '{"weather":[{"temp_c":30,"rh_pct":35,"wind_ms":3,"rain_24h_mm":1,"rain_7d_mm":5}]}'
```

| JSON field | Required | Units and accepted range |
| --- | --- | --- |
| `temp_c` | Yes | Degrees Celsius, −80 to 65 |
| `rh_pct` | Yes | Relative humidity percent, 0 to 100 |
| `wind_ms` | Yes | Metres per second, 0 to 120 |
| `rain_24h_mm` | Yes | Millimetres, 0 to 2,000 |
| `rain_7d_mm` | Yes | Millimetres, 0 to 14,000. Must be at least `rain_24h_mm`. |
| `wind_dir_deg` | Optional | Degrees, 0 to 360 |
| `fuel_moisture` | Optional | Fraction, 0 to 1. The browser form displays percent, so 12% is sent as 0.12. A missing or null value invokes the estimator. |

The response returns the resolved fuel moisture and a Boolean `moisture_estimated`. The `outside_archive` array names temperature, humidity or rainfall fields that exceed the bundled archive's observed range. The API accepts inputs within its supported bounds even when they exceed the observed archive range. The `stats` object contains `active_cells`, `mean_score` on the 0–100 scale and `high_percent` for valid cells whose displayed score is at least 70.

| Error status | Meaning |
| --- | --- |
| `400` | Missing or unavailable archive date, or invalid prediction request. |
| `404` | Unknown route or unavailable asset. |
| `502` | Upstream forecast weather could not be fetched or parsed. |
| `503` | Native scorer or local scoring service unavailable. |

API error bodies contain an `error` string.

## Raster formats

All grid arrays use row-major order, starting at the north-west cell. Use the catalog's `rows` and `cols` to reshape them.

| Raster | Encoding | Size for the bundled grid |
| --- | --- | ---: |
| Elevation | Little-endian float32 in metres | 295,680 bytes |
| Fuel | One unsigned byte per cell. Zero marks a masked cell. | 73,920 bytes |
| Scores | One unsigned byte per cell, 0–100 for scores and 255 for the mask. Base64-decode the `pixels` field for prediction responses. | 73,920 bytes |

### Native scorer file interface

The Python server and trainer call `build/susceptibility --backend auto|cpu|cuda --input FILE --output FILE`. Pick one backend value when calling the executable.

The input file starts with a 12-byte header containing ASCII `WFS1`, little-endian uint32 width and little-endian uint32 height. It contains seven consecutive little-endian float32 planes in this order.

1. Spatial baseline log density ratio
2. Fuel moisture fraction
3. Temperature in degrees Celsius
4. Relative humidity percent
5. Wind speed in metres per second
6. Slope in degrees
7. 24-hour rainfall in millimetres

The output is a headerless little-endian float32 score raster on the 0–1 scale, with NaN for masked cells. On success, the executable also writes a JSON line with `backend` and `cells` to standard output. [Native reader and writer](../native/main.cpp)
