const byId = id => document.getElementById(id);
const canvas = byId("plot");
const context = canvas.getContext("2d");
const pixels = document.createElement("canvas");
const layers = byId("layers");
const slider = byId("frame");
const play = byId("play");
const status = byId("status");
const run = byId("run");
const runSurvey = byId("run-survey");
const plot = {left: 86, top: 18, width: 774, height: 492};
const domain = {width: 7.2, depth: 4.8, clearance: .02};
const plotX = meters => plot.left + meters * plot.width / domain.width;
const plotZ = meters => plot.top + meters * plot.height / domain.depth;
const targetAspect = kind => kind === "saturated" ? 3 : 1;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

const defaults = {frequency: 250, layers: [[0, 6, .002], [1.2, 12, .01], [2.5, 9, .004]],
  target: [3.6, 1.9, .25, 8, .001], width: 7.2, depth: 4.8};
const defaultThicknesses = [[1.2, 6, .002], [1.3, 12, .01], [2.3, 9, .004]];
const clayDemo = {
  frequency: 250, target: [3.6, 2.35, .35, 1, 0], threshold: 10, noise: 0,
  layers: [[1.6, 20, .002], [3.2, 4, .00001]],
};
const presets = {
  default: {frequency: 250, target: defaults.target,
    note: "Three soil layers with a circular dielectric inclusion."},
  metal: {frequency: 250, target: [3.6, 1.25, .20, 6, 0],
    note: "Cross-section of a pipe extending out of the page, modeled as a perfect conductor."},
  void: {frequency: 250, target: [3.6, 1.55, .35, 1, 0],
    note: "Circular air-filled cavity with negligible conductivity."},
  saturated: {frequency: 100, target: [3.6, 2.05, .40, 25, .025],
    note: "A broad lens of water-saturated sediment with higher permittivity and conductivity."},
  "clay-low": {...clayDemo,
    note: "Matched clay demo with a low-loss cover. Save this radargram as the baseline."},
  "clay-high": {...clayDemo, layers: [[1.6, 20, .1], [3.2, 4, .00001]],
    note: "Same model as the low-loss demo, with cover conductivity increased from 0.002 to 0.10 S/m."},
  deep: {frequency: 20, target: [75, 50, 3, 8, .00005], layers: [[100, 4, .00001]],
    note: "An idealized low-loss 100 m model with a target at 50 m. Field detectability depends on the site and equipment."},
};
// Representative starting values from the material reference table (S/m).
const layerMaterials = [
  ["Dry sand", 4, .00001],
  ["Wet sand", 25, .0005],
  ["Silt", 15, .005],
  ["Clay", 20, .02],
  ["Conductive clay", 20, .1],
  ["Granite", 5, .0001],
  ["Limestone", 6, .001],
  ["Air", 1, 0],
];
const targetInputs = ["tx", "tz", "radius", "teps", "tsigma"];
const scenario = byId("scenario");
let result;
let survey;
let baseline;
let activeModel = defaults;
let timer;
let worker;

function addLayer([thickness, epsilon, conductivity], base = false) {
  const row = document.createElement("div");
  row.className = "layer";
  const material = document.createElement("select");
  material.className = "layer-material";
  material.append(new Option("Custom material", ""));
  layerMaterials.forEach(([name]) => material.append(new Option(name, name)));
  material.value = layerMaterials.find(([, eps, sigma]) =>
    eps === epsilon && sigma === conductivity)?.[0] ?? "";
  row.append(material);
  for (const [label, value, min, max] of [
    ["Layer thickness (m)", thickness, .02, 200],
    ["Layer relative permittivity", epsilon, 1, 40],
    ["Layer conductivity (S/m)", conductivity, 0, .1],
  ]) {
    const input = document.createElement("input");
    Object.assign(input, {type: "number", value, min, max, step: "any", required: true});
    input.setAttribute("aria-label", label);
    row.append(input);
  }
  const [, permittivityInput, conductivityInput] = row.querySelectorAll("input");
  material.addEventListener("change", () => {
    const preset = layerMaterials.find(([name]) => name === material.value);
    if (!preset) return;
    permittivityInput.value = preset[1];
    conductivityInput.value = preset[2];
    updateResolution();
  });
  for (const input of [permittivityInput, conductivityInput]) {
    input.addEventListener("input", () => { material.value = ""; });
  }
  if (!base) {
    const button = document.createElement("button");
    Object.assign(button, {type: "button", className: "remove", textContent: "×"});
    button.setAttribute("aria-label", "Remove layer");
    button.onclick = () => { row.remove(); refreshLayers(); };
    row.append(button);
  }
  layers.append(row);
}
function layerModel() {
  let depth = 0;
  const rows = [...layers.children].map(row => {
    const [thickness, epsilon, conductivity] = [...row.querySelectorAll("input")].map(input => input.valueAsNumber);
    const top = depth;
    depth += thickness;
    return [top, epsilon, conductivity];
  });
  depth = Number(depth.toFixed(6));
  return {rows, depth, width: Math.max(7.2, 1.5 * depth)};
}

function updateDomainInputs() {
  const {depth, width} = layerModel();
  const ok = Number.isFinite(depth) && depth >= .5 && depth <= 200;
  byId("model-depth").textContent = ok
    ? `Total depth: ${depth} m · model width: ${width.toFixed(2)} m`
    : "Total thickness must be between 0.5 and 200 m.";
  if (!ok) return;
  byId("source-x").max = byId("tx").max = (width - .02).toFixed(2);
  byId("tz").max = (depth - .02).toFixed(2);
  byId("radius").max = Math.max(2, depth / 3);
}

function labelLayers() {
  [...layers.children].forEach((row, i) => {
    const label = `Layer ${i + 1}`;
    row.dataset.label = label;
    row.querySelector("select").setAttribute("aria-label", `${label} material`);
    row.querySelectorAll("input").forEach((input, index) => input.setAttribute("aria-label",
      `${label} ${["thickness (m)", "relative permittivity", "electrical conductivity (S/m)"][index]}`));
  });
}

function refreshLayers() {
  labelLayers();
  byId("add-layer").disabled = layers.children.length >= 8;
  updateDomainInputs();
  updateResolution();
  previewTarget();
}

defaultThicknesses.forEach((row, index) => addLayer(row, index === 0));
byId("add-layer").onclick = () => {
  addLayer([.5, 6, .002]);
  refreshLayers();
  layers.lastElementChild.querySelector("input").focus();
};
layers.addEventListener("input", updateDomainInputs);
layers.addEventListener("change", previewTarget);
labelLayers();
updateDomainInputs();

function paintField(field, nx, nz, limit, destination = context, area = plot) {
  pixels.width = nx;
  pixels.height = nz;
  const bitmap = pixels.getContext("2d");
  const image = bitmap.createImageData(nx, nz);
  const low = [18, 86, 145], high = [161, 31, 56], middle = 246;
  for (let i = 0; i < field.length; i++) {
    const amplitude = Math.min(1, Math.abs(field[i]) / limit);
    const color = field[i] < 0 ? low : high;
    for (let channel = 0; channel < 3; channel++) {
      image.data[i * 4 + channel] = middle + (color[channel] - middle) * amplitude;
    }
    image.data[i * 4 + 3] = 255;
  }
  bitmap.putImageData(image, 0, 0);
  destination.drawImage(pixels, area.left, area.top, area.width, area.height);
}

function draw(index = 0) {
  domain.width = activeModel.width;
  domain.depth = activeModel.depth;
  const x = plotX, z = plotZ;
  context.clearRect(0, 0, canvas.width, canvas.height);
  if (result) {
    const {nx, nz, limit, times} = result;
    const count = nx * nz;
    paintField(result.fields.subarray(index * count, (index + 1) * count), nx, nz, limit);
    byId("clock").value = `${times[index].toFixed(2)} ns`;
  } else {
    const soils = ["#f3f5f7", "#e5eef2", "#d8e8eb"];
    activeModel.layers.forEach(([depth], i) => {
      const bottom = activeModel.layers[i + 1]?.[0] ?? domain.depth;
      context.fillStyle = soils[i % soils.length];
      context.fillRect(x(0), z(depth), plot.width, z(bottom) - z(depth));
    });
  }

  context.save();
  context.beginPath();
  context.rect(plot.left, plot.top, plot.width, plot.height);
  context.clip();
  context.strokeStyle = "#223b52";
  context.lineWidth = 1.7;
  context.setLineDash([7, 5]);
  for (const [depth] of activeModel.layers.slice(1)) {
    context.beginPath();
    context.moveTo(x(0), z(depth));
    context.lineTo(x(domain.width), z(depth));
    context.stroke();
    context.save();
    context.font = "bold 15px system-ui";
    context.textAlign = "left";
    context.textBaseline = "bottom";
    context.lineJoin = "round";
    context.lineWidth = 3;
    context.strokeStyle = "#ffffff";
    context.fillStyle = "#223b52";
    const label = `${depth} m`;
    context.strokeText(label, x(0) + 7, z(depth) - 4);
    context.fillText(label, x(0) + 7, z(depth) - 4);
    context.restore();
  }
  context.setLineDash([]);
  const [tx, tz, radius] = activeModel.target;
  context.beginPath();
  const horizontalRadius = radius * targetAspect(activeModel.targetKind);
  context.ellipse(x(tx), z(tz), horizontalRadius * plot.width / domain.width, radius * plot.height / domain.depth, 0, 0, 2 * Math.PI);
  context.stroke();
  context.fillStyle = "#107b71";
  context.beginPath();
  context.arc(x(tx), z(tz), 4, 0, 2 * Math.PI);
  context.fill();
  context.fillRect(x(tx) - 5, z(tz + radius) - 5, 10, 10);
  context.strokeStyle = "#fff";
  context.strokeRect(x(tx) - 5, z(tz + radius) - 5, 10, 10);
  context.restore();
  context.fillStyle = "#132c48";
  context.font = "21px system-ui";
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText("★", x(result?.sourceX ?? activeModel.sourceX ?? 3.6), z(result?.sourceZ ?? 0));
  if (survey && !byId("radargram").hidden) {
    context.fillStyle = "#107b71";
    context.fillText("◆", x(survey.positions[byId("radar-station").valueAsNumber]), z(0) + 20);
  }

  context.strokeStyle = "#7a8ea3";
  context.strokeRect(plot.left, plot.top, plot.width, plot.height);
  context.fillStyle = "#29435e";
  context.textAlign = "center";
  context.font = "17px system-ui";
  const tick = size => [.25, .5, 1, 2, 5, 10, 20, 25, 50, 100].find(step => size / step <= 8);
  const xTick = tick(domain.width), zTick = tick(domain.depth);
  for (let mark = 0; mark <= domain.width; mark += xTick)
    context.fillText(mark, x(mark), z(domain.depth) + 23);
  context.fillText("Distance (m)", x(domain.width / 2), z(domain.depth) + 49);
  context.textAlign = "right";
  context.textBaseline = "middle";
  for (let mark = 0; mark <= domain.depth; mark += zTick) context.fillText(mark, plot.left - 12, z(mark));
  context.save();
  context.translate(22, z(domain.depth / 2));
  context.rotate(-Math.PI / 2);
  context.textAlign = "center";
  context.fillText("Depth (m)", 0, 0);
  context.restore();
}

function pause() {
  clearInterval(timer);
  timer = undefined;
  play.textContent = "Play";
}

slider.oninput = () => { pause(); draw(slider.valueAsNumber); };
play.onclick = () => {
  if (timer) { pause(); return; }
  if (slider.value === slider.max) slider.value = 0;
  draw(slider.valueAsNumber);
  play.textContent = "Pause";
  timer = setInterval(() => {
    slider.valueAsNumber++;
    draw(slider.valueAsNumber);
    if (slider.value === slider.max) pause();
  }, 85);
};

function failure(message) {
  status.textContent = `Simulation failed. ${message}`;
  run.disabled = runSurvey.disabled = false;
  worker?.terminate();
  worker = undefined;
}

function start(model) {
  pause();
  run.disabled = runSurvey.disabled = true;
  status.textContent = "Preparing simulation…";
  if (!worker) {
    const workerUrl = new URL("./worker.js", import.meta.url);
    workerUrl.search = new URL(import.meta.url).search;
    worker = new Worker(workerUrl, {type: "module"});
  }
  worker.onerror = event => failure(event.message || "The Python worker could not load.");
  worker.onmessage = ({data}) => {
    if (data.error) { failure(data.error); return; }
    if (data.status) { status.textContent = data.status; return; }
    if (model.mode === "radargram") {
      showRadargram(data, model);
      status.textContent = `Radargram computed in ${data.seconds.toFixed(2)} s.`;
      run.disabled = runSurvey.disabled = false;
      return;
    }
    result = {...data.metadata, fields: new Float32Array(data.buffer)};
    activeModel = {...model, width: result.width, depth: result.depth};
    slider.max = result.times.length - 1;
    slider.value = nearestIndex(result.times, result.targetHitNs);
    slider.disabled = false;
    play.disabled = false;
    setFieldScale("wave", result.limit);
    byId("wave-arrival").hidden = false;
    byId("wave-arrival").textContent = `Estimated pulse arrival at target: ${result.targetHitNs.toFixed(1)} ns.`;
    byId("metrics").textContent = `${result.width.toFixed(2)} × ${result.depth.toFixed(2)} m domain · ${Math.max(result.dx, result.dz).toFixed(3)} m grid · ${result.times.length} frames`;
    status.textContent = `Computed in ${data.seconds.toFixed(2)} s.`;
    run.disabled = runSurvey.disabled = false;
    draw(slider.valueAsNumber);
  };
  worker.postMessage(model);
}

byId("model").onsubmit = event => {
  event.preventDefault();
  const {rows, width, depth} = layerModel();
  if (!Number.isFinite(depth) || depth < .5 || depth > 200) {
    status.textContent = "Total layer thickness must be between 0.5 and 200 m.";
    return;
  }
  const target = targetInputs.map(id => byId(id).valueAsNumber);
  const targetKind = scenario.value;
  const [tx, tz, radius] = target;
  const horizontalRadius = radius * targetAspect(targetKind);
  if (tx - horizontalRadius <= 0 || tx + horizontalRadius >= width || tz - radius <= 0 || tz + radius >= depth) {
    status.textContent = "Keep the entire target inside the model domain.";
    return;
  }
  start({
    frequency: byId("frequency").valueAsNumber, layers: rows, target, targetKind, acquisition: "surface", domainDepth: depth,
    mode: event.submitter === runSurvey ? "radargram" : "wavefield",
    sourceX: byId("source-x").valueAsNumber, noise: byId("noise").valueAsNumber,
    threshold: byId("detection-threshold").valueAsNumber, surveyDensity: byId("survey-density").value,
  });
};
draw();

const radarCanvas = byId("radar-plot");
const radarContext = radarCanvas.getContext("2d");
const view = byId("radar-view");
const stationSlider = byId("radar-station");
const sampleSlider = byId("radar-sample");
const section = {left: 85, top: 31, width: 607, height: 414};
const trace = {left: 745, top: 31, width: 223, height: 414};
function showRadargram(data, model) {
  survey = {...data.metadata, frequency: model.frequency, threshold: model.threshold, fields: new Float32Array(data.buffer)};
  stationSlider.max = survey.positions.length - 1;
  stationSlider.value = nearestIndex(survey.positions, survey.targetX);
  sampleSlider.max = survey.times.length - 1;
  sampleSlider.value = nearestIndex(survey.times, survey.targetReturnNs);
  byId("radar-summary").textContent =
    `${survey.positions.length} stations · ${(survey.positions[1] - survey.positions[0]).toFixed(2)} m spacing · ${survey.times.length} samples per trace · Δt ${survey.times[1].toFixed(3)} ns`;
  byId("radar-arrival").textContent =
    `Estimated pulse at target: ${survey.targetHitNs.toFixed(1)} ns · Estimated return above target: ${survey.targetReturnNs.toFixed(1)} ns`;
  byId("radargram").hidden = false;
  byId("radar-peak").textContent = peakLabel(survey);
  drawRadargram();
  byId("radargram").scrollIntoView({block: "start"});
}

function drawRadargram() {
  const {times, positions, limit, fields} = survey;
  const nt = times.length, nx = positions.length, mode = Number(view.value);
  const station = stationSlider.valueAsNumber;
  const sample = sampleSlider.valueAsNumber;
  const values = fields.subarray(mode * nt * nx, (mode + 1) * nt * nx);
  const stationX = i => section.left + (i + .5) * section.width / nx;
  const timeY = t => section.top + t * section.height / times[nt - 1];

  const ctx = radarContext;
  ctx.clearRect(0, 0, radarCanvas.width, radarCanvas.height);
  paintField(values, nx, nt, limit, ctx, section);
  ctx.strokeStyle = "#7a8ea3";
  ctx.strokeRect(section.left, section.top, section.width, section.height);
  ctx.strokeRect(trace.left, trace.top, trace.width, trace.height);
  ctx.font = "17px system-ui";
  ctx.fillStyle = "#29435e";
  ctx.textAlign = "center";
  for (let i = 0; i < nx; i += 5) {
    ctx.fillText(positions[i].toFixed(1), stationX(i), section.top + section.height + 23);
  }
  ctx.fillText("Survey position (m)", section.left + section.width / 2, 495);
  ctx.fillText(`Trace at ${positions[station].toFixed(2)} m`, trace.left + trace.width / 2, 20);
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  for (let t = 0, step = timeTick(times[nt - 1]); t <= times[nt - 1]; t += step) {
    ctx.fillText(t, section.left - 10, timeY(t));
  }
  ctx.save();
  ctx.translate(22, section.top + section.height / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.textAlign = "center";
  ctx.fillText("Time (ns)", 0, 0);
  ctx.restore();

  let peak = 0;
  for (let i = 0; i < nt; i++) peak = Math.max(peak, Math.abs(values[i * nx + station]));
  peak ||= limit;
  const amplitudeX = a => trace.left + trace.width * (.5 + .45 * a / peak);
  ctx.beginPath();
  for (let i = 0; i < nt; i++) {
    const x = amplitudeX(values[i * nx + station]);
    const y = timeY(times[i]);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = "#193550";
  ctx.stroke();
  ctx.textAlign = "center";
  ctx.fillText(`±${peak.toExponential(1)} V/m`, trace.left + trace.width / 2, 475);

  const cursorY = timeY(times[sample]);
  ctx.strokeStyle = "#107b71";
  ctx.setLineDash([6, 4]);
  ctx.beginPath();
  ctx.moveTo(stationX(station), section.top);
  ctx.lineTo(stationX(station), section.top + section.height);
  for (const chart of [section, trace]) {
    ctx.moveTo(chart.left, cursorY);
    ctx.lineTo(chart.left + chart.width, cursorY);
  }
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = "#107b71";
  ctx.beginPath();
  ctx.arc(amplitudeX(values[sample * nx + station]), cursorY, 4, 0, 2 * Math.PI);
  ctx.fill();

  byId("radar-position").value = `${positions[station].toFixed(2)} m`;
  byId("radar-time").value = `${times[sample].toFixed(2)} ns`;
  setFieldScale("radar", limit);
  byId("station-marker").style.left = `${100 * positions[station] / survey.domainWidth}%`;
  byId("station-line-end").textContent = `${survey.domainWidth.toFixed(2)} m`;
  byId("station-surface-label").textContent = `Selected surface station: ${positions[station].toFixed(2)} m`;
  draw(result ? slider.valueAsNumber : 0);
  drawComparison();
}
view.onchange = stationSlider.oninput = sampleSlider.oninput = drawRadargram;


function updateResolution() {
  const materials = [...layers.querySelectorAll(".layer")].map(row =>
    row.querySelectorAll("input")[1].valueAsNumber);
  if (scenario.value !== "metal") materials.push(byId("teps").valueAsNumber);
  const frequency = byId("frequency").valueAsNumber;
  const {depth, width} = layerModel();
  const nominal = Math.max(.02, depth / (depth > 100 ? 360 : 240));
  const spacing = Math.max(depth / Math.min(360, Math.ceil(depth / nominal - 1e-9)),
    width / Math.min(540, Math.round(width / nominal)));
  const points = 299.792458 / (frequency * Math.sqrt(Math.max(...materials)) * spacing);
  byId("resolution").textContent = Number.isFinite(points)
    ? `${points.toFixed(1)} grid cells per peak wavelength in the slowest material.${points < 10 ? " Coarse sampling may distort the wave." : ""}`
    : "";
}

let previousScenario = "default";
scenario.onchange = () => {
  const preset = presets[scenario.value];
  if (preset.layers || presets[previousScenario].layers) {
    layers.replaceChildren();
    (preset.layers ?? defaultThicknesses).forEach((row, i) => addLayer(row, i === 0));
    byId("source-x").value = preset.target[0];
    updateDomainInputs();
  }
  if (preset.threshold !== undefined) {
    byId("detection-threshold").value = preset.threshold;
    byId("noise").value = preset.noise;
  } else if (presets[previousScenario].threshold !== undefined) {
    byId("detection-threshold").value = 0;
    byId("noise").value = 12;
  }
  previousScenario = scenario.value;
  byId("frequency").value = preset.frequency;
  targetInputs.forEach((id, i) => { byId(id).value = preset.target[i]; });
  byId("teps").disabled = byId("tsigma").disabled = scenario.value === "metal";
  byId("radius-label").textContent = scenario.value === "saturated" ? "Vertical radius (m)" : "Radius (m)";
  byId("scenario-note").textContent = preset.note;
  status.textContent = "Scenario loaded. Run the wavefield or radargram to apply it.";
  refreshLayers();
};
byId("model").addEventListener("input", updateResolution);
updateResolution();


function nearestIndex(values, target) {
  return values.reduce((best, value, index) =>
    Math.abs(value - target) < Math.abs(values[best] - target) ? index : best, 0);
}

function setFieldScale(prefix, limit) {
  byId(`${prefix}-min`).textContent = `−${limit.toExponential(2)}`;
  byId(`${prefix}-max`).textContent = `+${limit.toExponential(2)}`;
  byId(`${prefix}-key`).hidden = false;
}


function previewTarget() {
  if (run.disabled) return;
  const target = targetInputs.map(id => byId(id).valueAsNumber);
  const [tx, tz, radius] = target;
  const sourceX = byId("source-x").valueAsNumber;
  const halfWidth = radius * targetAspect(scenario.value);
  const {rows, width, depth} = layerModel();
  if (!target.every(Number.isFinite) || !Number.isFinite(sourceX) || radius < .02
      || !Number.isFinite(depth) || depth < .5 || depth > 200
      || tx - halfWidth <= 0 || tx + halfWidth >= width
      || tz - radius <= 0 || tz + radius >= depth) return;
  pause();
  result = undefined;
  activeModel = {
    ...activeModel, layers: rows, width, depth,
    target, targetKind: scenario.value, sourceX,
  };
  slider.disabled = play.disabled = true;
  byId("clock").value = "Preview";
  byId("wave-key").hidden = byId("wave-arrival").hidden = byId("radargram").hidden = true;
  byId("metrics").textContent = `${width.toFixed(2)} × ${depth.toFixed(2)} m domain`;
  draw();
}

function plotPointer(event) {
  const rect = canvas.getBoundingClientRect();
  const sx = rect.width / canvas.width, sz = rect.height / canvas.height;
  const x = (event.clientX - rect.left) / sx;
  const z = (event.clientY - rect.top) / sz;
  return {x, z, sx, sz, distance: (x - plot.left) * domain.width / plot.width,
    depth: (z - plot.top) * domain.depth / plot.height};
}

let targetDrag;
function placeTarget(point) {
  const {tx, tz, radius, aspect, resizing, offsetX, offsetZ} = targetDrag;
  const gap = domain.clearance;
  const gridRound = value => Math.round(value * 100) / 100;
  if (resizing) {
    const maxRadius = Math.min(Number(byId("radius").max), tz - gap, domain.depth - tz - gap,
      (tx - gap) / aspect, (domain.width - tx - gap) / aspect);
    const roundedMax = Math.floor(maxRadius * 100 + 1e-8) / 100;
    if (roundedMax >= .02)
      byId("radius").value = clamp(gridRound(Math.abs(point.depth - tz)), .02, roundedMax).toFixed(2);
  } else {
    const halfWidth = aspect * radius;
    byId("tx").value = gridRound(clamp(point.distance - offsetX,
      halfWidth + gap, domain.width - halfWidth - gap)).toFixed(2);
    byId("tz").value = gridRound(clamp(point.depth - offsetZ,
      radius + gap, domain.depth - radius - gap)).toFixed(2);
  }
  previewTarget();
}

canvas.addEventListener("pointerdown", event => {
  if (run.disabled || event.button !== 0 || targetDrag) return;
  const point = plotPointer(event);
  if (point.distance < 0 || point.distance > domain.width
      || point.depth < 0 || point.depth > domain.depth) return;
  const [tx, tz, radius] = activeModel.target;
  const aspect = targetAspect(activeModel.targetKind);
  const resizing = Math.hypot((point.x - plotX(tx)) * point.sx,
    (point.z - plotZ(tz + radius)) * point.sz) <= 10;
  const inside = ((point.distance - tx) / (radius * aspect)) ** 2
    + ((point.depth - tz) / radius) ** 2 <= 1;
  targetDrag = {pointer: event.pointerId, tx, tz, radius, aspect, resizing,
    offsetX: inside ? point.distance - tx : 0, offsetZ: inside ? point.depth - tz : 0};
  canvas.setPointerCapture(event.pointerId);
  canvas.classList.add("dragging");
  if (!resizing && !inside) placeTarget(point);
});

canvas.addEventListener("pointermove", event => {
  if (targetDrag?.pointer === event.pointerId) placeTarget(plotPointer(event));
});

function finishTargetDrag(event) {
  if (targetDrag?.pointer !== event.pointerId) return;
  targetDrag = undefined;
  canvas.classList.remove("dragging");
  if (!result) status.textContent = "Target preview updated. Run a simulation or radargram to apply it.";
}

canvas.addEventListener("pointerup", finishTargetDrag);
canvas.addEventListener("pointercancel", finishTargetDrag);
canvas.addEventListener("lostpointercapture", finishTargetDrag);
targetInputs.forEach(id => byId(id).addEventListener("change", previewTarget));

byId("source-x").addEventListener("change", previewTarget);

function peakLabel(data) {
  if (data.peak === null) return "The estimated arrival window falls outside the recorded trace.";
  const [start, end] = data.peakWindow;
  const peak = `Clean peak |E|: ${data.peak.toExponential(2)} V/m at ${data.peakStation.toFixed(2)} m (window ${start.toFixed(1)}–${end.toFixed(1)} ns).`;
  if (!data.threshold) return peak;
  const relative = data.peak * 1e6 < data.threshold ? "Below" : "At or above";
  return `${peak} ${relative} the example ${data.threshold} µV/m detection threshold.`;
}

function drawComparison() {
  byId("comparison").hidden = !baseline;
  if (!baseline) return;
  const mode = Number(view.value);
  const limit = Math.max(baseline.limit, survey.limit);
  const ratio = baseline.peak > 0 && survey.peak > 0 ? 20 * Math.log10(survey.peak / baseline.peak) : null;
  byId("comparison-peak-change").textContent = ratio === null
    ? "" : `Peak amplitude change from baseline: ${ratio > 0 ? "+" : ""}${ratio.toFixed(1)} dB.`;
  const duration = Math.max(baseline.times.at(-1), survey.times.at(-1));
  const west = Math.min(baseline.positions[0], survey.positions[0]);
  const east = Math.max(baseline.positions.at(-1), survey.positions.at(-1));
  setFieldScale("compare", limit);
  for (const [data, prefix, canvasId, label] of [
    [baseline, "baseline", "baseline-plot", "Baseline"],
    [survey, "current", "comparison-plot", "Current"],
  ]) {
    byId(`${prefix}-caption`).textContent = `${label} · ${data.frequency} MHz`;
    byId(`${prefix}-peak`).textContent = peakLabel(data);
    const chart = byId(canvasId);
    const ctx = chart.getContext("2d");
    const nt = data.times.length, nx = data.positions.length;
    const area = {left: 65, top: 12, width: 425, height: 279};
    const x = value => area.left + area.width * (value - west) / (east - west);
    const extent = {...area, left: x(data.positions[0]), width: x(data.positions.at(-1)) - x(data.positions[0]),
      height: area.height * data.times.at(-1) / duration};
    ctx.clearRect(0, 0, chart.width, chart.height);
    ctx.fillStyle = "#edf3f8";
    ctx.fillRect(area.left, area.top, area.width, area.height);
    paintField(data.fields.subarray(mode * nt * nx, (mode + 1) * nt * nx), nx, nt, limit, ctx, extent);
    ctx.strokeStyle = "#7a8ea3";
    ctx.strokeRect(area.left, area.top, area.width, area.height);
    ctx.fillStyle = "#29435e";
    ctx.font = "15px system-ui";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (let t = 0, step = timeTick(duration); t <= duration; t += step) {
      ctx.fillText(t, area.left - 9, area.top + t * area.height / duration);
    }
    ctx.textAlign = "center";
    ctx.fillText(west.toFixed(1), area.left, 310);
    ctx.fillText(east.toFixed(1), area.left + area.width, 310);
    ctx.fillText("Survey position (m)", area.left + area.width / 2, 337);
    ctx.save();
    ctx.translate(17, area.top + area.height / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.fillText("Time (ns)", 0, 0);
    ctx.restore();
  }
}

byId("save-baseline").onclick = () => {
  if (!survey) return;
  baseline = survey;
  byId("clear-baseline").hidden = false;
  byId("baseline-status").textContent = `${baseline.frequency} MHz survey saved. Run another model to compare.`;
  drawComparison();
};
byId("clear-baseline").onclick = () => {
  baseline = undefined;
  byId("clear-baseline").hidden = true;
  byId("baseline-status").textContent = "Baseline cleared.";
  drawComparison();
};

function timeTick(duration) {
  const scale = 10 ** Math.floor(Math.log10(duration / 5));
  return Math.ceil(duration / (6 * scale)) * scale;
}
