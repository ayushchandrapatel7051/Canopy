# How Canopy works

[Run Canopy](../README.md) · [Local API and binary formats](api.md)

Canopy maps **relative wildfire susceptibility** across the Bandipur–Mudumalai landscape. Two fitted components supply a spatial baseline learned from historical hotspot locations and an estimate of fuel moisture from weather. A C++ scorer applies fixed weather and slope adjustments to the baseline for each 100 m cell. The browser displays the resulting 0–100 index as a map, with a landscape mean and the share of scored area at or above 70.

[Dataset](#grid-and-source-data) · [Model training](#training) · [Per-cell scoring](#per-cell-scoring) · [Parallel processing](#parallel-processing) · [Request flows](#request-flows) · [Offline export](#offline-export) · [Evaluation](#evaluation)

## Data flow

```mermaid
flowchart LR
    Terrain["Grid, elevation and fuel mask"]
    Hotspots["Historical hotspot cells by year"]
    Archive["Daily archive weather and moisture proxy"]
    Spatial["Spatial baseline trainer"]
    Moisture["Fuel-moisture trainer"]
    Baseline["Baseline raster and metrics"]
    Coefficients["Moisture coefficients and metrics"]
    Live["Open-Meteo hourly weather"]
    Atlas["Python Atlas data loading and scoring"]
    Server["Python HTTP server"]
    Scorer["Native CPU or CUDA scorer"]
    Web["Canvas map and timeline"]
    Export["Offline exporter"]
    HTML["Canopy.html"]

    Terrain --> Spatial
    Hotspots --> Spatial --> Baseline
    Archive --> Moisture --> Coefficients
    Terrain --> Atlas
    Hotspots --> Atlas
    Archive --> Atlas
    Baseline --> Atlas
    Coefficients --> Atlas
    Live --> Server
    Web <-->|"HTTP requests and rasters"| Server
    Server <-->|"Weather inputs and scored frames"| Atlas
    Atlas <-->|"One weather frame per invocation"| Scorer
    Atlas -->|"Direct calls in the exporter"| Export --> HTML
```

The normal server loads the fitted files from `data/derived/` at startup. Archive dates, live forecasts and custom scenarios all use the same baseline and slope. An archive date supplies its own recorded weather and bundled moisture proxy. A live or custom scenario uses the moisture estimator when its inputs omit moisture. The exporter uses the same Python scoring path to prepare archive maps for the standalone page.

## Grid and source data

### How to locate a cell

| Property | Bundled value |
| --- | --- |
| Coordinate system | WGS 84 / UTM zone 43N (EPSG:32643) |
| Grid dimensions | 224 rows × 330 columns |
| Cell size | 100 m × 100 m |
| Grid extent | 22.4 km north–south × 33 km east–west |
| North-west grid edge | 657,900 m easting and 1,305,100 m northing |
| Cell counts | 73,920 total, 73,488 scored, 432 masked |

Rows increase southward and columns increase eastward. Given zero-based `row` and `col`, the flat offset is `row × 330 + col`. The center of the cell is `x0 + (col + 0.5) × 100` east and `y0 − (row + 0.5) × 100` north. Elevation, fuel, slope, baseline and scores share this row-major order. Hotspot coordinates index directly into the same arrays. [Grid definition](../data/model/grid.json) · [Raster formats](api.md#raster-formats)

### Terrain, fuel and observations

| Input | Encoding and how Canopy uses it |
| --- | --- |
| [Elevation](../data/model/elev.f32) | Little-endian float32 metres, resampled from the supplied Copernicus DEM GLO-30. NumPy calculates the elevation gradient along both axes using 100 m spacing. Grade is the magnitude of that gradient. The server converts grade to slope in degrees with `degrees(arctan(grade))`. |
| [Fuel](../data/model/fuel.u8) | One unsigned byte per cell, derived from the supplied ESA WorldCover 2021 v200 data. Code 0 masks the cell. Active codes 1, 2, 3 and 4 contain 18,984, 184, 37,169 and 17,151 cells respectively. The bundle preserves the numeric codes and omits the recoding legend. The same 2021 land cover is used across the archive. |
| Hotspots ([fit](../data/model/hotspots_fit.csv), [validation](../data/model/hotspots_val.csv), [test](../data/model/hotspots_test.csv)) | Each CSV row is `row,col,year`. A cell-year is one detected cell in one calendar year. The trainer deduplicates exact cell-year repeats and excludes masked cells. Exact event dates, sensor identity and observation effort are unspecified. The archive overlay draws unique positions for the selected year. |
| [Contextual places](../data/context/places.csv) | Five settlements and landmarks. The server converts their supplied projected coordinates to fractional grid positions for map labels. The Gopalaswamy Betta reference point aligns with the DEM summit under the bundled north-west origin. |

The trainer reads the three hotspot split files directly. The runtime reads these same files for the overlay. The bundle's original ignition-density rasters, calibration logs, spread settings and `*_train.csv` files belong to an earlier pipeline. [Bundle provenance](../data/model/provenance.txt) · [ESA WorldCover v200](https://doi.org/10.5281/zenodo.7254221) · [© OpenStreetMap contributors, ODbL](https://www.openstreetmap.org/copyright)

### Daily weather and moisture

The archive contains **2,118 unique dates** from January through May in 2012–2025, including leap days. The supplied weather is Open-Meteo ERA5 reanalysis at **11.700° N, 76.600° E**, sampled at **14:00 IST**. Each row describes one point for the whole landscape. The moisture proxy and rolling rainfall totals are already present in the CSV. [Archive CSV](../data/model/scenarios_all.csv) · [Bundle provenance](../data/model/provenance.txt) · [Open-Meteo historical weather](https://open-meteo.com/en/docs/historical-weather-api)

| CSV field | Units | Observed range | Role |
| --- | --- | --- | --- |
| `date` | `YYYY-MM-DD` | 2012-01-01 to 2025-05-31, January–May only | Archive lookup and moisture training split |
| `temp_c` | °C | 19.2–35.5 | Moisture estimator and direct score term |
| `rh_pct` | Relative humidity percent | 7–97 | Moisture estimator and direct score term |
| `wind_ms` | m/s | 0.10–6.67 | Direct score term |
| `wind_dir_deg` | Degrees | 2–360 | Display context |
| `rain_24h_mm` | mm | 0–77.6 | Moisture estimator and direct score term |
| `rain_7d_mm` | mm | 0–189.5 | Moisture estimator when a scenario omits moisture |
| `fuel_moisture` | Fraction | 0.02–0.40 | Archive scoring input and the moisture estimator's training target |

The spatial trainer works with terrain, fuel and annual hotspot locations. The hotspot year is the finest timestamp available for those observations. The moisture trainer uses the daily weather and proxy from the same archive row.

## Training

| Years | Hotspot CSV rows | Usable hotspot cell-years | Spatial model role | Archive days | Moisture estimator role |
| --- | ---: | ---: | --- | ---: | --- |
| 2012–2018 | 339 | 338 | Fit candidate models | 1,059 | Fit |
| 2019–2021 | 277 | 274 | Select the model, then include these years in the final refit | 454 | Archive coverage and observed input ranges |
| 2022–2025 | 104 | 104 | Held-out evaluation | 605 | Held-out evaluation |

One duplicate row was removed from fit and three from validation. All distinct cell-years in the supplied splits fall on scored cells. [Spatial model metadata](../data/derived/model.json) · [Moisture model metadata](../data/derived/moisture.json)

### Spatial baseline

The trainer estimates a distribution over the 73,488 burnable cells. A cell's learned mass represents its share of the model's spatial distribution of recorded hotspots. The reference distribution gives every burnable cell a mass of `1 / N`, where `N` is the number of burnable cells. A single hotspot year receives the same total weight as any other year. For example, all 181 usable records from 2012 together carry as much fit weight as the one record from 2013.

1. **Build the training inputs.** Validate raster dimensions, fuel codes, elevation values, hotspot bounds and split years. Deduplicate cell-years and group the remaining observations by year. Give each burnable cell four one-hot fuel indicators, standardized elevation and grade, and squared versions of those two terrain features.
2. **Fit the terrain candidates.** A linear combination of the features produces one raw score per cell. Softmax normalizes those scores into a distribution over all burnable cells. SciPy's L-BFGS-B optimizer minimizes the negative conditional spatial log likelihood with an L2 penalty of strength 0.01. The target feature averages give each year equal weight. A second fit uses only the four fuel indicators and serves as an evaluation comparison.
3. **Fit the density candidates.** Place each year's observations on the grid and divide that year's share evenly among its detected cells. Smooth the resulting grid with Gaussian bandwidths of 300, 700, 1,500 and 3,000 m, equivalent to standard deviations of 3, 7, 15 and 30 cells. After smoothing, keep the values on burnable cells, normalize them to total mass 1, then mix 95% of that density with 5% uniform mass. The uniform contribution keeps every burnable cell's mass positive.
4. **Select the configuration on 2019–2021.** Evaluate the terrain-only configuration and blend each bandwidth with the terrain distribution at density weights 0.25, 0.50, 0.75 and 1.00, for 17 candidates in total. Score each candidate by averaging `ln(N × p_cell)` at observed cells within each validation year, then averaging those yearly values. Here `p_cell` is the candidate mass at the observed cell. The bundled winner is the 3,000 m density with blend weight 1.00. The 5% uniform contribution is already part of that density. Its validation mean log lift is about 0.211.
5. **Refit and save.** Keep the winning configuration fixed and refit on 2012–2021. Open the held-out records after selection and refit. Save `ln(N × p_cell)` for each burnable cell as little-endian float32 in [baseline.f32](../data/derived/baseline.f32), with NaN for masked cells. A baseline of 0 means the estimated density equals uniform background at that cell. A value of `ln(2)` means twice the uniform density. [model.json](../data/derived/model.json) records the selected configuration, metrics, source hashes and baseline hash.

The served spatial baseline comes from smoothed hotspot density. Fuel controls which cells carry mass or receive a score. The serving formula adds slope separately, using a fixed coefficient. The held-out evaluation compares both the baseline alone and the served score with slope. [Spatial training code](../training/train_susceptibility.py)

### Fuel-moisture estimator

The second fitted component predicts the supplied fuel-moisture proxy as a fraction. It uses daily afternoon temperature, relative humidity and two rainfall windows. SciPy's bounded least-squares fit minimizes squared errors on the 1,059 fit days. The estimate increases with humidity and rainfall and decreases with temperature at the bundled parameter values. The exponential rain terms saturate as their rainfall totals grow.

```text
raw_moisture = intercept + humidity × RH / 100 + temperature × (T − 25) / 10
             + rain_7d_gain  × (1 − exp(−rain_7d_mm  / rain_7d_scale_mm))
             + rain_24h_gain × (1 − exp(−rain_24h_mm / rain_24h_scale_mm))

fuel_moisture = clamp(raw_moisture, 0.02, 0.40)
```

The bundled fit uses an intercept of 0.01329, a humidity coefficient of 0.15448 and a temperature coefficient of −0.00690. The 7-day rain term has a gain of 0.25040 and a scale of 48.87 mm. The 24-hour term has a gain of 0.05435 and a scale of 59.03 mm. The exact parameters are stored in [moisture.json](../data/derived/moisture.json) alongside the holdout metrics and observed ranges.

Archive scoring uses that day's bundled moisture proxy directly. The server estimates missing moisture for live and custom scenarios. A supplied scenario value takes precedence and can span 0–1. The 0.02–0.40 clamp applies to estimates. The form accepts a percentage and converts it to a fraction before posting it. [Moisture training code](../training/train_moisture.py) · [Scenario validation and inference](../forecast.py)

## Per-cell scoring

When `Atlas` starts, it loads the elevation, fuel, baseline and model metadata. It checks the baseline hash against `model.json` and checks that finite baseline cells match the fuel mask. It calculates slope once. A frame sends seven float32 planes to the native program in a [WFS1 packet](api.md#native-scorer-file-interface). The baseline and slope already vary by cell. The server fills the other five planes with the same weather values at every cell. The scorer reads cell `i` in plane `k` at offset `k × N + i` in the payload, where `N` here counts all grid cells, including masked cells.

The CPU and CUDA paths share this formula for valid inputs.

```text
weather_offset = 4.000 × (0.15 − fuel_moisture_fraction)
               + 0.030 × (temperature_c − 25)
               + 0.012 × (50 − relative_humidity_percent)
               + 0.080 × (min(wind_m_s, 25) − 2)
               − 0.025 × min(rain_24h_mm, 80)

logit = baseline + weather_offset + 0.015 × (min(slope_degrees, 45) − 10)
native_score = 1 / (1 + exp(−clamp(logit, −40, 40)))
```

The constants in the score formula are heuristics. Wind direction is display context. Seven-day rain enters the score through the moisture estimator when Canopy estimates moisture. In exact arithmetic, the uniform weather offset and monotonic sigmoid preserve the relative ordering of cells while changing how many cross a score threshold. Floating-point precision and rounding can affect very close scores. Each cell is scored independently of neighboring cells and earlier forecast days. [Shared cell formula](../native/score.hpp)

The native executable writes one float32 value per cell, with NaN where the baseline is masked. The server rounds valid values times 100 to the nearest integer with `np.rint` and uses byte 255 for masked cells. The mean uses the native float scores before pixel rounding. High-score area is the percentage of valid cells whose rounded score is at least 70. [Raster conversion and summaries](../server.py)

### Worked example from the archive

On the default date, **2025-03-15**, the archive row supplies 32.7 °C, 17% relative humidity, 3.65 m/s wind, zero 24-hour rain and moisture of 0.0481, or 4.81%. These values give a weather offset of about **1.1666**. At zero-based cell `(100, 100)`, the baseline is **0.5844** and slope is **2.0658°**. The slope term is about **−0.1190**, putting the logit near **1.6320**. The sigmoid yields **83.64** on the 0–100 scale, stored as map byte **84**. That cell contributes to the high-score area. Across the full frame, the CPU scorer returns a mean of **65.98** and a high-score area of **52.91%**.

## Parallel processing

| Stage | Unit of work | Scheduling in this project |
| --- | --- | --- |
| HTTP serving | One browser request | `ThreadingHTTPServer` can handle requests concurrently. A shared semaphore permits two native scoring operations at a time. |
| Prediction batch | One weather frame | The server validates all inputs, then scores one to seven frames sequentially in input order. A five-day forecast is one batch of five independent scores. |
| Native CPU scoring | One grid cell | One C++ loop per frame. Two separate server requests can each use a scorer process. |
| Native CUDA scoring | One grid cell | A CUDA kernel divides the cells of one frame across threads. |
| CUDA training smoother | One output cell per pass | Threads calculate outputs in parallel within a pass. The horizontal pass depends on the completed vertical pass. |
| Standalone export and browser inference | One date or scenario | The exporter walks dates sequentially and can use CUDA within a frame. Offline inference loops over the active cells in JavaScript. |

### Request concurrency and caches

The two-slot semaphore wraps input packet creation, the scorer subprocess and output loading. Each invocation uses a separate temporary directory. A request that reaches scoring while both slots are occupied waits for one to become available. The subprocess timeout is 30 seconds per invocation and starts after the request acquires a slot and writes the packet. The server acquires a slot once per frame, so frames from different requests can interleave.

The archive metadata and raster endpoints share a 32-entry, in-process least-recently-used cache keyed by date. The normal browser flow requests metadata first, then reuses the cached frame when it asks for the score bytes. Simultaneous misses on the same date can compute the frame more than once before the cache is filled. A separate lock serializes forecast weather cache access. The server reuses validated hourly weather for up to 10 minutes and fetches fresh weather on the first request of each IST date. Each request updates the hour offsets and past flags. [Server concurrency and archive cache](../server.py) · [Forecast weather cache](../forecast.py)

### CUDA frame scoring

A cell depends on its own baseline, slope and weather values, so threads can write distinct output positions without exchanging results. The CPU calls `score_cell` in index order. On GPU, the same function is compiled for the device and called by a one-dimensional grid-stride kernel. Adjacent threads start on adjacent cell indices, so they read adjacent values within each input plane. [CPU loop](../native/main.cpp) · [CUDA kernel](../native/cuda_backend.cu)

```text
threads_per_block = 256
blocks = min(ceil(total_cells / threads_per_block), 65,535)

first_cell = block_index × threads_per_block + thread_index
stride = blocks × threads_per_block

for cell = first_cell; cell < total_cells; cell += stride
    scores[cell] = score_cell(planes, total_cells, cell)
```

For 73,920 cells, the launch has 289 blocks and 73,984 thread slots. The first 192 threads in the last block score the remaining cells. For a larger grid that reaches the block cap, each thread can advance by the stride to score more cells. The kernel writes a single output raster. Summary aggregation runs afterward in Python.

Each invocation reads about 2.07 MB of float32 input planes, allocates GPU buffers, copies those planes to the device, launches the kernel and copies back a 295,680-byte score raster. The device-to-host copy completes before the process writes its output file. The buffers are released at the end of each call. End-to-end latency includes process startup, temporary file I/O, transfers, computation and Python postprocessing. [CUDA scorer](../native/cuda_backend.cu) · [Buffer lifetime](../native/device_buffer.cuh)

`make` chooses a CUDA build when it finds `nvcc`. In a CUDA-enabled build, `--backend auto` tries the GPU per invocation and uses CPU if the CUDA call fails. `--backend cpu` uses the CPU loop directly. `--backend cuda` requires successful device execution. The server scores its default archive frame before listening, so strict CUDA startup surfaces device errors before opening the port. [Build targets](../Makefile) · [CUDA verification commands](../README.md#use-cuda-explicitly)

### CUDA Gaussian smoothing during training

The spatial trainer smooths a float64 grid of weighted hotspot counts. On CPU it calls SciPy's `gaussian_filter` with constant-zero padding. On CUDA the trainer computes the normalized one-dimensional Gaussian weights in Python, then invokes `build/libwildfire_smoothing.so` through `ctypes`. The radius is `int(4 × sigma + 0.5)` in cells. At the bundled bandwidth, `sigma` is 30 cells and the radius is 120, giving 241 weights.

1. Copy the count grid and weights to GPU memory.
2. Launch a vertical pass. Each thread sums weighted values in the same column and writes its output cell to an intermediate grid. Contributions beyond the grid edge are zero.
3. Launch a horizontal pass in the same CUDA stream. Each thread reads along a row of the intermediate grid and writes its result to the original device grid buffer.
4. Copy the smoothed grid back to the host. Python applies the burnable mask, normalizes the density and adds the uniform contribution.

The two passes implement a separable 2D Gaussian. Within a pass, threads share read-only input and write separate output cells. Together the passes perform up to `2 × (2 × radius + 1)` multiply-and-add operations per grid position, with fewer taps at the grid edges. The bandwidths run in sequence. Terrain optimization, validation, the holdout slope-scoring comparison and fuel-moisture fitting run on CPU. CUDA smoothing errors propagate to the trainer. [Python smoothing wrapper](../training/train_susceptibility.py) · [CUDA smoothing passes](../native/gaussian_filter.cu) · [Edge handling](../native/gaussian_filter.hpp)

## Request flows

### Archive

1. The browser loads the catalog, elevation raster and fuel raster concurrently. It checks that the arrays match the grid and builds the terrain shading.
2. Selecting a date requests `GET /api/frame?date=YYYY-MM-DD`. On a cache miss, the server looks up the weather row and scores the full grid. The JSON metadata includes the weather, statistics, hotspot coordinates for the whole year and a score URL.
3. The browser fetches the binary raster at that URL, checks its length and builds the score overlay. Cell inspection uses the row-major index to read the score, fuel code and elevation. Changing the selected date aborts the browser's previous archive fetch. A scorer process already started on the server can finish independently.

The same final baseline is used for every date, including dates from the fitting period. The annual detections provide context for the selected year. The fuel-moisture chart displays the bundled archive values and lets the reader select a date. [Archive and map code](../web/app.js) · [Archive API](api.md#endpoints)

### Live forecast

1. The browser requests `GET /api/forecast-weather`. The server asks Open-Meteo for eight past days and five forecast days of hourly temperature, relative humidity, 10 m wind speed and direction, rain and showers at the archive point.
2. The server selects **14:00 IST** today and on the next four days to match the archive and moisture training hour. For each snapshot it adds rain and showers hour by hour, then totals the 24- and 168-hour windows ending at the snapshot, including that hour. The metadata carries the local timestamp, a day offset, the number of hours from the current hour and a `past` flag. Today’s frame stays in the batch after 14:00. Its `past` flag changes as soon as the snapshot time passes, and its whole-hour offset becomes negative at 15:00.
3. The browser sends the five weather objects to `POST /api/predict`. The server resolves moisture, scores the frames in sequence and returns a base64 raster and statistics per frame. The browser keeps the rasters in memory for timeline playback and crossfades between frames.

A failed refresh keeps the last successful live outlook in the browser. A failed initial load tries the labelled example outlook. The browser gives priority to a seasonal notice for dates outside January–May. It otherwise shows an input notice when temperature, humidity or either rainfall total falls outside the archive's observed range. [Weather snapshots and rolling totals](../forecast.py) · [Forecast interface](../web/prediction.js) · [Open-Meteo Forecast API](https://open-meteo.com/en/docs)

### Custom scenario

The form posts one weather object. The server checks types and allowed ranges, and requires 7-day rainfall to be at least the 24-hour total. It estimates moisture when the field is missing or null, then runs the same frame scorer used by live forecast and archive. The response includes the resolved moisture value, whether it was estimated, the raster and statistics. For example, 30 °C, 35% humidity, 3 m/s wind, 1 mm of 24-hour rain and 5 mm of 7-day rain give estimated moisture of about **8.92%** and a CPU mean score of **55.32**. [Request example and field limits](api.md#score-a-custom-scenario)

## Offline export

[`export_atlas.py`](../export_atlas.py) creates [`Canopy.html`](../Canopy.html) with the full archive, shared terrain and fuel arrays, the fitted model and the browser code.

1. Score the default date and put the active cell indices in a shared order by its native scores. The fixed spatial ranking means this order usually groups equal rounded values in other frames.
2. Score the archive sequentially through the same `Atlas` class. For each date, store score bytes in that shared order as pairs of run length and value. The exporter reconstructs the sequence during export and checks it for exact equality. Annual hotspot arrays are stored once per year.
3. Gzip the payload, encode it as base64 and embed it with the scripts and styles. When loaded, the browser decompresses the payload once. To reconstruct an archive raster it fills the grid with byte 255, then writes the decoded run values back to their original cell indices.

The archive preserves the exported mask and displayed score bytes exactly. The offline page implements the relevant archive and prediction routes in JavaScript. For new custom scenarios and the illustrative outlook it uses the bundled coefficients and the same model terms in a browser-side loop. JavaScript uses double-precision arithmetic and its own rounding, so edge cases near score boundaries can differ from native results. Live weather is available through the server. [Offline reader and scorer](../offline/reader.js)

## Evaluation

### Spatial holdout

The test set contains 104 usable hotspot cell-years from 2022–2025. All 104 are outside the observed fit and selection footprint. Spatial AUC measures how often a test hotspot cell ranks above a randomly drawn burnable cell, counting ties as half credit. The top-10% capture metric measures what share of hotspot cell-years fall in the highest-ranked 10% of burnable area, with fractional credit at cutoff ties. The displayed area at or above 70 uses a fixed score threshold and has a different denominator and interpretation.

| Model on the 2022–2025 holdout | Pooled ROC AUC | Pooled top-10% capture | Year-averaged log lift |
| --- | ---: | ---: | ---: |
| Uniform burnable background | 0.500 | 10.0% | 0.000 |
| Selected configuration fitted through 2018 | 0.621 | 17.3% | −0.134 |
| Served baseline refitted through 2021 | 0.638 | 14.4% | −0.038 |
| Served native score with slope and neutral weather | 0.644 | 18.3% | — |

The ranking metrics in the table give each hotspot cell-year equal weight. Log lift gives each year equal weight. AUC increased after refit while top-10% capture for the baseline fell. These are point estimates from a small test set. The native slope comparison sets moisture to 0.15, temperature to 25 °C, humidity to 50%, wind to 2 m/s and 24-hour rain to 0 mm, so all weather terms are zero. [Full metrics and results by year](../data/derived/model.json)

### Moisture holdout

On 605 archive days from 2022–2025, the moisture estimator has **0.40 percentage-point mean absolute error** and **1.73 percentage-point 95th-percentile absolute error** against the bundled proxy. The recorded mean errors for the earlier linear model and for using the fit-period median are 1.48 and 5.04 percentage points, respectively. Field moisture measurements are unavailable in the bundle. [Moisture holdout metadata](../data/derived/moisture.json)

### Interpretation and verification

The score supports relative susceptibility comparisons. Its numeric values are uncalibrated as event probabilities. Annual hotspot labels support location-based ranking. They leave daily and hourly fire-event accuracy unverified. The spatial resolution represents the terrain and baseline grid, while the weather has a single regional value per frame. The uniform background represents available burnable area, and hotspot detection effort may affect the ranking metrics.

The bundled model and archive were generated on CPU. The CUDA kernels compiled with CUDA 13.2 during development. GPU runtime parity remained unverified in that environment because device discovery failed. The verification command compares CPU and CUDA scores on the first, default and last archive dates with absolute and relative tolerances of `1e-6`, including matching NaN positions. The integration tests cover archive reconstruction, the valid-cell mask, scenario input checks, rolling rain windows and moisture proxy error. [Rebuild and verify](../README.md#rebuild-and-verify) · [CUDA verification commands](../README.md#use-cuda-explicitly) · [Integration tests](../tests/test_atlas.py)
