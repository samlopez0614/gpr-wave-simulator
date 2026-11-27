const byId = id => document.getElementById(id);
const canvas = byId("plot");
const context = canvas.getContext("2d");
const pixels = document.createElement("canvas");
const layers = byId("layers");
const slider = byId("frame");
const play = byId("play");
const status = byId("status");
const run = byId("run");
const plot = {left: 86, top: 18, width: 774, height: 492};

const defaults = {frequency: 250, layers: [[0, 6, .002], [1.2, 12, .01], [2.5, 9, .004]],
  target: [3.6, 1.9, .25, 8, .001]};
let result;
let activeModel = defaults;
let timer;
let worker;

function addLayer([depth, epsilon, conductivity], base = false) {
  const row = document.createElement("div");
  row.className = "layer";
  for (const [label, value, min, max] of [
    ["Layer top (m)", depth, 0, 4.78],
    ["Layer relative permittivity", epsilon, 1, 40],
    ["Layer conductivity (S/m)", conductivity, 0, .1],
  ]) {
    const input = document.createElement("input");
    Object.assign(input, {type: "number", value, min, max, step: "any", required: true});
    input.setAttribute("aria-label", label);
    input.readOnly = base && label === "Layer top (m)";
    row.append(input);
  }
  if (!base) {
    const button = document.createElement("button");
    Object.assign(button, {type: "button", className: "remove", textContent: "×"});
    button.setAttribute("aria-label", "Remove layer");
    button.onclick = () => { row.remove(); byId("add-layer").disabled = false; };
    row.append(button);
  }
  layers.append(row);
  byId("add-layer").disabled = layers.children.length >= 8;
}
defaults.layers.forEach((row, index) => addLayer(row, index === 0));
byId("add-layer").onclick = () => {
  const last = layers.lastElementChild.querySelector("input").valueAsNumber;
  addLayer([Math.min(4.78, (last || 0) + 0.5), 6, .002]);
  layers.lastElementChild.querySelector("input").focus();
};

function paintField(field, nx, nz, limit) {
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
  context.drawImage(pixels, plot.left, plot.top, plot.width, plot.height);
}

function draw(index = 0) {
  const x = meters => plot.left + meters * plot.width / 7.2;
  const z = meters => plot.top + meters * plot.height / 4.8;
  context.clearRect(0, 0, canvas.width, canvas.height);
  if (result) {
    const {nx, nz, limit, times} = result;
    const count = nx * nz;
    paintField(result.fields.subarray(index * count, (index + 1) * count), nx, nz, limit);
    byId("clock").value = `${times[index].toFixed(2)} ns`;
  } else {
    const soils = ["#f3f5f7", "#e5eef2", "#d8e8eb"];
    activeModel.layers.forEach(([depth], i) => {
      const bottom = activeModel.layers[i + 1]?.[0] ?? 4.8;
      context.fillStyle = soils[i % soils.length];
      context.fillRect(x(0), z(depth), plot.width, z(bottom) - z(depth));
    });
  }

  context.save();
  context.beginPath();
  context.rect(plot.left, plot.top, plot.width, plot.height);
  context.clip();
  context.strokeStyle = "#445970";
  context.setLineDash([7, 5]);
  for (const [depth] of activeModel.layers.slice(1)) {
    context.beginPath();
    context.moveTo(x(0), z(depth));
    context.lineTo(x(7.2), z(depth));
    context.stroke();
  }
  context.setLineDash([]);
  const [tx, tz, radius] = activeModel.target;
  context.beginPath();
  context.ellipse(x(tx), z(tz), radius * plot.width / 7.2, radius * plot.height / 4.8, 0, 0, 2 * Math.PI);
  context.stroke();
  context.fillStyle = "#132c48";
  context.font = "21px system-ui";
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText("★", x(result?.sourceX ?? tx), z(result?.sourceZ ?? .4));
  context.restore();

  context.strokeStyle = "#7a8ea3";
  context.strokeRect(plot.left, plot.top, plot.width, plot.height);
  context.fillStyle = "#29435e";
  context.textAlign = "center";
  context.font = "17px system-ui";
  for (let mark = 0; mark <= 7; mark++) context.fillText(mark, x(mark), z(4.8) + 23);
  context.fillText("Distance (m)", x(3.6), z(4.8) + 49);
  context.textAlign = "right";
  context.textBaseline = "middle";
  for (let mark = 0; mark <= 4; mark++) context.fillText(mark, plot.left - 12, z(mark));
  context.save();
  context.translate(22, z(2.4));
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
  run.disabled = false;
  worker?.terminate();
  worker = undefined;
}

function start(model) {
  pause();
  run.disabled = true;
  status.textContent = "Preparing simulation…";
  if (!worker) worker = new Worker(new URL("./worker.js", import.meta.url), {type: "module"});
  worker.onerror = event => failure(event.message || "The Python worker could not load.");
  worker.onmessage = ({data}) => {
    if (data.error) { failure(data.error); return; }
    if (data.status) { status.textContent = data.status; return; }
    result = {...data.metadata, fields: new Float32Array(data.buffer)};
    activeModel = model;
    slider.max = result.times.length - 1;
    slider.value = result.times.findIndex(time => time >= 22);
    slider.disabled = false;
    play.disabled = false;
    byId("scale").textContent = `±${result.limit.toExponential(2)} V/m`;
    byId("metrics").textContent = `7.2 × 4.8 m domain · 0.02 m grid · ${result.times.length} frames`;
    status.textContent = `Computed in ${data.seconds.toFixed(2)} s.`;
    run.disabled = false;
    draw(slider.valueAsNumber);
  };
  worker.postMessage(model);
}

byId("model").onsubmit = event => {
  event.preventDefault();
  const rows = [...layers.children].map(row => [...row.querySelectorAll("input")].map(input => input.valueAsNumber));
  if (rows.some(([depth], i) => i > 0 && depth <= rows[i - 1][0])) {
    status.textContent = "Layer tops must increase with depth.";
    return;
  }
  const target = ["tx", "tz", "radius", "teps", "tsigma"].map(id => byId(id).valueAsNumber);
  const [tx, tz, radius] = target;
  if (tx - radius <= 0 || tx + radius >= 7.2 || tz - radius <= 0 || tz + radius >= 4.8) {
    status.textContent = "Keep the entire target inside the model domain.";
    return;
  }
  start({frequency: byId("frequency").valueAsNumber, layers: rows, target});
};
draw();
