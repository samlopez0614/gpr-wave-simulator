"""Adapt the Python solver's wavefields for transfer to the browser."""

import json

import numpy as np

from gpr_fdtd import Grid, PointSource, wavefields
from gpr_fdtd.survey import zero_offset_radargram


LIGHT_SPEED = 299_792_458


def target_times_ns(layers, target_depth, radius, frequency):
    """Estimate vertical travel to the top of the target through the host layers."""
    target_top = target_depth - radius
    optical_distance = 0.0
    for i, (top, permittivity, _) in enumerate(layers):
        if top >= target_top:
            break
        bottom = min(target_top, layers[i + 1][0]) if i + 1 < len(layers) else target_top
        optical_distance += (bottom - top) * np.sqrt(permittivity)
    transit_ns = float(optical_distance / LIGHT_SPEED * 1e9)
    pulse_ns = 1.5 / frequency * 1e9
    return pulse_ns + transit_ns, pulse_ns + 2 * transit_ns


def simulate(model_json: str):
    model = json.loads(model_json)
    # Archived notebooks keep their original embedded acquisition geometry.
    surface = model.get("acquisition") == "surface"
    air_rows = 30 if surface else 0
    source_row = air_rows if surface else 20
    grid = Grid(361, 241 + air_rows, 0.02, 0.02)
    x = np.arange(grid.nx) * grid.dx
    z = (np.arange(grid.nz) - air_rows) * grid.dz
    eps = np.ones((grid.nz, grid.nx))
    sigma = np.zeros_like(eps)
    for depth, permittivity, conductivity in model["layers"]:
        eps[z >= depth] = permittivity
        sigma[z >= depth] = conductivity

    background_eps, background_sigma = eps.copy(), sigma.copy()
    tx, tz, radius, target_eps, target_sigma = model["target"]
    kind = model.get("targetKind")
    horizontal_radius = radius * (3 if kind == "saturated" else 1)
    target = ((x[None, :] - tx) / horizontal_radius)**2 + ((z[:, None] - tz) / radius)**2 <= 1
    if not surface and kind is None:
        target = (x[None, :] - tx)**2 + (z[:, None] - tz)**2 <= radius**2
    conductor = target if kind == "metal" else None
    if conductor is None:
        eps[target] = target_eps
        sigma[target] = target_sigma
    if model.get("mode") == "radargram":
        return radargram(grid, eps, sigma, background_eps, background_sigma, model,
                         source_row, conductor)

    frequency = model["frequency"] * 1e6
    source = PointSource(round(tx / grid.dx), source_row, frequency)
    duration = 28e-9 + 1.5 / frequency if surface else 34e-9
    snapshots = [(time, field[air_rows:]) for time, field in wavefields(
        grid, eps, sigma, source, duration, sample_every=18 if surface else 9,
        conductor=conductor,
    )]
    times = [time * 1e9 for time, _ in snapshots]
    limit = max(float(np.quantile(np.abs(field), 0.995)) for _, field in snapshots) or 1
    # Keep float64 during propagation; reduce transfer size only after solving.
    frames = np.stack([field for _, field in snapshots]).astype("<f4")
    metadata = {
        "times": times, "nx": grid.nx, "nz": grid.nz - air_rows, "limit": limit,
        "targetHitNs": target_times_ns(model["layers"], tz, radius, frequency)[0] if surface else None,
        "dx": grid.dx, "dz": grid.dz, "sourceX": source.ix * grid.dx,
        "sourceZ": (source.iz - air_rows) * grid.dz,
    }
    return json.dumps(metadata), frames.tobytes()


def radargram(grid, eps, sigma, background_eps, background_sigma, model, source_row, conductor):
    """Simulate matched surveys and package fields in [view, time, station] order."""
    station_stride = 10 if model.get("surveyDensity") == "fast" else 5
    stations = np.arange(95, 266, station_stride)
    frequency = model["frequency"] * 1e6
    # Preserve the notebook's 55 ns window at 250 MHz. Extend it for lower
    # frequencies so their delayed Ricker pulse has time to reach the target.
    duration = max(55e-9, 49e-9 + 1.5 / frequency)
    if model.get("acquisition") == "surface":
        # Leave time for a round trip to the target in the slowest host soil.
        slow_index = np.sqrt(background_eps.max())
        target_depth = model["target"][1]
        duration = max(duration, 1.5 / frequency + 2 * target_depth * slow_index / LIGHT_SPEED + 12e-9)
    common_eps = min(eps.min(), background_eps.min())
    x, times, raw = zero_offset_radargram(
        grid, eps, sigma, stations, source_row, frequency, duration,
        courant=0.9 * np.sqrt(common_eps / eps.min()), conductor=conductor,
    )
    _, reference_times, background = zero_offset_radargram(
        grid, background_eps, background_sigma, stations, source_row, frequency, duration,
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
        "limit": scatter_limit,
    }
    if model.get("acquisition") == "surface":
        tx, depth, radius, *_ = model["target"]
        hit, echo = target_times_ns(model["layers"], depth, radius, frequency)
        metadata.update(targetX=tx, targetHitNs=hit, targetReturnNs=echo)
    return json.dumps(metadata), np.stack([scattered, noisy]).astype("<f4").tobytes()
