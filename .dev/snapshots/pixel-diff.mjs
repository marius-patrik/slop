// Pixel diff: React screenshot vs Rune snapshot, same screen/size/state
// (issue #111). Rune PNG is 1600x1000 (800x500 @2x); downscaled to
// 800x500 for comparison. Reports exact/near pixel match rates, mean
// absolute error, and writes an amplified diff image.
// Usage: node pixel-diff.mjs [react.png] [rune.png] [diff.png]
import { createRequire } from "node:module";
const DOCK = process.env.DOCKFLOW ?? `${process.env.HOME}/workspace/dockflow`;
const require = createRequire(`${DOCK}/package.json`);
const sharp = require("sharp");
const HERE = new URL(".", import.meta.url).pathname;
const [reactPng, runePng, diffPng] = [
  process.argv[2] ?? `${HERE}react-panel-loading.png`,
  process.argv[3] ?? `${HERE}rune-panel-loading-rest.png`,
  process.argv[4] ?? `${HERE}pixel-diff-panel-loading.png`,
];
async function raw(path, w, h) {
  return sharp(path).resize(w, h).removeAlpha()
    .raw().toBuffer({ resolveWithObject: true });
}
const meta = await sharp(reactPng).metadata();
const { width: w, height: h } = meta;
const a = await raw(reactPng, w, h);
const b = await raw(runePng, w, h);
let exact = 0, near = 0, mae = 0, maxErr = 0;
const diff = Buffer.alloc(w * h * 3);
for (let i = 0; i < w * h; i++) {
  let err = 0;
  for (let c = 0; c < 3; c++) {
    const d = Math.abs(a.data[i * 3 + c] - b.data[i * 3 + c]);
    err = Math.max(err, d);
    mae += d / 3;
    diff[i * 3 + c] = Math.min(255, d * 4);
  }
  if (err === 0) exact++;
  if (err <= 8) near++;
  maxErr = Math.max(maxErr, err);
}
const total = w * h;
await sharp(diff, { raw: { width: w, height: h, channels: 3 } })
  .png().toFile(diffPng);
const pct = (n) => `${(100 * n / total).toFixed(2)}%`;
console.log(JSON.stringify({
  react: reactPng.split("/").pop(), rune: runePng.split("/").pop(),
  size: `${w}x${h}`, exactPixels: pct(exact), nearPixels_le8: pct(near),
  meanAbsError: +(mae / total).toFixed(3), maxChannelError: maxErr,
  diffImage: diffPng.split("/").pop(),
}, null, 2));
