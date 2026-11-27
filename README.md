# 2D GPR Survey Feasibility and Frequency Selection Simulator

GPGN 436/536 Numerical Methods, Colorado School of Mines

## Run the example

From the repository root, use Python 3.10 or later with NumPy and Matplotlib.

```bash
conda activate gpgn-318
python -m examples.wavefield --output output/wavefield.png
```

Omit `--output` to display the figure in a window. For a new Python environment, install dependencies with `python -m pip install -r requirements.txt`.

- `gpr_fdtd/solver.py` contains the NumPy-only numerical model and returns time-stamped snapshots as independent arrays.
- `examples/wavefield.py` defines two soil layers and a circular inclusion, runs the solver, and plots three snapshots on a common color scale. Edit the layer depths, target mask, material values, or source frequency in this file to try a different model.

## Jupyter simulation and verification

Open [verification.ipynb](verification.ipynb) from the repository root
using the `gpgn-318` kernel. The first section runs an editable layered
GPR example. The remaining cells compare the same solver with a damped
standing-wave solution and quantify space and time convergence. The
executed plots and tables are saved in the notebook.

## Governing equation and parameters

The model solves for the out-of-plane electric field $E=E_y(x,z,t)$ in V/m, with depth $z$ positive down. With no variation along $y$, constant magnetic permeability $\mu_0$, and isotropic, time-independent material properties, Maxwell's curl equations give

$$
\epsilon E_{tt}+\sigma E_t=\frac{1}{\mu_0}(E_{xx}+E_{zz})+\epsilon S.
$$

The coefficient of $E_{tt}$ is the absolute permittivity $\epsilon=\epsilon_0\epsilon_r$. Relative permittivity $\epsilon_r$ is dimensionless. A higher value reduces the lossless wave speed $v=1/\sqrt{\mu_0\epsilon}$ and shortens the wavelength at a fixed frequency. Conductivity $\sigma$ (S/m) drives Ohmic loss. Dividing through by $\epsilon$ gives a damping coefficient $\gamma=\sigma/\epsilon$ in inverse seconds. Changes in either property at a layer or target boundary can produce reflections.

The source term $S$ is an additive forcing in units of electric field per second squared. The Ricker wavelet peaks at $1.5/f$ seconds and has peak spectral frequency $f$ in hertz. Its strength is arbitrary for this example. Dividing that strength by $\Delta x\Delta z$ keeps the spatial integral of the discrete forcing fixed as the grid changes.

## Finite differences and time stepping

Use a rectangular grid with spacings $\Delta x$ and $\Delta z$. Arrays are indexed by depth row, then horizontal column. At node $(i,j)$ and time step $n$, the five-point Laplacian is

$$
L_hE^n_{i,j}=
\frac{E^n_{i+1,j}-2E^n_{i,j}+E^n_{i-1,j}}{\Delta x^2}
+\frac{E^n_{i,j+1}-2E^n_{i,j}+E^n_{i,j-1}}{\Delta z^2}.
$$

Here $i$ denotes the horizontal index and $j$ the depth index. Center $E_{tt}$ with $(E^{n+1}-2E^n+E^{n-1})/\Delta t^2$ and center $E_t$ with $(E^{n+1}-E^{n-1})/(2\Delta t)$. With $a=\gamma\Delta t/2$, solving at each node gives the explicit update

$$
E^{n+1}=\frac{2E^n-(1-a)E^{n-1}+\Delta t^2(v^2L_hE^n+S^n)}{1+a}.
$$

The GPR example starts with $E$ and $E_t$ both zero. A Taylor expansion gives $E^1=\tfrac12\Delta t^2 S^0$ for that case. The verification notebook passes nonzero initial arrays to the same solver, which uses the full Taylor expansion with the spatial, damping, and source terms. The perimeter stays at zero for every step. This gives a reflecting perfect-electric-conductor boundary for this polarization.

## Numerical stability

For the lossless stencil, the highest grid wavenumbers give the most restrictive condition. In the heterogeneous case, the fastest lossless speed anywhere on the grid gives a conservative bound. The centered nonnegative damping term dissipates discrete energy and the same bound suffices.

$$
\Delta t < \frac{1}{v_{\max}\sqrt{\Delta x^{-2}+\Delta z^{-2}}}.
$$

For a square grid this is $\Delta x/(\sqrt{2}v_{\max})$. The solver defaults to 90% of the bound and rounds the step count up so that the last step lands exactly at the requested duration. Stability and accuracy are separate. Resolve wavelengths across the useful source bandwidth, and refine the grid to check for numerical dispersion. For strongly conductive materials, also check that the time step resolves the relaxation scale $\epsilon/\sigma$ where relevant.

## Assumptions and limitations

- The 2D cross section is invariant along the out-of-plane direction, so the source and buried inclusion act like objects extended along that axis. Geometric spreading and target amplitudes differ from a 3D survey.
- The idealized source is embedded in soil. The example starts returning reflected energy from the top wall early in the run. Interpret snapshots with the reflecting walls in mind, especially when identifying late arrivals.
- The stencil is formally second order in smooth regions. Sharp material jumps, the discrete point source, and stair-stepped target geometry can change the convergence observed in practice.
- Materials have constant permeability and frequency-independent input permittivity and conductivity. The model gives qualitative propagation and scattering. Calibrated antenna coupling, system noise, and field detectability require additional modeling.

For background on Ricker sources, loss, and numerical dispersion, see John B. Schneider's [Understanding the Finite-Difference Time-Domain Method](https://eecs.wsu.edu/~schneidj/ufdtd/).

## Browser app

The static interface in `web/` uses a module Web Worker to run the same
`gpr_fdtd` solver with Pyodide 314.0.8 and its bundled NumPy package. The
GitHub Actions workflow copies the web assets and Python package into the
Pages artifact. Set the repository's Pages publishing source to **GitHub
Actions**. The deployed app runs directly in the browser.

To preview a copy of the Pages artifact locally, run from the repository root:

```bash
preview_dir="$(mktemp -d)"
mkdir -p "$preview_dir/gpr_fdtd"
cp web/index.html web/style.css web/app.js web/worker.js web/browser_model.py "$preview_dir/"
cp gpr_fdtd/*.py "$preview_dir/gpr_fdtd/"
python -m http.server 8765 --bind 127.0.0.1 --directory "$preview_dir"
```

Open http://127.0.0.1:8765 and click **Run simulation**. The default model
produces 38 saved frames through 34 ns. A network connection is needed to
load Pyodide and NumPy from the CDN.

Select **Run radargram** to compute 35 zero-offset traces along the 1.9–5.3 m
survey line. Target minus background subtracts a second run without the
inclusion on the same time grid. The noisy view adds Gaussian noise scaled
to the peak target response. Use the station and time sliders to inspect
individual traces. The raw field is available in the survey demo notebook.

## AI use and references

Codex assisted with the solver, notebook, survey visualization, browser
interface, and deployment workflow. The numerical verification notebook
documents the analytical test and measured convergence. Ge Jin's
*Hyperbolic PDEs* notes informed the centered wave stencil. GPGN319 Labs
02 and 04 informed the radargram, wiggle plot, and animation examples.
