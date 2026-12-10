# Canopy wildfire landscape monitor

Canopy is an interactive wildfire susceptibility atlas for the Bandipur–Mudumalai landscape in the Western Ghats. Explore **2,118 historical weather scenarios** from January through May, 2012–2025, score a five-day outlook with live weather, or enter your own conditions. Every view uses the same **100 m grid** with 73,488 scored cells.

- [How Canopy works](docs/architecture.md) walks through the dataset, model training, per-cell scoring, parallel processing and offline export.
- [Local API reference](docs/api.md) covers endpoints, weather fields and raster formats.

## Run Canopy

### Open the offline map

Download the standalone HTML file and open it in a modern browser with the Compression Streams API. It includes the complete archive, a five-day example outlook and the custom scenario form. [Canopy.html](Canopy.html)

### Start the local server

Use Python 3.10 or newer, Make and a C++17 compiler. From the directory containing `server.py`, create a virtual environment, install the Python dependencies and build the CPU scorer.

```bash
python3 -m venv .venv
. .venv/bin/activate
python3 -m pip install -r requirements.txt
make cpu
python3 server.py --backend cpu
```

Keep the terminal running and open the local address printed by the server. Live forecast weather requires internet access from the server. The archive and custom scenarios use the model files bundled with the project. [Open Canopy locally](http://127.0.0.1:8765)

### Use the map

| View | What it shows | How to use it |
| --- | --- | --- |
| **Archive** | Daily susceptibility under archived weather, with detected hotspot cells for the selected year | Pick a date or scrub the fuel-moisture chart. Toggle terrain, susceptibility and detections. |
| **Dataset** | Daily archive weather and fuel moisture in date order | Use **Previous** and **Next** to browse 100 records at a time. The `#dataset` URL fragment opens this view directly. |
| **Forecast → Weather forecast** | Today and the next four days, each scored at 14:00 IST to match the archive and moisture training hour | Select a day or press **Play**. The `#forecast` URL fragment opens this view directly. When the first live fetch fails, Canopy loads a labelled example outlook. |
| **Forecast → Custom scenario** | A newly scored map for your temperature, humidity, wind and rainfall | Enter weather and select **Run scenario**. Leave fuel moisture blank to estimate it. **Use archive weather** copies the selected archive day's conditions. |

Select any map cell to inspect its elevation, fuel code and score. When the map has keyboard focus, use the arrow keys to pan, **+** and **−** to zoom, and **Enter** to inspect the center.

## How the model works

The dataset combines Copernicus elevation, ESA WorldCover fuel codes, annual hotspot locations and ERA5 weather from Open-Meteo. Historical weather comes from one point at 11.700° N, 76.600° E at 14:00 IST. Elevation, fuel and the trained spatial baseline share a 224 × 330 grid. [Dataset and file formats](docs/architecture.md#grid-and-source-data)

1. **Train the spatial baseline.** The trainer fits candidates using 2012–2018 hotspot locations. It selects a smoothed density model using 2019–2021, refits it using 2012–2021 and evaluates it on the 2022–2025 holdout.
2. **Resolve fuel moisture.** Archive frames use the moisture value stored for the date. For a live or custom scenario with missing moisture, a fitted estimator uses temperature, humidity and recent rainfall.
3. **Score each cell.** The native scorer adds slope and weather adjustments to the baseline. CUDA distributes a frame's cells across GPU threads. The server can run up to two native jobs concurrently across requests and scores frames within a request in order.

The 0–100 index represents **relative wildfire susceptibility**. High-score area is the share of scored cells with a displayed score of at least 70. A single weather point applies to the whole landscape, and the available hotspot labels support evaluation of spatial ranking by year. [Model training](docs/architecture.md#training) · [Parallel processing](docs/architecture.md#parallel-processing) · [Held-out results and limitations](docs/architecture.md#evaluation)

## Use CUDA explicitly

After `nvidia-smi` lists your GPU, build and compare CPU and CUDA scores on three full grids before starting the strict CUDA server.

```bash
make cuda
python3 server.py --verify-cuda && python3 server.py --backend cuda
```

`make` selects the CUDA build when it finds `nvcc`. With `python3 server.py`, the default `auto` backend tries CUDA and falls back to CPU if device execution fails. Use `--backend cuda` to require CUDA or `--backend cpu` to select CPU explicitly.

| Symptom | What to check |
| --- | --- |
| `CUDA device discovery` and the server exits | Strict CUDA startup scores a frame before opening the port. Run `python3 server.py` for automatic CPU fallback. |
| `nvcc` works but `nvidia-smi` fails | Check the running kernel with `uname -r` and the module with `modinfo -n nvidia`. On Ubuntu, install the matching module for your driver branch and running kernel. [Ubuntu NVIDIA driver guide](https://ubuntu.com/server/docs/how-to/graphics/install-nvidia-drivers/#installing-the-pre-compiled-nvidia-modules-for-your-kernel) |
| Port 8765 is in use | Start `python3 server.py --port 8766` and open the URL it prints. |
| Live weather is unavailable | Refresh the forecast once the server has internet access. Archive and Custom scenario work from local data. |

## Rebuild and verify

### Check the bundled build

After building the scorer, run the startup check and integration tests from the project root.

```bash
python3 server.py --backend cpu --check
python3 -m unittest discover -s tests -v
```

The startup check scores the default archive date and exits. The tests cover archive decoding, score masks, scenario validation, forecast rainfall windows and moisture estimation.

### Refit the models and refresh the offline map

Canopy ships with a fitted baseline, moisture model and standalone HTML. Use these commands to regenerate them on CPU after changing the training inputs or model code.

```bash
make cpu
python3 training/train_susceptibility.py --backend cpu --native-score build/susceptibility
python3 training/train_moisture.py
python3 export_atlas.py --backend cpu
```

To use the GPU for Gaussian smoothing and export scoring, build with `make cuda` and run the susceptibility trainer and exporter with `--backend cuda`. The moisture fit uses NumPy and SciPy on CPU. Restart the server after retraining to load the new artifacts. Run the exporter after frontend changes to refresh `Canopy.html`.
