"""Zero-offset GPR acquisition using the standalone FDTD solver."""

import numpy as np

from .solver import Grid, PointSource, wavefields


def zero_offset_radargram(
    grid: Grid,
    relative_permittivity: np.ndarray | float,
    conductivity: np.ndarray | float,
    stations: np.ndarray,
    source_depth_index: int,
    frequency: float,
    duration: float,
    *,
    courant: float = 0.9,
    conductor: np.ndarray | None = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Return station positions (m), times (s), and field [time, station] (V/m).

    Stations are horizontal grid indices. A fresh shot is simulated at each
    station and the field is sampled at the colocated source/receiver node.
    """
    stations = np.asarray(stations)
    if (stations.ndim != 1 or not stations.size or stations.dtype.kind not in "iu"
            or np.any(stations <= 0) or np.any(stations >= grid.nx - 1)
            or np.any(stations[1:] <= stations[:-1])):
        raise ValueError("stations must be increasing interior grid indices")

    traces = []
    for ix in stations:
        source = PointSource(ix, source_depth_index, frequency)
        # Retain only the scalar receiver sample from each solver snapshot.
        times, trace = zip(*(
            (time, field[source_depth_index, ix])
            for time, field in wavefields(
                grid, relative_permittivity, conductivity, source, duration,
                courant=courant, conductor=conductor,
            )
        ))
        traces.append(trace)
    return stations * grid.dx, np.asarray(times), np.asarray(traces).T
