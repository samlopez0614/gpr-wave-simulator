"""Run from the repository root with python -m examples.wavefield."""

import argparse
from pathlib import Path

import matplotlib.pyplot as plt
import numpy as np

from gpr_fdtd import Grid, PointSource, wavefields


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, help="Save the figure instead of opening a window")
    args = parser.parse_args()

    grid = Grid(nx=301, nz=201, dx=0.02, dz=0.02)
    x = np.arange(grid.nx) * grid.dx
    z = np.arange(grid.nz) * grid.dz

    # Upper soil, deeper wetter soil, and a circular dielectric inclusion.
    eps_r = np.full((grid.nz, grid.nx), 6.0)
    sigma = np.full_like(eps_r, 0.002)
    eps_r[z >= 1.2, :] = 12.0
    sigma[z >= 1.2, :] = 0.01
    target_x, target_z, radius = 3.6, 1.9, 0.25
    target = (x[None, :] - target_x) ** 2 + (z[:, None] - target_z) ** 2 <= radius**2
    eps_r[target] = 4.0
    sigma[target] = 0.001

    source = PointSource(ix=150, iz=20, frequency=250e6)
    duration = 27e-9
    frames = list(wavefields(grid, eps_r, sigma, source, duration, sample_every=24))
    snapshots = [frames[2], frames[4], frames[-1]]
    limit = max(np.max(np.abs(field)) for _, field in snapshots)

    fig, axes = plt.subplots(1, 3, figsize=(12, 3.6), layout="constrained", sharey=True)
    for ax, (time, field) in zip(axes, snapshots):
        plot = ax.pcolormesh(x, z, field, cmap="RdBu_r", vmin=-limit, vmax=limit)
        ax.axhline(1.2, color="0.3", linestyle="--", linewidth=0.8)
        ax.add_patch(plt.Circle((target_x, target_z), radius, fill=False, color="0.3"))
        ax.plot(x[source.ix], z[source.iz], "k*", markersize=5)
        ax.set(xlabel="Distance (m)", title=f"{time * 1e9:.1f} ns", aspect="equal")
        ax.set(xlim=(x[0], x[-1]), ylim=(z[-1], z[0]))
    axes[0].set_ylabel("Depth (m)")
    fig.colorbar(plot, ax=axes, label="Modeled electric field (V/m)")
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        fig.savefig(args.output, dpi=180)
    else:
        plt.show()
    plt.close(fig)


if __name__ == "__main__":
    main()
