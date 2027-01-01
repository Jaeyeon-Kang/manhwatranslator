// Finds the lines of lettering in a page (not what they say). The translation model reads well but
// places text loosely, so the browser matches its texts to these lines.
// Model: PP-OCRv3 text detection (PaddleOCR, Apache 2.0).
const fs = require('fs');
const path = require('path');

let ready = null;
function load() {
  ready ||= (async () => {
    const ort = require('onnxruntime-web/wasm');
    const dist = path.join(process.cwd(), 'node_modules/onnxruntime-web/dist');
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmBinary = fs.readFileSync(path.join(dist, 'ort-wasm-simd-threaded.wasm'));
    ort.env.wasm.wasmPaths = { mjs: `file://${path.join(dist, 'ort-wasm-simd-threaded.mjs')}` };
    const session = await ort.InferenceSession.create(fs.readFileSync(path.join(__dirname, 'text-det.onnx')));
    return { ort, session };
  })();
  ready.catch(() => { ready = null; });
  return ready;
}

// Lines at one picture size: [thickness, x1, y1, x2, y2, ...], x and thickness in 1/1000 of the width, y of the height.
async function detect({ ort, session }, img, maxSide) {
  const k = Math.min(1, maxSide / Math.max(img.width, img.height));
  const W = Math.max(32, Math.round((img.width * k) / 32) * 32);
  const H = Math.max(32, Math.round((img.height * k) / 32) * 32);
  const input = new Float32Array(3 * W * H);
  const mean = [0.406, 0.456, 0.485], std = [0.225, 0.224, 0.229]; // blue, green, red
  for (let y = 0; y < H; y++) {
    const t = Math.floor((y * img.height) / H), b = Math.max(t + 1, Math.floor(((y + 1) * img.height) / H));
    for (let x = 0; x < W; x++) {
      const l = Math.floor((x * img.width) / W), r = Math.max(l + 1, Math.floor(((x + 1) * img.width) / W));
      const sum = [0, 0, 0];
      for (let Y = t; Y < b; Y++) for (let X = l; X < r; X++) for (let c = 0; c < 3; c++) sum[c] += img.data[(Y * img.width + X) * 4 + 2 - c];
      for (let c = 0; c < 3; c++) input[c * W * H + y * W + x] = (sum[c] / ((b - t) * (r - l)) / 255 - mean[c]) / std[c];
    }
  }
  const out = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, H, W]) });
  const score = out[session.outputNames[0]].data;

  const lines = [];
  const seen = new Uint8Array(W * H);
  const stack = [];
  for (let s = 0; s < seen.length; s++) {
    if (seen[s] || score[s] < 0.3) continue;
    const points = [];
    seen[s] = 1;
    stack.push(s);
    while (stack.length) {
      const i = stack.pop();
      points.push(i);
      const X = i % W;
      for (const j of [X ? i - 1 : -1, X < W - 1 ? i + 1 : -1, i - W, i + W]) {
        if (j >= 0 && j < seen.length && !seen[j] && score[j] >= 0.3) { seen[j] = 1; stack.push(j); }
      }
    }
    const n = points.length;
    if (n < 12 || points.reduce((sum, i) => sum + score[i], 0) / n < 0.5) continue;
    // Main direction of the area, then its length and thickness along that.
    let mx = 0, my = 0, xx = 0, yy = 0, xy = 0;
    for (const i of points) { mx += i % W; my += Math.floor(i / W); }
    mx /= n; my /= n;
    for (const i of points) { const dx = (i % W) - mx, dy = Math.floor(i / W) - my; xx += dx * dx; yy += dy * dy; xy += dx * dy; }
    const angle = Math.atan2(2 * xy, xx - yy) / 2;
    const ux = Math.cos(angle), uy = Math.sin(angle);
    let from = 0, to = 0;
    const at = points.map((i) => {
      const dx = (i % W) - mx, dy = Math.floor(i / W) - my;
      const along = dx * ux + dy * uy;
      from = Math.min(from, along); to = Math.max(to, along);
      return [along, dy * ux - dx * uy];
    });
    const length = to - from + 1, thick = n / length;
    // Lines in a photographed book are bowed: follow them in steps.
    const steps = Math.min(8, Math.max(1, Math.round(length / (thick * 8))));
    const parts = Array.from({ length: steps }, () => ({ n: 0, sum: 0, low: Infinity, high: -Infinity }));
    for (const [along, side] of at) {
      const c = parts[Math.min(steps - 1, Math.floor(((along - from) / length) * steps))];
      c.n++; c.sum += side; c.low = Math.min(c.low, side); c.high = Math.max(c.high, side);
    }
    if (parts.some((c) => !c.n) || n < parts.reduce((sum, c) => sum + c.high - c.low + 1, 0) * (length / steps) * 0.4) continue; // several lines run together
    const grow = (n * 1.6) / (2 * (length + thick)); // the model marks only the core of a line
    const spots = parts.map((c, i) => [from + ((i + 0.5) * length) / steps, c.sum / c.n]);
    const line = [((thick + grow * 2) / W) * 1000];
    for (const [along, side] of [[from - grow, spots[0][1]], ...spots.slice(1, -1), [to + grow, spots[steps - 1][1]]]) {
      line.push(((mx + 0.5 + ux * along - uy * side) / W) * 1000, ((my + 0.5 + uy * along + ux * side) / H) * 1000);
    }
    lines.push(line.map((v) => Math.round(v * 10) / 10));
  }
  return lines;
}

// Two sizes: small letters need the large one, large letters are seen better in the small one.
// Returns null when it fails: the page is then drawn from the translation model's boxes alone.
async function findLines(base64Data) {
  try {
    const started = Date.now();
    const img = require('jpeg-js').decode(Buffer.from(base64Data, 'base64'), { useTArray: true, maxMemoryUsageInMB: 256 });
    const model = await load();
    const lines = [await detect(model, img, 1280), await detect(model, img, 800)];
    console.log('lines', lines[0].length, lines[1].length, Date.now() - started, 'ms');
    return lines;
  } catch (err) {
    console.error('lines', String(err.message || err));
    return null;
  }
}

module.exports = { findLines };
