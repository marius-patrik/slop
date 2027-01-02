// Pixel diff: React screenshot vs Rune snapshot, same screen/size/state
// (issue #111). Rune PNG is 1600x1000 (800x500 @2x); downscaled to
// 800x500 for comparison. Reports exact/near pixel match rates, mean
// absolute error, and writes an amplified diff image.
// Usage: node pixel-diff.mjs [react.png] [rune.png] [diff.png]
// Geometry mode (Patrik 2027-01-02, geometry-driven convergence):
//   node pixel-diff.mjs geometry [react-geometry.json] [rune-shell.json]
//   [shell.tree.json]
// React boxes (headless Chrome, same-state) vs converted Rune boxes
// (snap JSON tree beside rune-shell.png), matched by tree identity
// (normalized text/slot/aria + occurrence), deltas clustered by
// cause. Pixel % is a summary; this table is the work list. Each
// iteration re-measures: matched count, mean/max |dx,dy,dw,dh|,
// missing/extra identities, cluster counts.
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

// ---- geometry mode ----
if (process.argv[2] === "geometry") {
  const { readFileSync } = await import("node:fs");
  const reactPath = process.argv[3] ?? `${HERE}react-geometry.json`;
  const runePath = process.argv[4] ?? `${HERE}rune-shell.json`;
  const treePath = process.argv[5] ?? `${HERE}shell.tree.json`;
  const react = JSON.parse(readFileSync(reactPath, "utf8"));
  const norm = (t) => String(t ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  // Converted boxes: walk any JSON tree, collect nodes carrying a
  // rect (x/y/w/h, rect:[x,y,w,h], bounds{...}) plus identity text.
  const boxesOf = (root) => {
    const out = [];
    const walk = (n) => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) { n.forEach(walk); return; }
      const r = Array.isArray(n.rect) ? n.rect
        : Array.isArray(n.r) ? n.r : null;
      const b = n.bounds ?? n.box ?? null;
      const x = n.x ?? r?.[0] ?? b?.x, y = n.y ?? r?.[1] ?? b?.y;
      const w = n.w ?? n.width ?? r?.[2] ?? b?.w ?? b?.width;
      const h = n.h ?? n.height ?? r?.[3] ?? b?.h ?? b?.height;
      const text = norm(n.text ?? n.label ?? n.name ?? n.aria ?? "");
      if ([x, y, w, h].every((v) => typeof v === "number") && text)
        out.push({ text, x, y, w, h, kind: n.kind ?? n.tag ?? "" });
      for (const v of Object.values(n)) walk(v);
    };
    walk(root);
    return out;
  };
  let runeBoxes = [];
  try { runeBoxes = boxesOf(JSON.parse(readFileSync(runePath, "utf8"))); }
  catch { /* snap JSON absent: identity-only diff from tree below */ }
  // Identity presence from converted tree (works without Rune boxes):
  // texts + icon count, so missing menubar/profile/icon clusters are
  // measured even before a desktop Rune snap lands.
  const treeTexts = new Map(); let treeIcons = 0, treeNodes = 0;
  try {
    const walk = (n) => {
      if (!n || typeof n !== "object") return;
      treeNodes++;
      if (n.kind === "icon") treeIcons++;
      const t = norm(n.text);
      if (t) treeTexts.set(t, (treeTexts.get(t) ?? 0) + 1);
      (n.children ?? []).forEach(walk);
    };
    walk(JSON.parse(readFileSync(treePath, "utf8")));
  } catch { /* tree absent */ }
  const keyed = (boxes) => {
    const seen = new Map(), out = new Map();
    for (const b of boxes) {
      const k = norm(b.text ?? b.aria ?? b.slot);
      if (!k) continue;
      const i = seen.get(k) ?? 0; seen.set(k, i + 1);
      out.set(`${k}#${i}`, b);
    }
    return out;
  };
  const R = keyed(react.boxes ?? []), C = keyed(runeBoxes);
  const rows = [], missing = [], extra = [];
  for (const [k, r] of R) {
    const c = C.get(k);
    if (!c) { missing.push(k); continue; }
    rows.push({ k, dx: c.x - r.x, dy: c.y - r.y,
      dw: c.w - r.w, dh: c.h - r.h });
  }
  for (const k of C.keys()) if (!R.has(k)) extra.push(k);
  const stat = (f) => rows.length
    ? { mean: +(rows.reduce((a, r) => a + Math.abs(f(r)), 0)
        / rows.length).toFixed(2),
        max: +Math.max(...rows.map((r) => Math.abs(f(r)))).toFixed(2) }
    : null;
  // Cluster by cause from delta shape + identity presence.
  const cluster = (r) => Math.abs(r.dw) > 40 && Math.abs(r.dh) <= 4
    ? "flex/width" : Math.abs(r.dh) > 20 ? "height/line-height"
    : Math.abs(r.dx) > 40 ? "responsive/position"
    : Math.abs(r.dy) > 40 ? "flow/order" : "small";
  const clusters = {};
  for (const r of rows) clusters[cluster(r)] =
    (clusters[cluster(r)] ?? 0) + 1;
  const reactTexts = new Map();
  for (const b of react.boxes ?? []) {
    const t = norm(b.text); if (t)
      reactTexts.set(t, (reactTexts.get(t) ?? 0) + 1);
  }
  const missingTexts = [...reactTexts.keys()]
    .filter((t) => !treeTexts.has(t));
  console.log(JSON.stringify({
    reactBoxes: R.size, runeBoxes: C.size, matched: rows.length,
    missing: missing.length, extra: extra.length,
    delta: { dx: stat((r) => r.dx), dy: stat((r) => r.dy),
      dw: stat((r) => r.dw), dh: stat((r) => r.dh) },
    clusters,
    worst: rows.sort((a, b) =>
      Math.abs(b.dx) + Math.abs(b.dy) + Math.abs(b.dw) + Math.abs(b.dh)
      - Math.abs(a.dx) - Math.abs(a.dy) - Math.abs(a.dw)
      - Math.abs(a.dh)).slice(0, 15),
    tree: { nodes: treeNodes, icons: treeIcons,
      texts: treeTexts.size, missingTexts: missingTexts.slice(0, 40),
      missingTextCount: missingTexts.length },
  }, null, 2));
  process.exit(0);
}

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
