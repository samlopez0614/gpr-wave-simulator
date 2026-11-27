"""Second-order scalar FDTD for out-of-plane electric field E_y(x, z, t)."""

from collections.abc import Iterator
from dataclasses import dataclass
import math

import numpy as np

# SI vacuum constants (rounded).
EPSILON_0 = 8.8541878128e-12
MU_0 = 1.25663706212e-6


@dataclass(frozen=True)
class Grid:
    """Uniform rectangular grid. Material and field arrays use [iz, ix]."""

    nx: int
    nz: int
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

    ix: int
    iz: int
    frequency: float
    strength: float = 1e15


def ricker(time: float, frequency: float) -> float:
    """Unit-peak Ricker pulse, delayed by 1.5 periods for a quiet start."""
    phase_squared = (math.pi * (frequency * time - 1.5)) ** 2
    return (1 - 2 * phase_squared) * math.exp(-phase_squared)


def wavefields(
    grid: Grid,
    relative_permittivity: np.ndarray | float,
    conductivity: np.ndarray | float,
    source: PointSource | None,
    duration: float,
    *,
    courant: float = 0.9,
    sample_every: int = 1,
) -> Iterator[tuple[float, np.ndarray]]:
    """Yield (time in s, independent E_y snapshot in V/m), including t=0.

    Material inputs are scalars or arrays shaped (nz, nx). Conductivity is
    in S/m. Both initial field and initial velocity are zero. The perimeter
    is held at zero (reflecting PEC walls). The final step lands at duration.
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

    epsilon = EPSILON_0 * np.broadcast_to(eps_r, shape)
    speed_squared = 1 / (MU_0 * epsilon)
    damping = sigma / epsilon
    dt_limit = 1 / (math.sqrt(speed_squared.max()) * math.hypot(1 / grid.dx, 1 / grid.dz))
    steps = math.ceil(duration / (courant * dt_limit))
    dt = duration / steps

    interior = np.s_[1:-1, 1:-1]
    a = damping[interior] * (dt / 2)
    inverse_denominator = 1 / (1 + a)
    cx = speed_squared[interior] * (dt / grid.dx) ** 2
    cz = speed_squared[interior] * (dt / grid.dz) ** 2

    previous = np.zeros(shape)
    current = np.zeros(shape)
    following = np.zeros(shape)

    yield 0.0, current.copy()
    if source is not None:
        # Taylor startup: E¹ = E⁰ + dt E_t⁰ + dt² E_tt⁰/2.
        # With zero initial field and velocity, only the forcing contributes.
        forcing_scale = source.strength / (grid.dx * grid.dz)
        current[source.iz, source.ix] = 0.5 * dt**2 * forcing_scale * ricker(
            0.0, source.frequency
        )

    for step in range(1, steps + 1):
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
            + cx * (current[1:-1, 2:] - 2 * center + current[1:-1, :-2])
            + cz * (current[2:, 1:-1] - 2 * center + current[:-2, 1:-1])
        )
        if source is not None:
            update[source.iz - 1, source.ix - 1] += (
                dt**2 * forcing_scale * ricker(step * dt, source.frequency)
            )
        # All three buffers have zero perimeters. Only the interior is updated.
        following[interior] = update * inverse_denominator
        previous, current, following = current, following, previous
