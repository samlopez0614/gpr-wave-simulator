"""Second-order scalar FDTD for out-of-plane electric field E_y(x, z, t)."""

from collections.abc import Iterator
from dataclasses import dataclass
import math

import numpy as np

# Vacuum permittivity and permeability in SI units.
EPSILON_0 = 8.8541878128e-12
MU_0 = 1.25663706212e-6


@dataclass(frozen=True)
class Grid:
    """Uniform rectangular grid. Material and field arrays use [iz, ix]."""

    # Count grid points along x and z, including the perimeter.
    nx: int
    nz: int
    # Distance in meters between adjacent grid points.
    dx: float
    dz: float

    def __post_init__(self):
        if any(not isinstance(n, (int, np.integer)) or n < 3 for n in (self.nx, self.nz)):
            raise ValueError("nx and nz must be integers of at least 3")
        if any(not math.isfinite(d) or d <= 0 for d in (self.dx, self.dz)):
            raise ValueError("dx and dz must be finite and positive")


@dataclass(frozen=True)
class PointSource:
    """Interior source with peak frequency (Hz) and strength (V m / s²)."""

    # Grid indices of the antenna. Field arrays are indexed as [iz, ix].
    ix: int
    iz: int
    frequency: float
    strength: float = 1e15


def ricker(time: float, frequency: float) -> float:
    """Unit-peak Ricker pulse, delayed by 1.5 periods for a quiet start."""
    phase_squared = (math.pi * (frequency * time - 1.5)) ** 2
    return (1 - 2 * phase_squared) * math.exp(-phase_squared)


def _initial_array(values: np.ndarray | None, shape: tuple[int, int], name: str) -> np.ndarray:
    # Surveys start at rest. Verification can supply a known field and rate.
    if values is None:
        return np.zeros(shape)
    array = np.array(values, dtype=float, copy=True)
    if array.shape != shape or not np.isfinite(array).all():
        raise ValueError(f"{name} must be finite and have shape {shape}")
    if np.any(array[[0, -1], :]) or np.any(array[:, [0, -1]]):
        raise ValueError(f"{name} must be zero on the perimeter")
    return array


def _spatial_update(field: np.ndarray, cx: np.ndarray, cz: np.ndarray) -> np.ndarray:
    """Compute dt² v² times the five-point Laplacian at interior nodes."""
    center = field[1:-1, 1:-1]
    # Offset slices line up the left/right and above/below neighbors for
    # every interior point. The weights already include v², dt² and spacing.
    return (
        cx * (field[1:-1, 2:] - 2 * center + field[1:-1, :-2])
        + cz * (field[2:, 1:-1] - 2 * center + field[:-2, 1:-1])
    )


def wavefields(
    grid: Grid,
    relative_permittivity: np.ndarray | float,
    conductivity: np.ndarray | float,
    source: PointSource | None,
    duration: float,
    *,
    courant: float = 0.9,
    sample_every: int = 1,
    initial_field: np.ndarray | None = None,
    initial_velocity: np.ndarray | None = None,
    conductor: np.ndarray | None = None,
) -> Iterator[tuple[float, np.ndarray]]:
    """Yield (time in s, independent E_y snapshot in V/m), including t=0.

    Material inputs are scalars or arrays shaped (nz, nx). Conductivity is
    in S/m. Initial field (V/m) and field velocity (V/m/s) default to zero.
    If supplied, both must match the grid and vanish on the perimeter.
    The perimeter is held at zero (reflecting PEC walls).
    An optional boolean conductor mask imposes the same condition inside
    the grid. The final step lands at duration.
    """
    if not math.isfinite(duration) or duration <= 0:
        raise ValueError("duration must be finite and positive")
    if not math.isfinite(courant) or not 0 < courant < 1:
        raise ValueError("courant must lie strictly between 0 and 1")
    if not isinstance(sample_every, (int, np.integer)) or sample_every < 1:
        raise ValueError("sample_every must be a positive integer")
    if source is not None:
        if any(not isinstance(i, (int, np.integer)) for i in (source.ix, source.iz)):
            raise ValueError("source indices must be integers")
        if not (0 < source.ix < grid.nx - 1 and 0 < source.iz < grid.nz - 1):
            raise ValueError("source must be inside the perimeter")
        if not math.isfinite(source.frequency) or source.frequency <= 0:
            raise ValueError("source frequency must be finite and positive")
        if not math.isfinite(source.strength):
            raise ValueError("source strength must be finite")

    shape = (grid.nz, grid.nx)
    eps_r = np.asarray(relative_permittivity, dtype=float)
    sigma = np.asarray(conductivity, dtype=float)
    for material in (eps_r, sigma):
        if material.ndim != 0 and material.shape != shape:
            raise ValueError(f"material inputs must be scalars or have shape {shape}")
    if not np.all(np.isfinite(eps_r) & (eps_r > 0)):
        raise ValueError("relative permittivity must be finite and positive")
    if not np.all(np.isfinite(sigma) & (sigma >= 0)):
        raise ValueError("conductivity must be finite and nonnegative")

    # E_tt + (sigma/epsilon) E_t = v² Laplacian(E) + source.
    # Higher permittivity reduces v. Conductivity dissipates field energy.
    epsilon = EPSILON_0 * np.broadcast_to(eps_r, shape)
    speed_squared = 1 / (MU_0 * epsilon)
    damping = sigma / epsilon
    # Use the fastest grid point for the 2D CFL limit. Round the step count
    # up so the last step lands at duration while staying below the limit.
    dt_limit = 1 / (math.sqrt(speed_squared.max()) * math.hypot(1 / grid.dx, 1 / grid.dz))
    steps = math.ceil(duration / (courant * dt_limit))
    dt = duration / steps

    # Material properties stay fixed, so compute the stencil weights once.
    interior = np.s_[1:-1, 1:-1]
    a = damping[interior] * (dt / 2)
    inverse_denominator = 1 / (1 + a)
    cx = speed_squared[interior] * (dt / grid.dx) ** 2
    cz = speed_squared[interior] * (dt / grid.dz) ** 2

    previous = _initial_array(initial_field, shape, "initial_field")
    velocity = _initial_array(initial_velocity, shape, "initial_velocity")
    if conductor is not None:
        conductor = np.asarray(conductor)
        if conductor.shape != shape or conductor.dtype.kind != "b":
            raise ValueError("conductor must be a boolean array with the grid shape")
        if source is not None and conductor[source.iz, source.ix]:
            raise ValueError("source must be outside the conductor")
        if np.any(previous[conductor]) or np.any(velocity[conductor]):
            raise ValueError("initial conditions must vanish inside the conductor")
    current = np.zeros(shape)
    following = np.zeros(shape)

    yield 0.0, previous.copy()
    # Build E at t = dt from E and E_t at t = 0. The PDE supplies the
    # initial acceleration for the quadratic term in the Taylor expansion.
    current[interior] = (
        previous[interior]
        + dt * (1 - a) * velocity[interior]
        + 0.5 * _spatial_update(previous, cx, cz)
    )
    if source is not None:
        # Divide by cell area to represent a point source on the 2D grid.
        forcing_scale = source.strength / (grid.dx * grid.dz)
        current[source.iz, source.ix] += 0.5 * dt**2 * forcing_scale * ricker(
            0.0, source.frequency
        )

    if conductor is not None:
        current[conductor] = 0

    for step in range(1, steps + 1):
        # Copy saved frames because the solver reuses the field arrays.
        if step % sample_every == 0 or step == steps:
            yield duration if step == steps else step * dt, current.copy()
        if step == steps:
            break

        # Center E_tt and E_t in time and use the five-point Laplacian.
        # (1+a) Eⁿ⁺¹ = 2Eⁿ - (1-a)Eⁿ⁻¹ + dt²(v² ∇²_h Eⁿ + Sⁿ).
        center = current[interior]
        update = (
            2 * center
            - (1 - a) * previous[interior]
            + _spatial_update(current, cx, cz)
        )
        if source is not None:
            # The interior slice starts at index 1 on each axis.
            update[source.iz - 1, source.ix - 1] += (
                dt**2 * forcing_scale * ricker(step * dt, source.frequency)
            )
        # All three buffers have zero perimeters. Only the interior is updated.
        following[interior] = update * inverse_denominator
        if conductor is not None:
            following[conductor] = 0
        # Advance the time levels and reuse the oldest array for the next step.
        previous, current, following = current, following, previous
