import { loadPyodide } from "https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs";

let ready;
async function initialize() {
  const py = await loadPyodide();
  await py.loadPackage("numpy");
  py.FS.mkdir("gpr_fdtd");
  const files = ["gpr_fdtd/__init__.py", "gpr_fdtd/solver.py", "gpr_fdtd/survey.py", "browser_model.py"];
  await Promise.all(files.map(async path => {
    const url = new URL(path, import.meta.url);
    url.search = new URL(import.meta.url).search;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Could not load ${path} (${response.status})`);
    py.FS.writeFile(path, await response.text());
  }));
  return py.runPython("from browser_model import simulate\nsimulate");
}

self.onmessage = async ({data}) => {
  try {
    const task = data.mode === "radargram" ? `Computing ${data.surveyDensity === "fast" ? 18 : 35}-station radargram…` : "Computing wavefield…";
    self.postMessage({status: ready ? task : "Loading Python and NumPy…"});
    ready ??= initialize().catch(error => { ready = undefined; throw error; });
    const simulate = await ready;
    self.postMessage({status: task});
    const start = performance.now();
    const result = simulate(JSON.stringify(data));
    try {
      const [metadata, bytes] = result.toJs();
      self.postMessage({
        metadata: JSON.parse(metadata),
        buffer: bytes.buffer,
        seconds: (performance.now() - start) / 1000,
      }, [bytes.buffer]);
    } finally {
      result.destroy();
    }
  } catch (error) {
    self.postMessage({error: error.message});
  }
};
