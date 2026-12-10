# Canopy wildfire landscape monitor

Canopy maps relative wildfire susceptibility across the Bandipur–Mudumalai landscape in the Western Ghats. **Archive** contains 2,118 daily weather scenarios from January through May, 2012–2025. **Prediction** computes new maps from live forecast weather or conditions you enter. Both use the same 100 m study grid.

- [How Canopy works](docs/architecture.md) walks through the dataset, model training, per-cell scoring, parallel processing and offline export.
- [Local API reference](docs/api.md) covers endpoints, weather fields and raster formats.

## Run Canopy

**Open the offline map.** Open [Canopy.html](Canopy.html) in a modern browser with the Compression Streams API. It includes the complete archive, a playable example outlook and a browser-based custom scenario model.

**Start the local server.** Use Python 3.10 or newer, Make and a C++17 compiler. From the directory containing `server.py`, create an environment and build the scorer.

```bash
python3 -m venv .venv
. .venv/bin/activate
python3 -m pip install -r requirements.txt
make
python3 server.py
```

Keep the terminal running. Open [http://127.0.0.1:8765](http://127.0.0.1:8765) when the server prints the URL. The default backend uses CUDA when the scorer was built with CUDA and a device is available. Otherwise it uses CPU. For a CPU-only build, use `make cpu`. Use `python3 server.py --backend cpu` to select CPU even with a CUDA build.

### Use the map

| View | What it shows | How to use it |
| --- | --- | --- |
| **Archive** | Daily susceptibility under archived weather, with detected hotspot cells for the selected year | Pick a date or scrub the fuel-moisture chart. Toggle terrain, susceptibility and detections. |
| **Forecast → Weather forecast** | Today and the next four days, each scored at 14:00 IST to match the archive and moisture training hour | Select a day or press **Play**. Open `#forecast` to link straight to this view. The server needs internet access to fetch weather. If the first fetch fails, Canopy labels the example outlook. |
| **Forecast → Custom scenario** | A newly scored map for your temperature, humidity, wind and rainfall | Enter weather and select **Run scenario**. Leave fuel moisture blank to estimate it. **Use archive weather** copies the selected archive day's conditions. |

Select any map cell to inspect its elevation, fuel code and score. When the map has keyboard focus, use the arrow keys to pan, **+** and **−** to zoom, and **Enter** to inspect the center.

### What the score means

The 0–100 index estimates **relative wildfire susceptibility**. High-score area is the share of scored cells with a displayed score of at least 70. The model applies one weather point to the entire landscape. The archived fire detections are labelled by year, so hourly and daily fire-event accuracy remain unverified. See the [held-out results and limitations](docs/architecture.md#evaluation).

## Use CUDA explicitly

After `nvidia-smi` lists your GPU, build and compare CPU and CUDA scores on three full grids before starting the strict CUDA server.

```bash
make cuda
python3 server.py --verify-cuda && python3 server.py --backend cuda
```

| Symptom | What to check |
| --- | --- |
| `CUDA device discovery` and the server exits | Strict CUDA startup scores a frame before opening the port. Run `python3 server.py` for automatic CPU fallback. |
| `nvcc` works but `nvidia-smi` fails | Check the running kernel with `uname -r` and the module with `modinfo -n nvidia`. On Ubuntu, install the matching module for your driver branch and running kernel. [Ubuntu NVIDIA driver guide](https://ubuntu.com/server/docs/how-to/graphics/install-nvidia-drivers/#installing-the-pre-compiled-nvidia-modules-for-your-kernel) |
| Port 8765 is in use | Start `python3 server.py --port 8766` and open the URL it prints. |
| Live weather is unavailable | Refresh the forecast once the server has internet access. Archive and Custom scenario work from local data. |

## Rebuild and verify

The fitted baseline, moisture model and standalone HTML ship with the project. Training is optional for normal use. To refit both models and refresh the export on CPU, run

```bash
make cpu
python3 training/train_susceptibility.py --backend cpu --native-score build/susceptibility
python3 training/train_moisture.py
python3 export_atlas.py --backend cpu
python3 server.py --check
python3 -m unittest discover -s tests -v
```

To use the GPU for Gaussian smoothing and export scoring, build with `make cuda` and run the susceptibility trainer and exporter with `--backend cuda`. The moisture fit uses NumPy on CPU. Restart a running server after retraining to load the new artifacts. Re-run the exporter after frontend changes to refresh `Canopy.html`.

`server.py --check` scores the default archive date and exits. The integration tests cover archive decoding, score masks, input validation and forecast rainfall windows.
