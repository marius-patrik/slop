// Corpus differential report: status summary, toolchain honesty,
// refusal breakdown ranked by leverage, skipped-by-missing-tool,
// failures, slowest entries.
//
// Usage: bun .dev/scripts/corpus-report.ts [--json] [--to rust,go] [--core]
//        [--case add-clamp-sum,fib-classify-interp] [--tag try,class]
//        [--concurrency 4] [--timeout-ms 30000] [--shard 0/4] [--top 25]
// Exit: 0 no failures · 3 mismatch/compile-failed/run-failed present
//       2 usage error. Refused/skipped never fail the run — they are
//       reported, ranked, and named, not hidden and not green.
// src/index, not langs/index: kotlin/swift presets register through
// index's side-effect imports; langs/index alone leaves them phantom
// (spec exists, translator unknown -> 10 fake crash-refusals).
import "../../packages/kernel/src/index";
import { CORE_TARGETS, CORPUS, analyzeCorpus, runCorpus } from "../../packages/kernel/src/corpus";

// ---------------------------------------------------------------------------
// Perf comparison mode: bun scripts/corpus-report.ts --perf [--skip-conversion]
// Original DockFlow (Bun/React/Chrome, read-only) vs converted Rust:
// build time, compiled size, RAM, execution speed, latency.
// Bench sources are embedded here (no new files rule) and extracted to
// scratch at run time; results are recorded in .agents/PLAN.md.
const PERF_FILES: Record<string, string> = {
  "original.mjs": "// Original DockFlow benchmarks (read-only): bundle real components with\n// DockFlow's own esbuild + React, render loops, sizes, build times.\n// Usage: bun original.mjs <scratchDir>   (also runs under node)\nimport { createRequire } from \"node:module\";\nimport { mkdirSync, writeFileSync } from \"node:fs\";\nimport { join } from \"node:path\";\n\nconst DOCK = process.env.DOCKFLOW ?? `${process.env.HOME}/workspace/dockflow`;\nconst SCRATCH = process.argv[2];\nmkdirSync(SCRATCH, { recursive: true });\nconst require = createRequire(`${DOCK}/package.json`);\nconst esbuild = require(\"esbuild\");\n\nconst stubI18n = {\n  name: \"stub-i18n\",\n  setup(b) {\n    b.onResolve({ filter: /^react-i18next$/ }, () => ({ path: \"i18n\", namespace: \"stub\" }));\n    b.onLoad({ filter: /.*/, namespace: \"stub\" }, () => ({\n      contents: `export const useTranslation = () => ({ t: (k, o) =>\n        (o && o.defaultValue) || k, i18n: { language: \"en\" } });\n        export const Trans = (p) => p.children ?? null;\n        export const I18nextProvider = (p) => p.children;\n        export const initReactI18next = { type: \"3rdParty\", init() {} };\n        export default {};`,\n      loader: \"js\",\n    }));\n  },\n};\nconst alias = {\n  \"@\": `${DOCK}/packages/client/src`,\n  \"@dockflow/lib\": `${DOCK}/packages/lib/src`,\n};\nconst stats = (xs) => {\n  const s = [...xs].sort((a, b) => a - b);\n  return { n: xs.length, median: s[Math.floor(s.length / 2)],\n    p95: s[Math.min(s.length - 1, Math.floor(s.length * 0.95))],\n    min: s[0], max: s[s.length - 1] };\n};\n\n// --- Build: browser bundle (ReactDOM client) + node bundle (SSR) ---\nconst browserEntry = `\nimport React from \"react\";\nimport { createRoot } from \"react-dom/client\";\nimport { PanelLoading } from \"${DOCK}/packages/client/src/components/panel-loading.tsx\";\nimport { ErrorDetails } from \"${DOCK}/packages/client/src/components/PanelStates-error-details.tsx\";\nconst root = createRoot(document.getElementById(\"root\"));\nroot.render(React.createElement(\"div\", null,\n  React.createElement(PanelLoading, { stage: \"Converting pages 3 of 12\", onCancel: () => {} }),\n  React.createElement(ErrorDetails, { title: \"Boom\", message: \"something failed\" })));\nwindow.__ready = true;`;\nasync function build(entry, platform, format, minify) {\n  const t0 = performance.now();\n  const r = await esbuild.build({\n    stdin: { contents: entry, resolveDir: DOCK, loader: \"tsx\" },\n    bundle: true, platform, format, write: false, jsx: \"automatic\",\n    alias, plugins: [stubI18n], minify, logLevel: \"silent\",\n    define: { \"process.env.NODE_ENV\": '\"production\"' },\n  });\n  return { ms: performance.now() - t0, bytes: r.outputFiles[0].contents.length,\n    text: r.outputFiles[0].text };\n}\nconst buildTimes = [], buildTimesMin = [];\nlet browser, browserMin;\nfor (let i = 0; i < 5; i++) {\n  browser = await build(browserEntry, \"browser\", \"iife\", false);\n  buildTimes.push(browser.ms);\n  browserMin = await build(browserEntry, \"browser\", \"iife\", true);\n  buildTimesMin.push(browserMin.ms);\n}\nwriteFileSync(join(SCRATCH, \"original-app.js\"), browserMin.text);\nwriteFileSync(join(SCRATCH, \"original.html\"),\n  `<!doctype html><html class=\"dark\" style=\"font-size:14px\"><head><meta charset=\"utf-8\"></head>\n<body><div id=\"root\"></div><script src=\"original-app.js\"></script></body></html>`);\n\nconst nodeEntry = `\nimport React from \"react\";\nimport { renderToString } from \"react-dom/server\";\nimport { PanelLoading } from \"${DOCK}/packages/client/src/components/panel-loading.tsx\";\nimport { ErrorDetails } from \"${DOCK}/packages/client/src/components/PanelStates-error-details.tsx\";\nimport { backoffSeconds } from \"${DOCK}/.dev/scripts/backoff-seconds.ts\";\nexport { React, renderToString, PanelLoading, ErrorDetails, backoffSeconds };`;\nconst nodeBundle = await build(nodeEntry, \"node\", \"cjs\", true);\nwriteFileSync(join(SCRATCH, \"original-node.cjs\"), nodeBundle.text);\n\n// --- Render loops (SSR renderToString, production React) ---\nconst mod = require(join(SCRATCH, \"original-node.cjs\"));\nconst { React, renderToString, PanelLoading, ErrorDetails, backoffSeconds } = mod;\nfunction loop(label, iters, batches, fn) {\n  for (let i = 0; i < 50; i++) fn(i); // warmup\n  const per = [];\n  let sink = 0;\n  for (let b = 0; b < batches; b++) {\n    const t0 = performance.now();\n    for (let i = 0; i < iters; i++) sink += fn(i);\n    per.push((performance.now() - t0) / iters * 1000); // us/iter\n  }\n  return { label, iters, batches, usPerIter: stats(per), sink };\n}\nconst panel = React.createElement(PanelLoading,\n  { stage: \"Converting pages 3 of 12\", onCancel: () => {} });\nconst err = React.createElement(ErrorDetails, { title: \"Boom\", message: \"something failed\" });\nconst renders = [\n  loop(\"panelLoadingRenderToString\", 500, 10, () => renderToString(panel).length),\n  loop(\"errorDetailsRenderToString\", 500, 10, () => renderToString(err).length),\n  loop(\"backoffSeconds\", 200000, 10, (i) => backoffSeconds(i % 20)),\n  loop(\"jsonRoundTrip1k\", 2000, 10, () => {\n    const o = { items: Array.from({ length: 50 }, (_, i) => ({ id: i, name: \"f\" + i, size: i * 7 })) };\n    return JSON.parse(JSON.stringify(o)).items.length;\n  }),\n];\nconst rssKb = process.resourceUsage().maxrss;\nconsole.log(JSON.stringify({\n  runtime: typeof Bun !== \"undefined\" ? `bun ${Bun.version}` : `node ${process.version}`,\n  browserBundleBytes: browser.bytes, browserBundleMinBytes: browserMin.bytes,\n  nodeBundleMinBytes: nodeBundle.bytes,\n  buildBrowserMs: stats(buildTimes), buildBrowserMinMs: stats(buildTimesMin),\n  renders, peakRssKb: rssKb,\n}, null, 2));\n",
  "converted-bench.rs": "// Converted-side benchmarks. Copied by run.py into the generated proof\n// crate as src/bin/bench.rs (real converted PanelLoading/ErrorDetails).\n// Usage: bench [--once]\nuse std::time::Instant;\nuse wf2_proof::components::packages::client::src::components::{\n    panel_loading::PanelLoading, panel_states_error_details::ErrorDetails,\n};\nuse wf2_proof::support::*;\n\nfn stats(mut xs: Vec<f64>) -> String {\n    xs.sort_by(|a, b| a.partial_cmp(b).unwrap());\n    let n = xs.len();\n    format!(\n        \"{{\\\"n\\\":{},\\\"median\\\":{:.3},\\\"p95\\\":{:.3},\\\"min\\\":{:.3},\\\"max\\\":{:.3}}}\",\n        n,\n        xs[n / 2],\n        xs[((n as f64 * 0.95) as usize).min(n - 1)],\n        xs[0],\n        xs[n - 1]\n    )\n}\n\nfn loop_bench(label: &str, iters: usize, batches: usize, mut f: impl FnMut(usize) -> usize) -> String {\n    let mut sink = 0usize;\n    for i in 0..50 {\n        sink += f(i);\n    }\n    let mut per = Vec::new();\n    for _ in 0..batches {\n        let t0 = Instant::now();\n        for i in 0..iters {\n            sink += f(i);\n        }\n        per.push(t0.elapsed().as_secs_f64() * 1e6 / iters as f64);\n    }\n    format!(\n        \"{{\\\"label\\\":\\\"{}\\\",\\\"iters\\\":{},\\\"batches\\\":{},\\\"usPerIter\\\":{},\\\"sink\\\":{}}}\",\n        label,\n        iters,\n        batches,\n        stats(per),\n        sink\n    )\n}\n\nfn make_loading() -> PanelLoading {\n    let mut loading = PanelLoading::new(Value::obj(vec![\n        (\"stage\", Value::s(\"Converting pages 3 of 12\")),\n        (\"onCancel\", Value::func(|_| Value::Undefined)),\n    ]));\n    loading.state.lock().unwrap()[1] = Value::Bool(true);\n    loading\n}\n\nfn main() {\n    if std::env::args().any(|a| a == \"--once\") {\n        let mut loading = make_loading();\n        let tree = loading.render();\n        println!(\"nodes:{}\", tree.children.len());\n        return;\n    }\n    let mut out = Vec::new();\n    // Render: same component instance re-rendered (React side re-renders\n    // same element via renderToString; both exclude mount/paint).\n    let mut loading = make_loading();\n    out.push(loop_bench(\"panelLoadingRender\", 500, 10, |_| {\n        loading.render().children.len()\n    }));\n    let tree = loading.render();\n    out.push(loop_bench(\"panelLoadingTreeJson\", 500, 10, |_| {\n        serde_json::to_string(&tree).unwrap().len()\n    }));\n    out.push(loop_bench(\"panelLoadingTuiSnapshot80x24\", 200, 10, |_| {\n        surface_tui::snapshot_text(&tree, 80, 24, &surface_tui::TuiState::default()).len()\n    }));\n    let mut details = ErrorDetails::new(Value::obj(vec![\n        (\"title\", Value::s(\"Boom\")),\n        (\"message\", Value::s(\"something failed\")),\n    ]));\n    out.push(loop_bench(\"errorDetailsRender\", 500, 10, |_| {\n        details.render().children.len()\n    }));\n    // Interaction: dispatch handler -> state change -> re-render.\n    let handlers = details.handler_ids();\n    out.push(loop_bench(\"errorDetailsDispatchRender\", 200, 10, |_| {\n        details.dispatch(handlers[0], Value::obj(vec![]));\n        details.render().children.len()\n    }));\n    out.push(loop_bench(\"jsonRoundTrip1k\", 2000, 10, |_| {\n        let items: Vec<serde_json::Value> = (0..50)\n            .map(|i| serde_json::json!({\"id\": i, \"name\": format!(\"f{i}\"), \"size\": i * 7}))\n            .collect();\n        let s = serde_json::to_string(&serde_json::json!({\"items\": items})).unwrap();\n        serde_json::from_str::<serde_json::Value>(&s).unwrap()[\"items\"]\n            .as_array()\n            .unwrap()\n            .len()\n    }));\n    let rss_kb = std::fs::read_to_string(\"/proc/self/status\")\n        .ok()\n        .and_then(|s| {\n            s.lines()\n                .find(|l| l.starts_with(\"VmHWM:\"))\n                .and_then(|l| l.split_whitespace().nth(1).map(|v| v.to_string()))\n        })\n        .unwrap_or_else(|| \"0\".into());\n    println!(\n        \"{{\\\"renders\\\":[{}],\\\"peakRssKb\\\":{}}}\",\n        out.join(\",\"),\n        rss_kb\n    );\n}\n",
  "run.py": "#!/usr/bin/env python3\n\"\"\"Perf comparison: original DockFlow (Bun/React/Chrome) vs converted Rust.\n\nSame machine, sequential steps, repetitions with median/p95, peak child\nRSS via wait4 rusage. DockFlow is read-only: all outputs go to scratch.\nUsage: python3 docs/perf/scripts/run.py [--skip-conversion]\nWrites perf-results.json in scratch; numbers land in .agents/PLAN.md.\n\"\"\"\nimport json, os, resource, shutil, statistics, subprocess, sys, time\nfrom pathlib import Path\n\nREPO = Path(os.environ.get(\"SLOP_REPO\", Path.cwd()))\nSCRATCH = Path(os.environ.get(\"PERF_SCRATCH\", Path.home() / \"workspace/tmp-work/perf-scratch\"))\nDOCK = Path(os.environ.get(\"DOCKFLOW\", Path.home() / \"workspace/dockflow\"))\nENV = {**os.environ, \"PATH\": f\"{Path.home()}/.cargo/bin:{os.environ['PATH']}\",\n       \"CARGO_BUILD_JOBS\": \"2\"}\nRESULTS = {\"machine\": {}, \"steps\": {}}\n\n\ndef stats(xs):\n    xs = sorted(xs)\n    return {\"n\": len(xs), \"median\": statistics.median(xs),\n            \"p95\": xs[min(len(xs) - 1, int(len(xs) * 0.95))],\n            \"min\": xs[0], \"max\": xs[-1]}\n\n\ndef run(cmd, cwd=None, timeout=900, env=None):\n    \"\"\"Run once; return wall ms, peak child RSS MB, rc, stdout tail.\"\"\"\n    t0 = time.perf_counter()\n    p = subprocess.run(cmd, cwd=cwd, timeout=timeout, env=env or ENV,\n                       capture_output=True, text=True)\n    wall = (time.perf_counter() - t0) * 1000\n    rss_mb = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss / 1024\n    return {\"wallMs\": wall, \"peakChildRssMbCumulative\": rss_mb,\n            \"rc\": p.returncode, \"stdoutTail\": p.stdout[-2000:],\n            \"stderrTail\": p.stderr[-2000:]}\n\n\ndef repeat(label, cmd, n, cwd=None, timeout=300, env=None):\n    walls, last = [], None\n    for _ in range(n):\n        last = run(cmd, cwd=cwd, timeout=timeout, env=env)\n        walls.append(last[\"wallMs\"])\n    out = {\"wallMs\": stats(walls), \"rc\": last[\"rc\"],\n           \"peakChildRssMbCumulative\": last[\"peakChildRssMbCumulative\"]}\n    RESULTS[\"steps\"][label] = out\n    print(label, out, flush=True)\n    return out\n\n\ndef du(path):\n    total = 0\n    for root, _, files in os.walk(path):\n        for f in files:\n            try:\n                total += os.path.getsize(os.path.join(root, f))\n            except OSError:\n                pass\n    return total\n\n\ndef main():\n    SCRATCH.mkdir(parents=True, exist_ok=True)\n    RESULTS[\"machine\"] = {\n        \"loadavgStart\": os.getloadavg(), \"cpus\": os.cpu_count(),\n        \"date\": time.strftime(\"%Y-%m-%dT%H:%M:%S%z\"),\n        \"bun\": subprocess.run([\"bun\", \"--version\"], capture_output=True, text=True).stdout.strip(),\n        \"node\": subprocess.run([\"node\", \"--version\"], capture_output=True, text=True).stdout.strip(),\n        \"cargo\": subprocess.run([\"cargo\", \"--version\"], capture_output=True, text=True, env=ENV).stdout.strip(),\n    }\n\n    # 1. Original: bundle + render loops under Bun and Node.\n    for rt in [\"bun\", \"node\"]:\n        r = run([rt, str(SCRATCH / \"original.mjs\"), str(SCRATCH)], timeout=300)\n        RESULTS[\"steps\"][f\"original-{rt}\"] = json.loads(r[\"stdoutTail\"]) if r[\"rc\"] == 0 else r\n        print(f\"original-{rt} rc={r['rc']}\", flush=True)\n\n    # 2. Cold starts: bun/node one SSR render process; chrome page load.\n    one = SCRATCH / \"one-render.cjs\"\n    one.write_text(\n        \"const m=require('./original-node.cjs');\"\n        \"console.log(m.renderToString(m.React.createElement(m.PanelLoading,\"\n        \"{stage:'x',onCancel:()=>{}})).length)\")\n    repeat(\"cold-bun-one-render\", [\"bun\", str(one)], 10)\n    repeat(\"cold-node-one-render\", [\"node\", str(one)], 10)\n    repeat(\"cold-bun-empty\", [\"bun\", \"-e\", \"\"], 10)\n    chrome = None\n    cache = Path.home() / \".cache/ms-playwright\"\n    if cache.exists():\n        for d in sorted(cache.iterdir()):\n            p = d / \"chrome-headless-shell-linux64/chrome-headless-shell\"\n            if p.exists():\n                chrome = str(p)\n    if chrome:\n        repeat(\"cold-chrome-panel-page\",\n               [chrome, \"--no-sandbox\", \"--disable-gpu\", \"--dump-dom\",\n                f\"file://{SCRATCH}/original.html\"], 5, timeout=120)\n\n    # 3. Converted proof crate: generate, bench bin, release build.\n    proof = SCRATCH / \"proof\"\n    r = run([\"bun\", \"src/convert/aot-components/proof.ts\", str(proof)],\n            cwd=REPO, timeout=600)\n    RESULTS[\"steps\"][\"proof-generate\"] = {\"wallMs\": r[\"wallMs\"], \"rc\": r[\"rc\"],\n                                          \"stderrTail\": r[\"stderrTail\"]}\n    print(\"proof-generate\", r[\"rc\"], r[\"wallMs\"], flush=True)\n    (proof / \"src/bin\").mkdir(exist_ok=True)\n    shutil.copy(SCRATCH / \"converted-bench.rs\", proof / \"src/bin/bench.rs\")\n    target = SCRATCH / \"proof-target\"\n    # Clean-build measurement only when PERF_CLEAN=1 (release build of the\n    # proof crate took ~17 min under parallel load; reuse cache otherwise).\n    if os.environ.get(\"PERF_CLEAN\") and target.exists():\n        shutil.rmtree(target)\n    benv = {**ENV, \"CARGO_TARGET_DIR\": str(target)}\n    r = run([\"cargo\", \"build\", \"--release\", \"--offline\", \"--bin\", \"bench\"],\n            cwd=proof, timeout=1200, env=benv)\n    RESULTS[\"steps\"][\"converted-proof-build-clean\"] = {\n        \"wallMs\": r[\"wallMs\"], \"rc\": r[\"rc\"],\n        \"peakChildRssMbCumulative\": r[\"peakChildRssMbCumulative\"],\n        \"stderrTail\": r[\"stderrTail\"]}\n    print(\"converted-proof-build-clean\", r[\"rc\"], r[\"wallMs\"], flush=True)\n    bench = target / \"release/bench\"\n    if bench.exists():\n        (proof / \"src/bin/bench.rs\").touch()\n        r = run([\"cargo\", \"build\", \"--release\", \"--offline\", \"--bin\", \"bench\"],\n                cwd=proof, timeout=600, env=benv)\n        RESULTS[\"steps\"][\"converted-proof-build-incremental\"] = {\n            \"wallMs\": r[\"wallMs\"], \"rc\": r[\"rc\"]}\n        stripped = SCRATCH / \"bench-stripped\"\n        shutil.copy(bench, stripped)\n        subprocess.run([\"strip\", str(stripped)])\n        RESULTS[\"steps\"][\"converted-proof-size\"] = {\n            \"bytes\": bench.stat().st_size, \"strippedBytes\": stripped.stat().st_size}\n        for i in range(3):\n            r = run([str(bench)], timeout=300)\n            if r[\"rc\"] == 0:\n                RESULTS[\"steps\"][f\"converted-bench-{i}\"] = json.loads(r[\"stdoutTail\"])\n        repeat(\"cold-converted-bench-once\", [str(bench), \"--once\"], 20)\n\n    # 4. Clap CLI proof: build + dispatch latency (stub dispatch, labelled).\n    clap = REPO / \"src/convert/server/clap/proof\"\n    ctarget = SCRATCH / \"clap-target\"\n    cenv = {**ENV, \"CARGO_TARGET_DIR\": str(ctarget)}\n    r = run([\"cargo\", \"build\", \"--release\", \"--offline\"], cwd=clap, timeout=900, env=cenv)\n    RESULTS[\"steps\"][\"clap-build\"] = {\"wallMs\": r[\"wallMs\"], \"rc\": r[\"rc\"],\n                                      \"stderrTail\": r[\"stderrTail\"]}\n    cbin = ctarget / \"release/clap-proof\"\n    if cbin.exists():\n        RESULTS[\"steps\"][\"clap-size\"] = {\"bytes\": cbin.stat().st_size,\n                                         \"registryFixtureBytes\": (clap / \"data.json\").stat().st_size}\n        repeat(\"clap-dispatch-files-list\", [str(cbin), \"files\", \"list\"], 20)\n        repeat(\"clap-help\", [str(cbin), \"files\", \"copy\", \"--help\"], 20)\n\n    # 5. Artifact sizes: original sources vs converted output.\n    RESULTS[\"steps\"][\"sizes\"] = {\n        \"dockflowClientSrcBytes\": du(DOCK / \"packages/client/src\"),\n        \"dockflowServerSrcBytes\": du(DOCK / \"packages/server/src\"),\n        \"dockflowNodeModulesBytes\": du(DOCK / \"node_modules\"),\n    }\n\n    # 6. Conversion itself: one command, whole tree (timed once; heavy).\n    if \"--skip-conversion\" not in sys.argv:\n        out = SCRATCH / \"converted\"\n        r = run([\"bun\", \"src/cli.ts\", \"convert\", str(DOCK), \"--out\", str(out), \"--force\"],\n                cwd=REPO, timeout=1800)\n        RESULTS[\"steps\"][\"conversion-whole-tree\"] = {\n            \"wallMs\": r[\"wallMs\"], \"rc\": r[\"rc\"],\n            \"peakChildRssMbCumulative\": r[\"peakChildRssMbCumulative\"],\n            \"stdoutTail\": r[\"stdoutTail\"], \"stderrTail\": r[\"stderrTail\"],\n            \"outputBytes\": du(out) if out.exists() else None}\n        print(\"conversion\", r[\"rc\"], r[\"wallMs\"], flush=True)\n        # Full-registry clap dispatch against converted registry data.\n        reg = out / \"server/cli-registry.json\"\n        if cbin.exists() and reg.exists():\n            RESULTS[\"steps\"][\"clap-full-registry\"] = {\"bytes\": reg.stat().st_size}\n            repeat(\"clap-dispatch-full-registry\", [str(cbin), \"files\", \"list\"], 10,\n                   env={**ENV, \"SLOP_CLI_REGISTRY\": str(reg), \"SLOP_CLI_TIMING\": \"1\"})\n\n    RESULTS[\"machine\"][\"loadavgEnd\"] = os.getloadavg()\n    dest = SCRATCH / \"perf-results.json\"\n    if dest.exists():  # merge: keep steps from earlier partial runs\n        old = json.loads(dest.read_text())\n        old[\"steps\"].update(RESULTS[\"steps\"])\n        old[\"machine\"].update(RESULTS[\"machine\"])\n        RESULTS.update(old)\n    dest.write_text(json.dumps(RESULTS, indent=2))\n    print(\"wrote\", dest)\n\n\nif __name__ == \"__main__\":\n    main()\n"
};
if (process.argv.includes("--perf")) {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const scratch = process.env.PERF_SCRATCH ??
    `${process.env.HOME}/workspace/tmp-work/perf-scratch`;
  mkdirSync(scratch, { recursive: true });
  for (const [name, text] of Object.entries(PERF_FILES))
    writeFileSync(`${scratch}/${name}`, text);
  const extra = process.argv.slice(process.argv.indexOf("--perf") + 1);
  const r = spawnSync("python3", [`${scratch}/run.py`, ...extra],
    { stdio: "inherit", env: process.env });
  process.exit(r.status ?? 1);
}

const args = process.argv.slice(2);
function flag(name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (v === undefined || v.startsWith("--")) usage(`${name} needs a value`);
  return v;
}
function usage(msg: string): never {
  console.error(`corpus-report: ${msg}`);
  console.error("usage: bun .dev/scripts/corpus-report.ts [--json] [--to a,b] [--core] [--case a,b] " +
    "[--tag try,class] [--concurrency N] [--timeout-ms N] [--shard i/n] [--top N]");
  process.exit(2);
}
const known = new Set(["--json", "--to", "--core", "--case", "--tag", "--concurrency", "--timeout-ms", "--shard", "--top"]);
for (const a of args) if (a.startsWith("--") && !known.has(a)) usage(`unknown flag ${a}`);

const json = args.includes("--json");
// --core: every case against CORE_TARGETS only (dense core signal);
// explicit --to wins over --core.
const targets = flag("--to")?.split(",").filter(Boolean)
  ?? (args.includes("--core") ? CORE_TARGETS : undefined);
const tags = flag("--tag")?.split(",").filter(Boolean);
const caseNames = flag("--case")?.split(",").filter(Boolean);
const cases = caseNames ? CORPUS.filter((c) => caseNames.includes(c.name)) : undefined;
if (caseNames && cases!.length !== caseNames.length)
  usage(`unknown case(s): ${caseNames.filter((n) => !CORPUS.some((c) => c.name === n)).join(", ")} ` +
    `(known: ${CORPUS.map((c) => c.name).join(", ")})`);
const concurrency = Number(flag("--concurrency") ?? 4);
if (!Number.isInteger(concurrency) || concurrency < 1) usage("--concurrency must be a positive integer");
const timeoutMs = flag("--timeout-ms") === undefined ? undefined : Number(flag("--timeout-ms"));
if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 1))
  usage("--timeout-ms must be a positive number");
const top = Number(flag("--top") ?? 25);
if (!Number.isInteger(top) || top < 1) usage("--top must be a positive integer");
let shard: { index: number; count: number } | undefined;
const shardArg = flag("--shard");
if (shardArg !== undefined) {
  const m = /^(\d+)\/(\d+)$/.exec(shardArg);
  if (!m) usage("--shard must be i/n (0-based)");
  shard = { index: Number(m[1]), count: Number(m[2]) };
  if (shard.index >= shard.count) usage("--shard index must be < count");
}

let lastProgress = 0;
let report;
try {
  report = await runCorpus(cases, {
    targets, tags, concurrency, timeoutMs, shard,
    onProgress: json ? undefined : (done, total) => {
      // stderr, throttled: stdout stays the report.
      if (done === total || done - lastProgress >= 250) {
        lastProgress = done;
        console.error(`corpus: ${done}/${total}`);
      }
    },
  });
} catch (e) {
  usage((e as Error).message);
}
const a = analyzeCorpus(report);
const present = report.toolchains.filter((t) => t.checkMode !== null).map((t) => t.lang);
const missing = report.toolchains.filter((t) => t.checkMode === null).map((t) => t.lang);

if (json) {
  console.log(JSON.stringify({
    summary: report.summary, durationMs: report.durationMs,
    totalJobs: report.totalJobs, shard: report.shard,
    byCase: a.byCase, byTarget: a.byTarget, byTag: a.byTag,
    refusals: a.refusals.slice(0, top),
    refusalsByFamily: a.refusalsByFamily.slice(0, top),
    refusalConstructsTotal: a.refusals.length,
    refusedEntries: a.refusedEntries,
    fullyRefusedTargets: a.fullyRefusedTargets,
    targetCoverage: a.targetCoverage,
    skippedByTool: a.skippedByTool, skippedByKind: a.skippedByKind,
    skippedDetail: a.skippedDetail,
    failures: a.failures, slowest: a.slowest,
    toolchains: a.toolchains,
    toolchainsPresent: present, toolchainsMissing: missing,
  }, null, 2));
} else {
  const s = report.summary;
  console.log(`corpus: ${s.total} entries${report.shard
    ? ` (shard ${report.shard.index}/${report.shard.count} of ${report.totalJobs} jobs)` : ""}` +
    ` in ${(report.durationMs / 1000).toFixed(1)}s`);
  console.log(`verified ${s.verified}  compile-ok ${s["compile-ok"]}  mismatch ${s.mismatch}  ` +
    `compile-failed ${s["compile-failed"]}  run-failed ${s["run-failed"]}  ` +
    `refused ${s.refused}  skipped ${s.skipped}`);
  const t = a.toolchains;
  console.log(`toolchains: ${t.specs} specs (${t.executable} executable, ${t.checkOnly} check-only), ` +
    `${t.presetRegistered} with translator preset` +
    (t.specOnly.length ? `, spec-only (no preset): ${t.specOnly.join(", ")}` : ""));
  console.log(`checkable here by mode: ${JSON.stringify(t.checkableByMode)} ` +
    `(${t.pythonParserOnly} via python3 stdlib parser only)`);
  console.log(`differential verdict possible here for ${t.differentialPossible}/${t.executable} ` +
    `executable languages (preset + checker + runner all present)`);
  console.log(`by tag: ${Object.entries(a.byTag).sort(([x], [y]) => x.localeCompare(y))
    .map(([tag, c]) => `${tag}[${Object.entries(c).map(([k, n]) => `${k} ${n}`).join(", ")}]`)
    .join("  ")}`);
  console.log(`top refusals (sole-blocker / entries / targets / side / construct):`);
  for (const r of a.refusals.slice(0, top))
    console.log(`  ${r.soleBlockerEntries} sole\t${r.entries} entries\t${r.targets} targets\t${r.side}\t${r.construct} — ${r.example.slice(0, 110)}`);
  console.log(`refusal constructs total: ${a.refusals.length} over ${a.refusedEntries} refused entries; ` +
    `targets refused on every case: ${a.fullyRefusedTargets.length}; ` +
    `targets verified at least once: ${a.targetCoverage.verifiedAtLeastOnce.length}/${a.targetCoverage.tried}`);
  console.log(`skipped by kind: check-only ${a.skippedByKind["check-only"]}, ` +
    `missing-tool ${a.skippedByKind["missing-tool"]}, other ${a.skippedByKind.other}`);
  console.log(`skipped detail: ${Object.entries(a.skippedDetail)
    .filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`).join(", ")}`);
  if (a.skippedByTool.length) {
    console.log("skipped by missing tool (install = unlock):");
    for (const g of a.skippedByTool.slice(0, top))
      console.log(`  ${g.entries} entries\t${g.targets} targets\t${g.tool}`);
  }
  if (a.failures.length) {
    console.log(`failures (${a.failures.length}):`);
    for (const f of a.failures)
      console.log(`  ${f.case} ${f.from} -> ${f.to}: ${f.status} ${f.reason.slice(0, 140)}`);
  }
  console.log("slowest entries:");
  for (const e of a.slowest.slice(0, 5))
    console.log(`  ${e.durationMs}ms\t${e.case} -> ${e.to} (${e.status})`);
}
const failures = a.failures.length;
process.exit(failures > 0 ? 3 : 0);

