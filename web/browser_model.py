"""Adapt the Python solver's wavefields for transfer to the browser."""

import json
import math

import numpy as np

from gpr_fdtd import Grid, PointSource, wavefields
from gpr_fdtd.survey import zero_offset_radargram
from gpr_fdtd.solver import EPSILON_0


LIGHT_SPEED = 299_792_458


def target_times_ns(layers, target_depth, radius, frequency, offset=0):
    """Estimate travel to the target top along a straight path in the host layers."""
    target_top = target_depth - radius
    optical_distance = 0.0
    for i, (top, permittivity, _) in enumerate(layers):
        if top >= target_top:
            break
        bottom = min(target_top, layers[i + 1][0]) if i + 1 < len(layers) else target_top
        optical_distance += (bottom - top) * np.sqrt(permittivity)
    path_factor = np.hypot(target_top, offset) / target_top
    transit_ns = float(path_factor * optical_distance / LIGHT_SPEED * 1e9)
    pulse_ns = 1.5 / frequency * 1e9
    return pulse_ns + transit_ns, pulse_ns + 2 * transit_ns


def damp_outer_edges(grid, eps, sigma):
    """Add a graded loss over 0.6 m near the outside walls."""
    columns = np.arange(grid.nx)
    rows = np.arange(grid.nz)
    x_distance = np.minimum(columns, grid.nx - 1 - columns) * grid.dx
    z_distance = np.minimum(rows, grid.nz - 1 - rows) * grid.dz
    distance = np.minimum(x_distance[None, :], z_distance[:, None])
    width = 30 * max(grid.dx, grid.dz)
    ramp = np.clip(1 - distance / width, 0, 1) ** 2
    # The solver divides conductivity by epsilon. Apply the same damping
    # rate in air and soil and preserve their original material properties.
    return sigma + EPSILON_0 * eps * 4e9 * (0.6 / width) * ramp


def simulate(model_json: str):
    model = json.loads(model_json)
    # Archived notebooks keep their original embedded acquisition geometry.
    surface = model.get("acquisition") == "surface"
    air_rows = 30 if surface else 0
    source_row = air_rows if surface else 20
    depth = float(model.get("domainDepth", 4.8)) if surface else 4.8
    if not math.isfinite(depth) or not 0.5 <= depth <= 200:
        raise ValueError("Total layer thickness must be between 0.5 and 200 m")
    width = max(7.2, 1.5 * depth)
    nominal = max(0.02, depth / (360 if depth > 100 else 240))
    nz = min(360, max(2, math.ceil(depth / nominal - 1e-9)))
    nx = min(540, max(2, round(width / nominal)))
    grid = Grid(nx + 1, nz + 1 + air_rows, width / nx, depth / nz)
    x = np.arange(grid.nx) * grid.dx
    z = (np.arange(grid.nz) - air_rows) * grid.dz
    eps = np.ones((grid.nz, grid.nx))
    sigma = np.zeros_like(eps)
    for top, permittivity, conductivity in model["layers"]:
        eps[z >= top] = permittivity
        sigma[z >= top] = conductivity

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
    if surface and model.get("absorbEdges", True):
        sigma = damp_outer_edges(grid, eps, sigma)
        background_sigma = damp_outer_edges(grid, background_eps, background_sigma)
    if model.get("mode") == "radargram":
        return radargram(grid, eps, sigma, background_eps, background_sigma, model,
                         source_row, conductor)

    frequency = model["frequency"] * 1e6
    source_x = model.get("sourceX", tx)
    source = PointSource(min(grid.nx - 2, max(1, round(source_x / grid.dx))), source_row, frequency)
    hit = target_times_ns(model["layers"], tz, radius, frequency, source.ix * grid.dx - tx)[0] if surface else None
    duration = max(28e-9 + 1.5 / frequency, (hit + 10) * 1e-9) if surface else 34e-9
    if surface and depth > 4.8:
        bottom_time, _ = target_times_ns(model["layers"], depth, 0, frequency)
        duration = max(duration, (bottom_time + 0.5e9 / frequency) * 1e-9)
    # Bound snapshot memory as the physical time window grows.
    dt_air = 0.9 / (LIGHT_SPEED * math.hypot(1 / grid.dx, 1 / grid.dz))
    stride = max(18, math.ceil(duration / (60 * dt_air))) if surface else 9
    snapshots = [(time, field[air_rows:]) for time, field in wavefields(
        grid, eps, sigma, source, duration, sample_every=stride,
        conductor=conductor,
    )]
    times = [time * 1e9 for time, _ in snapshots]
    limit = max(float(np.quantile(np.abs(field), 0.995)) for _, field in snapshots) or 1
    # Keep float64 during propagation; reduce transfer size only after solving.
    frames = np.stack([field for _, field in snapshots]).astype("<f4")
    metadata = {
        "times": times, "nx": grid.nx, "nz": grid.nz - air_rows, "limit": limit,
        "targetHitNs": hit,
        "width": width, "depth": depth, "dx": grid.dx, "dz": grid.dz, "sourceX": source.ix * grid.dx,
        "sourceZ": (source.iz - air_rows) * grid.dz,
    }
    return json.dumps(metadata), frames.tobytes()


def radargram(grid, eps, sigma, background_eps, background_sigma, model, source_row, conductor):
    """Simulate matched surveys and package fields in [view, time, station] order."""
    count = 18 if model.get("surveyDensity") == "fast" else 35
    stations = np.rint(np.linspace(95, 265, count) * (grid.nx - 1) / 360).astype(int)
    frequency = model["frequency"] * 1e6
    # Preserve the notebook's 55 ns window at 250 MHz. Extend it for lower
    # frequencies so their delayed Ricker pulse has time to reach the target.
    duration = max(55e-9, 49e-9 + 1.5 / frequency)
    if model.get("acquisition") == "surface":
        # Leave time for a round trip to the target in the slowest host soil.
        slow_index = np.sqrt(background_eps.max())
        target_depth = model["target"][1]
        duration = max(duration, 1.5 / frequency + 2 * target_depth * slow_index / LIGHT_SPEED + 12e-9)
        if model.get("domainDepth", 4.8) > 4.8:
            target_x, _, radius, *_ = model["target"]
            far_offset = max(abs(stations[0] * grid.dx - target_x), abs(stations[-1] * grid.dx - target_x))
            _, far_return = target_times_ns(model["layers"], target_depth, radius, frequency, far_offset)
            duration = max(duration, far_return * 1e-9 + 1 / frequency)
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
        "limit": scatter_limit, "domainWidth": (grid.nx - 1) * grid.dx,
    }
    if model.get("acquisition") == "surface":
        tx, depth, radius, *_ = model["target"]
        hit, echo = target_times_ns(model["layers"], depth, radius, frequency)
        station = int(np.argmin(np.abs(x - tx)))
        _, station_echo = target_times_ns(model["layers"], depth, radius, frequency, x[station] - tx)
        time_ns = times * 1e9
        half_window = 1e9 / frequency
        window_start, window_end = max(0, station_echo - half_window), min(time_ns[-1], station_echo + half_window)
        gate = (time_ns >= window_start) & (time_ns <= window_end)
        peak = float(np.abs(scattered[gate, station]).max()) if np.any(gate) else None
        metadata.update(targetX=tx, targetHitNs=hit, targetReturnNs=echo,
                        peak=peak, peakStation=float(x[station]), peakWindow=[window_start, window_end])
    return json.dumps(metadata), np.stack([scattered, noisy]).astype("<f4").tobytes()
