"""Adapt the Python solver's wavefields for transfer to the browser."""

import json

import numpy as np

from gpr_fdtd import Grid, PointSource, wavefields
from gpr_fdtd.survey import zero_offset_radargram


def simulate(model_json: str):
    model = json.loads(model_json)
    grid = Grid(361, 241, 0.02, 0.02)
    x = np.arange(grid.nx) * grid.dx
    z = np.arange(grid.nz) * grid.dz
    eps = np.empty((grid.nz, grid.nx))
    sigma = np.empty_like(eps)
    for depth, permittivity, conductivity in model["layers"]:
        eps[z >= depth] = permittivity
        sigma[z >= depth] = conductivity

    background_eps, background_sigma = eps.copy(), sigma.copy()
    tx, tz, radius, target_eps, target_sigma = model["target"]
    target = (x[None, :] - tx)**2 + (z[:, None] - tz)**2 <= radius**2
    eps[target] = target_eps
    sigma[target] = target_sigma
    if model.get("mode") == "radargram":
        return radargram(grid, eps, sigma, background_eps, background_sigma, model)

    source = PointSource(round(tx / grid.dx), 20, model["frequency"] * 1e6)
    snapshots = list(wavefields(grid, eps, sigma, source, 34e-9, sample_every=9))
    times = [time * 1e9 for time, _ in snapshots]
    limit = max(float(np.quantile(np.abs(field), 0.995)) for _, field in snapshots) or 1
    # Keep float64 during propagation; reduce transfer size only after solving.
    frames = np.stack([field for _, field in snapshots]).astype("<f4")
    metadata = {
        "times": times, "nx": grid.nx, "nz": grid.nz, "limit": limit,
        "dx": grid.dx, "dz": grid.dz, "sourceX": source.ix * grid.dx,
        "sourceZ": source.iz * grid.dz,
    }
    return json.dumps(metadata), frames.tobytes()


def radargram(grid, eps, sigma, background_eps, background_sigma, model):
    """Simulate matched surveys and package fields in [view, time, station] order."""
    stations = np.arange(95, 266, 5)
    frequency = model["frequency"] * 1e6
    # Preserve the notebook's 55 ns window at 250 MHz. Extend it for lower
    # frequencies so their delayed Ricker pulse has time to reach the target.
    duration = max(55e-9, 49e-9 + 1.5 / frequency)
    common_eps = min(eps.min(), background_eps.min())
    x, times, raw = zero_offset_radargram(
        grid, eps, sigma, stations, 20, frequency, duration,
        courant=0.9 * np.sqrt(common_eps / eps.min()),
    )
    _, reference_times, background = zero_offset_radargram(
        grid, background_eps, background_sigma, stations, 20, frequency, duration,
        courant=0.9 * np.sqrt(common_eps / background_eps.min()),
    )
    if not np.array_equal(times, reference_times):
        raise ValueError("The with-target and background receiver times did not match.")
    scattered = raw - background
    noise_rms = model["noise"] / 100 * np.abs(scattered).max()
    noisy = scattered + np.random.default_rng(436).normal(0, noise_rms, scattered.shape)
    scatter_limit = float(np.quantile(np.abs(scattered), 0.995)) or 1
    metadata = {
        "times": (times * 1e9).tolist(), "positions": x.tolist(),
        "limits": [float(np.quantile(np.abs(raw), 0.965)) or 1, scatter_limit, scatter_limit],
    }
    return json.dumps(metadata), np.stack([raw, scattered, noisy]).astype("<f4").tobytes()
