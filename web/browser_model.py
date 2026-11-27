"""Adapt the Python solver's wavefields for transfer to the browser."""

import json

import numpy as np

from gpr_fdtd import Grid, PointSource, wavefields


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

    tx, tz, radius, target_eps, target_sigma = model["target"]
    target = (x[None, :] - tx)**2 + (z[:, None] - tz)**2 <= radius**2
    eps[target] = target_eps
    sigma[target] = target_sigma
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
