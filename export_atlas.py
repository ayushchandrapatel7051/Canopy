"""Build a self-contained archive and scenario map from the native model."""
import argparse
import base64
import gzip
import json
import tempfile
from pathlib import Path
import numpy as np

from server import Atlas, DEFAULT_DATE, ROOT, WEB


def base64_bytes(data):
    return base64.b64encode(data).decode("ascii")


def build(output, backend):
    atlas = Atlas(backend)
    # Daily weather is spatially uniform, so sorting once makes rounded scores
    # inexpensive to store. Run encoding stays exact even for out-of-order ties.
    reference, _ = atlas.scores(DEFAULT_DATE, backend)
    active = np.flatnonzero(atlas.fuel.ravel())
    order = active[np.argsort(reference.ravel()[active], kind="stable")].astype("<u4")
    data = dict(catalog=atlas.catalog(), elevation=base64_bytes(atlas.elevation.tobytes()),
                fuel=base64_bytes(atlas.fuel.tobytes()), order=base64_bytes(order.tobytes()),
                baseline=base64_bytes(atlas.baseline.tobytes()), slope=base64_bytes(atlas.slope.tobytes()),
                observations={}, days={})
    for date in atlas.dates:
        frame, raw = atlas.frame(date)
        frame = frame.copy()
        data["observations"][date[:4]] = frame.pop("hotspots")
        cells = np.frombuffer(raw, "u1")[order]
        starts = np.r_[0, np.flatnonzero(cells[1:] != cells[:-1]) + 1]
        lengths = np.diff(np.r_[starts, len(cells)])
        values = cells[starts]
        if not np.array_equal(np.repeat(values, lengths), cells):
            raise ValueError(f"Score encoding failed on {date}")
        data["days"][date] = {"frame": frame, "runs": np.column_stack((lengths, values)).tolist()}
    compressed = gzip.compress(json.dumps(data, separators=(",", ":"), allow_nan=False).encode(), mtime=0)
    bundle = '<script id="canopy-data" type="application/octet-stream">' + base64_bytes(compressed) + '</script>'
    scripts = "\n".join(path.read_text() for path in (ROOT / "offline/reader.js", WEB / "prediction.js", WEB / "app.js"))
    page = (WEB / "index.html").read_text().replace(
        '<link rel="stylesheet" href="/styles.css">', '<style>' + (WEB / "styles.css").read_text() + '</style>'
    ).replace('<script src="/prediction.js" defer></script>', '').replace('<script src="/app.js" defer></script>', '').replace(
        '</body>', bundle + '\n<script>\n' + scripts + '\n</script>\n</body>')
    with tempfile.NamedTemporaryFile(mode="w", dir=output.parent, encoding="utf-8", delete=False) as f:
        f.write(page)
    Path(f.name).replace(output)
    output.chmod(0o644)
    print(f"{output.name} · {len(atlas.dates)} full-resolution dates · {output.stat().st_size / 1e6:.2f} MB")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "Canopy.html")
    parser.add_argument("--backend", choices=["cpu", "cuda", "auto"], default="cpu")
    args = parser.parse_args()
    build(args.output, args.backend)
