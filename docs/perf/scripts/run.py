#!/usr/bin/env python3
"""Perf comparison: original DockFlow (Bun/React/Chrome) vs converted Rust.

Same machine, sequential steps, repetitions with median/p95, peak child
RSS via wait4 rusage. DockFlow is read-only: all outputs go to scratch.
Usage: python3 docs/perf/scripts/run.py [--skip-conversion]
Writes docs/perf/results.json (raw numbers; REPORT.md interprets them).
"""
import json, os, resource, shutil, statistics, subprocess, sys, time
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
SCRATCH = Path(os.environ.get("PERF_SCRATCH", Path.home() / "workspace/tmp-work/perf-scratch"))
DOCK = Path(os.environ.get("DOCKFLOW", Path.home() / "workspace/dockflow"))
ENV = {**os.environ, "PATH": f"{Path.home()}/.cargo/bin:{os.environ['PATH']}",
       "CARGO_BUILD_JOBS": "2"}
RESULTS = {"machine": {}, "steps": {}}


def stats(xs):
    xs = sorted(xs)
    return {"n": len(xs), "median": statistics.median(xs),
            "p95": xs[min(len(xs) - 1, int(len(xs) * 0.95))],
            "min": xs[0], "max": xs[-1]}


def run(cmd, cwd=None, timeout=900, env=None):
    """Run once; return wall ms, peak child RSS MB, rc, stdout tail."""
    t0 = time.perf_counter()
    p = subprocess.run(cmd, cwd=cwd, timeout=timeout, env=env or ENV,
                       capture_output=True, text=True)
    wall = (time.perf_counter() - t0) * 1000
    rss_mb = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss / 1024
    return {"wallMs": wall, "peakChildRssMbCumulative": rss_mb,
            "rc": p.returncode, "stdoutTail": p.stdout[-2000:],
            "stderrTail": p.stderr[-2000:]}


def repeat(label, cmd, n, cwd=None, timeout=300, env=None):
    walls, last = [], None
    for _ in range(n):
        last = run(cmd, cwd=cwd, timeout=timeout, env=env)
        walls.append(last["wallMs"])
    out = {"wallMs": stats(walls), "rc": last["rc"],
           "peakChildRssMbCumulative": last["peakChildRssMbCumulative"]}
    RESULTS["steps"][label] = out
    print(label, out, flush=True)
    return out


def du(path):
    total = 0
    for root, _, files in os.walk(path):
        for f in files:
            try:
                total += os.path.getsize(os.path.join(root, f))
            except OSError:
                pass
    return total


def main():
    SCRATCH.mkdir(parents=True, exist_ok=True)
    RESULTS["machine"] = {
        "loadavgStart": os.getloadavg(), "cpus": os.cpu_count(),
        "date": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "bun": subprocess.run(["bun", "--version"], capture_output=True, text=True).stdout.strip(),
        "node": subprocess.run(["node", "--version"], capture_output=True, text=True).stdout.strip(),
        "cargo": subprocess.run(["cargo", "--version"], capture_output=True, text=True, env=ENV).stdout.strip(),
    }

    # 1. Original: bundle + render loops under Bun and Node.
    for rt in ["bun", "node"]:
        r = run([rt, str(REPO / "docs/perf/scripts/original.mjs"), str(SCRATCH)], timeout=300)
        RESULTS["steps"][f"original-{rt}"] = json.loads(r["stdoutTail"]) if r["rc"] == 0 else r
        print(f"original-{rt} rc={r['rc']}", flush=True)

    # 2. Cold starts: bun/node one SSR render process; chrome page load.
    one = SCRATCH / "one-render.cjs"
    one.write_text(
        "const m=require('./original-node.cjs');"
        "console.log(m.renderToString(m.React.createElement(m.PanelLoading,"
        "{stage:'x',onCancel:()=>{}})).length)")
    repeat("cold-bun-one-render", ["bun", str(one)], 10)
    repeat("cold-node-one-render", ["node", str(one)], 10)
    repeat("cold-bun-empty", ["bun", "-e", ""], 10)
    chrome = None
    cache = Path.home() / ".cache/ms-playwright"
    if cache.exists():
        for d in sorted(cache.iterdir()):
            p = d / "chrome-headless-shell-linux64/chrome-headless-shell"
            if p.exists():
                chrome = str(p)
    if chrome:
        repeat("cold-chrome-panel-page",
               [chrome, "--no-sandbox", "--disable-gpu", "--dump-dom",
                f"file://{SCRATCH}/original.html"], 5, timeout=120)

    # 3. Converted proof crate: generate, bench bin, release build.
    proof = SCRATCH / "proof"
    r = run(["bun", "src/convert/aot-components/proof.ts", str(proof)],
            cwd=REPO, timeout=600)
    RESULTS["steps"]["proof-generate"] = {"wallMs": r["wallMs"], "rc": r["rc"],
                                          "stderrTail": r["stderrTail"]}
    print("proof-generate", r["rc"], r["wallMs"], flush=True)
    (proof / "src/bin").mkdir(exist_ok=True)
    shutil.copy(REPO / "docs/perf/scripts/converted-bench.rs", proof / "src/bin/bench.rs")
    target = SCRATCH / "proof-target"
    # Clean-build measurement only when PERF_CLEAN=1 (release build of the
    # proof crate took ~17 min under parallel load; reuse cache otherwise).
    if os.environ.get("PERF_CLEAN") and target.exists():
        shutil.rmtree(target)
    benv = {**ENV, "CARGO_TARGET_DIR": str(target)}
    r = run(["cargo", "build", "--release", "--offline", "--bin", "bench"],
            cwd=proof, timeout=1200, env=benv)
    RESULTS["steps"]["converted-proof-build-clean"] = {
        "wallMs": r["wallMs"], "rc": r["rc"],
        "peakChildRssMbCumulative": r["peakChildRssMbCumulative"],
        "stderrTail": r["stderrTail"]}
    print("converted-proof-build-clean", r["rc"], r["wallMs"], flush=True)
    bench = target / "release/bench"
    if bench.exists():
        (proof / "src/bin/bench.rs").touch()
        r = run(["cargo", "build", "--release", "--offline", "--bin", "bench"],
                cwd=proof, timeout=600, env=benv)
        RESULTS["steps"]["converted-proof-build-incremental"] = {
            "wallMs": r["wallMs"], "rc": r["rc"]}
        stripped = SCRATCH / "bench-stripped"
        shutil.copy(bench, stripped)
        subprocess.run(["strip", str(stripped)])
        RESULTS["steps"]["converted-proof-size"] = {
            "bytes": bench.stat().st_size, "strippedBytes": stripped.stat().st_size}
        for i in range(3):
            r = run([str(bench)], timeout=300)
            if r["rc"] == 0:
                RESULTS["steps"][f"converted-bench-{i}"] = json.loads(r["stdoutTail"])
        repeat("cold-converted-bench-once", [str(bench), "--once"], 20)

    # 4. Clap CLI proof: build + dispatch latency (stub dispatch, labelled).
    clap = REPO / "src/convert/server/clap/proof"
    ctarget = SCRATCH / "clap-target"
    cenv = {**ENV, "CARGO_TARGET_DIR": str(ctarget)}
    r = run(["cargo", "build", "--release", "--offline"], cwd=clap, timeout=900, env=cenv)
    RESULTS["steps"]["clap-build"] = {"wallMs": r["wallMs"], "rc": r["rc"],
                                      "stderrTail": r["stderrTail"]}
    cbin = ctarget / "release/clap-proof"
    if cbin.exists():
        RESULTS["steps"]["clap-size"] = {"bytes": cbin.stat().st_size,
                                         "registryFixtureBytes": (clap / "data.json").stat().st_size}
        repeat("clap-dispatch-files-list", [str(cbin), "files", "list"], 20)
        repeat("clap-help", [str(cbin), "files", "copy", "--help"], 20)

    # 5. Artifact sizes: original sources vs converted output.
    RESULTS["steps"]["sizes"] = {
        "dockflowClientSrcBytes": du(DOCK / "packages/client/src"),
        "dockflowServerSrcBytes": du(DOCK / "packages/server/src"),
        "dockflowNodeModulesBytes": du(DOCK / "node_modules"),
    }

    # 6. Conversion itself: one command, whole tree (timed once; heavy).
    if "--skip-conversion" not in sys.argv:
        out = SCRATCH / "converted"
        r = run(["bun", "src/cli.ts", "convert", str(DOCK), "--out", str(out), "--force"],
                cwd=REPO, timeout=1800)
        RESULTS["steps"]["conversion-whole-tree"] = {
            "wallMs": r["wallMs"], "rc": r["rc"],
            "peakChildRssMbCumulative": r["peakChildRssMbCumulative"],
            "stdoutTail": r["stdoutTail"], "stderrTail": r["stderrTail"],
            "outputBytes": du(out) if out.exists() else None}
        print("conversion", r["rc"], r["wallMs"], flush=True)
        # Full-registry clap dispatch against converted registry data.
        reg = out / "server/cli-registry.json"
        if cbin.exists() and reg.exists():
            RESULTS["steps"]["clap-full-registry"] = {"bytes": reg.stat().st_size}
            repeat("clap-dispatch-full-registry", [str(cbin), "files", "list"], 10,
                   env={**ENV, "SLOP_CLI_REGISTRY": str(reg), "SLOP_CLI_TIMING": "1"})

    RESULTS["machine"]["loadavgEnd"] = os.getloadavg()
    dest = REPO / "docs/perf/results.json"
    if dest.exists():  # merge: keep steps from earlier partial runs
        old = json.loads(dest.read_text())
        old["steps"].update(RESULTS["steps"])
        old["machine"].update(RESULTS["machine"])
        RESULTS.update(old)
    dest.write_text(json.dumps(RESULTS, indent=2))
    print("wrote", dest)


if __name__ == "__main__":
    main()
