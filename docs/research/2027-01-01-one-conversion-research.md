# One conversion — research, assessment, plan
2027-01-01. Track RESEARCH. DockFlow read-only at
`a67d168d84477f633aee1481a8d2fe79b7790566` (2026-12-31), `git status` clean
before this work. Slop branch `convert/one-conversion` @ `f2e45b1`.
Contract under audit: `docs/ONE-CONVERSION.md`.

## Summary (short)

Not verified up front: Rune build/headless snapshot in this VM (execution
flag stopped it), conversion coverage percentages (no lowering exists yet),
checker timing on Patrik's desktop, web build.

- **Scale:** conversion input is 17,361 tracked `.ts/.tsx` files,
  1,853,304 LOC — not 1,839. App excluding `.dev`: 15,408 files. Largest
  bucket is plugin functions (6,727 files, no JSX): this is a language
  runtime conversion first, a component renderer second.
- **Parser:** oxc-parser@0.165.1 primary (all 1,839 tsx parse clean,
  ~2.2s corpus, complete AST), typescript pinned ^5.9.3 fallback for
  error recovery and any scoped checker use. typescript@7 is broken under
  Bun; Bun.Transpiler has no AST.
- **Rune:** pin candidate `ec612a2eae9ed1c13a577b1124bf7c8a426ab6bc`
  (dev HEAD 2027-01-01), MIT, rich component surface in source, web
  experimental WebGPU canvas. Build/snapshot unverified; build RAM is a
  named risk.
- **Design:** IR+runtime is the only design that converts whole-app in one
  run drop-in, but as written it has two spirit-of-constraint gaps (AST
  interpreter = JS engine in Rust clothing; interpreter bundle ≠ compiled
  Rust app). Hybrid fixes both: semantic IR, interpreter for verification,
  AOT Rust emission from the same IR as a gated stage (G6).
- **Plan:** G0 IR contract → G1 corpus-complete front-end → G2 differential
  runtime semantics → G3 one real screen measured → G4 server/CLI/MCP
  registry → G5 one conversion command, deterministic → G6 AOT emission.
  Tracks A–E parallel after G0.

## 1. Corpus assessment

Method: regex/text scanning over the `git ls-files` list at DockFlow
`a67d168d` (no slop parser — it hangs), ripgrep per pattern, tsx-only
recount for JSX constructs, import-specifier classification. Scripts and
raw output in `~/workspace/tmp-work/research-corpus/` (`scan2.py`,
`scan3.py`, `results*.txt/json`). Regex counts include comments/strings;
proxies are labelled. DockFlow `git status` clean before/after.

**Scale correction:** the conversion input is not 1,839 files. It is
**1,839 `.tsx` + 15,522 `.ts` = 17,361 files, 1,853,304 LOC.** Split:
plugin functions `plugins/*/functions` 6,727 files/417,967 LOC (largest
bucket, zero tsx), client `packages/client` 4,673/598,859, server
`packages/server` 1,876/199,526, `.dev/tests` 1,304, shared
`packages/lib` 1,077, plugin components 1,051 files/798 tsx, `.dev/scripts`
649. Client total 5,724 files/886,036 LOC/1,778 tsx. Excluding `.dev`, the
app is 15,408 files/1,579,754 LOC. The December figures in
`ONE-CONVERSION.md` (~3,110 procedures) still reconcile (3,358 procedure
occurrences in 318 files); its implied app size does not.

**Hooks** (files/occ): useState 1,113/6,709 · useEffect 782/2,328 ·
useRef 776/4,426 · useMemo 382 · useLayoutEffect 322 · useCallback 263 ·
useId 233 · useSyncExternalStore 202 · useContext 10 · useReducer 2 ·
useTransition/useDeferredValue/useOptimistic/useActionState **0**.
366 distinct custom hooks; widest are host bindings: useTranslation
574 files, useQuery 265, useMutation 241, useTRPC 131, useSetting 129,
useSession 123, useAppStore 109, useProgram 108. The remaining ~340 are
ordinary closure+hook-index functions.

**JSX** (of 1,839 tsx): className= 1,508 files (literal 1,407,
expression 1,073, template 661) · onX handlers 1,353 (proxy) · key= 1,194 ·
`.map(` 1,190 · ref= 674 · style={{ 624 · spread `{...` 459 · fragments
432 · children 307 · dangerouslySetInnerHTML 3.

**Language** (all files): function decl 12,428 · arrows 10,023 files/
109,222 occ · template literals 6,831 (proxy) · spread/rest 6,014 ·
`??` 5,928 · `as` 5,710 · union proxy 5,443 · `.map(` 5,348 · `?.` 4,395 ·
`new Capital(` 4,115 · destructuring proxy 3,799 · `unknown` 3,205 ·
generics-use proxy 3,142 · interface 2,773 · callback-prop type proxy
2,011 · async 1,590 / await 1,532 (concentrated server-side) · class 171 ·
dynamic `import(` 212 · generator 35 · enum 19 · decorators ~0 and global
`eval` ~0 (both proxies verified as false positives: WGSL shader strings,
`this.eval(...)`).

**Data layer:** Zod `z.` 404 files/17,630 occ · `.input(` 338/2,978 ·
protectedProcedure 317/3,339 · `.query(` 400/1,740 · `.mutation(`
284/2,039 · router({ 118 · queryOptions 294 / mutationOptions 276 files ·
drizzle-orm imported in 333 files · `fetch(` only 59 files (tRPC is the
transport). Zustand: 3 definition files, but useAppStore in 109 files and
useSyncExternalStore in 202.

**Styling:** Tailwind variants 1,446 files · arbitrary values 640 files/
10,225 occ · CSS `var(--)` 540/7,164 · inline style 626 · `cn(` 131 ·
container variants 42. Literal classNames are 26,230 of 32,406
occurrences, so a static resolver covers most nodes; expression/template
classNames need runtime evaluation into the same resolver.

**Embeds/packages** (import files): react-i18next 575 · lucide-react 514 ·
@tanstack/react-query 337 · @tiptap/react 57 · motion 40 · @base-ui/react
26 · gsap 18 · monaco ~29 combined · dockview-react 15 · three 12 ·
@xyflow/react 7 · better-auth 4 · @xterm/xterm 1. 149 external npm
specifiers, 27 workspace `@dockflow/*`, relative imports 38,126 occ,
12,043 files with relative/alias imports, `@dockflow/lib` alone imported
by 2,771 files.

**DOM/host APIs:** document. 1,014 files · window. 794 · canvas 530 ·
addEventListener 514 · timers 444 · requestAnimationFrame 405 ·
ResizeObserver 336 · IntersectionObserver 199 · localStorage 142 ·
WebSocket 23 · Worker 3. Concentrated in editor/canvas plugins; this is
the widest named-loss risk on native/TUI surfaces.

**Lowering priority order this sets:**
1. Language runtime first: closures with captured environments + module
   linking (109k arrows, 12k files with relative imports, 6,727 plugin
   function files). JSX is 1,839 files; the runtime is the critical path.
2. Type erasure, not a type checker: `as`/unions/interfaces/generics are
   runtime-irrelevant in a dynamic-value IR. Only Zod schemas and prop
   shapes carry runtime meaning.
3. Simple synchronous hooks scheduler: useState/useEffect/useRef core,
   useMemo/useCallback/useLayoutEffect/useId/useSyncExternalStore second
   tier. Zero concurrent-mode hooks means no transition/context machinery.
4. JSX: spread, ref, key, `.map` lists, fragments, children, handlers.
5. Style resolver as a subsystem (variants, arbitrary values, CSS vars,
   dynamic classNames), static-first by occurrence.
6. Procedure registry + Zod extraction + query-cache host binding: the
   whole client–server seam in 318 files.
7. Host bindings wide-first: i18n (575) and icons (514) are first-class;
   embeds are narrow enough for named embed nodes; DOM APIs are the loss
   surface to enumerate per plugin.
8. Cheap named losses: dangerouslySetInnerHTML (3), enums (19),
   generators (35); dynamic `import(` (212) needs a lazy-loading or
   eager-bundle decision with the loss named either way.

## 2. Parser choice

Tested live in this VM (Bun 1.4.4; scratch
`~/workspace/tmp-work/research-parser/`, `bench.ts`/`probe.ts`/
`program.ts`). Timings are shared-CPU noisy; ratios are the signal.

**Recommendation: oxc-parser@0.165.1 primary, typescript pinned ^5.9.3
surgical fallback, Bun.Transpiler rejected as parser, typescript@7
rejected under Bun.**

Evidence:
- `bun add typescript` now installs **typescript@7.1.2** (native port):
  main export is version-only (`ts.createSourceFile === undefined`), and
  its `typescript/sync` API crashes under Bun
  (`stdout._handle.fd` TypeError in `syncChannel.js`). The classic
  compiler API requires pinning **typescript@5.9.3** explicitly. This pin
  must be defended; `latest` is already broken for this use.
- App.tsx (971 lines, hangs slop's parser): oxc `parseSync` median
  ~3.5–5.1ms, TS 5.9.3 `createSourceFile` median ~14–20ms, both 0 errors.
- **All 1,839 tracked `.tsx` files parse with zero errors under both.**
  Full corpus parse-only: oxc ~2.24s, TS5 ~17.74s. Neither is a bottleneck
  for one conversion; oxc is ~3–8× faster, which matters once the 15,522
  `.ts` files are included.
- AST completeness: both represent full TS+JSX (interfaces, generics,
  unions, conditional/infer types, enums, JSX, satisfies, `#private`,
  accessor) with spans and comments (oxc: plain ESTree+TS objects,
  `start`/`end` offsets, comments array, `result.module` import/export
  summary, visitor keys; TS5: class nodes, `ts.isX` guards, parent
  pointers, comments via trivia APIs).
- Sharpest difference — error recovery: on a syntax error oxc returns an
  **empty program** (0 statements); TS5 recovers a partial AST with
  diagnostics. For a converter that must name refusals per construct, one
  broken file must not yield nothing: TS5 fallback parses exactly those
  files.
- Neither gives scope/binding resolution in the parse step (oxc exports
  none; `showSemanticErrors` returns errors only). Slop builds its own
  scope pass over the AST, which the declare-once IR wants anyway.
- TS type checker over `packages/client`: ~90s Program + ~85s checker,
  3.0GB RSS, full diagnostics unfinished after a further 65s (VM numbers;
  desktop not verified). It resolves real types/symbols, but it is a
  cached, scoped, minutes-and-gigabytes step — never a per-run default.
  Type erasure (section 1) means the conversion does not need it in the
  hot path; Zod schemas carry the runtime contract.
- Bun.Transpiler: no AST. `transformSync` returns JS text with types,
  interfaces and comments erased; `scanImports` gives kind/path only.
  Optional import-graph pre-pass (0.43ms/file), useless for lowering.
- Install: cold `bun add typescript@5.9.3 oxc-parser@0.165.1` 7.31s,
  30MB. oxc-parser MIT, 3.4MB + per-platform native binding (2.9MB
  linux-x64) with in-package WASI fallback; typescript Apache-2.0, 23MB
  pure JS. Import cost: oxc 21–78ms vs TS5 400–610ms.

Not verified: oxc `rawTransfer` full-corpus slowdown cause (slower than
default at full scale, faster on sample — do not enable blindly); TS7 sync
API beyond one Node parse; checker timing on Patrik's desktop; `.ts`
corpus timings.

## 3. Rune current state

**Not verified up front:** building a downstream app against Rune and
running headless `--snap`/`--tree` in this VM was **not** done. An
execution-risk flag on the cloned third-party content stopped the build;
plain-text source/docs reading only. That approval/build is the cheapest
outstanding test (R3) and remains open. Everything below is source/docs
evidence at the pin, not compile-verified here.

**Pin candidate:** `ec612a2eae9ed1c13a577b1124bf7c8a426ab6bc`
(`git ls-remote https://github.com/anomalyco/rune dev`, 2027-01-01;
commit 2027-01-01T01:06:36Z). Consumption per upstream README: pre-release,
pin a dev rev, zero vendored crates, no `[patch.crates-io]`:
`rune = { git = "https://github.com/anomalyco/rune", rev = "ec612a2e…" }`.
All companion crates share the same URL+rev. crates.io `0.0.0-dev.N`
snapshots exist under `rune-ui`; git pin is the supported route.
Licence MIT (© 2026 Anomaly; `THIRD_PARTY_NOTICES.md` for bundled assets).

**Toolchain/workspace:** `rust-toolchain.toml` channel 1.99.1, edition
2024, MSRV 1.99, wasm32 target listed. 145 workspace members (96 crates,
47 examples). This VM has rustc/cargo 1.101.0, x86_64-linux only, ~7.8 GiB
RAM; upstream warns a full-debug `rune` test build used 18–23 GB RAM
(profiles mitigate). Build RAM/time here is a real, unmeasured risk.

**API shape (source evidence):** `fn view(s: &State, cx: &mut Cx<State>)
-> El`, entry `rune::run(AppSpec::new(..))`; builders `row()/col()/el()/
text()/rich()/icon()`, `.child/.children`, `.key(..)` retained identity;
`.on_press(|s: &mut S| ..)` plus hover/drag/key/edit/submit/escape
handlers, mutations queued between frames. State is a plain struct, no
hooks/signals primary model; `Cx` view-time reads, `Tx` handler effects,
`Live<T>`, `Latest`/`task::spawn` for async. Layout: own Flexbox + CSS
Grid + Block; **flex-shrink 0 by default** (differs from CSS), border-box,
text single-line until `.wrap()` — codegen/adapter must set these
explicitly. Default features include headless, devtools, virtual-list,
css-grid, text-edit, accessibility; release `--snap/--tree/--script`
needs `features = ["tooling"]`, debug builds include them;
`App::headless_runtime` exists for tests.

**Component availability (present in source/docs, none run-verified):**
row/col/el/text/rich, rune-kit Button/Switch/Checkbox/Radio/Slider/
Select/Combobox/Tabs/Dialog/Popover/Menu/Tooltip/Toast, text input/
textarea/rich editor with IME, scroll x/y/xy, virtual list/grid, Table/
Tree/FileTree, popover/overlay/modal/anchored, image/icon/SVG/video,
accessibility (role/label/checked, platform bridges, web DOM mirror),
markdown/diff/charts/code-editor kit features. Absent by design:
DOM-rendered web UI, WebGL2 renderer, stable crates.io release.

**Web:** real but explicitly experimental (`WEB.md`): same Rust views on
one canvas via WebGPU, CPU painter fallback, semantic DOM mirror for
assistive tech — not DOM UI. Build is wasm32 + wasm-bindgen CLI +
`scripts/web-build.sh`; default `jspi` feature raises browser baseline
(Chrome/Edge 137+, Firefox 153+, Safari 27+) unless disabled; no native
menus/drag-out/built-in HTTP on web; Safari/iOS device verification
outstanding upstream. Not built here.

Implication for the design: the adapter surface is rich enough on paper
that missing primitives are not the expected blocker; layout-default
differences, build scale, pre-release churn (~290 commits/day in
December) and unverified headless/web behaviour are. One pinned adapter
crate, snapshot-gated rev bumps, and the R3 hello-build test are mandatory,
not hygiene.

## 4. Design audit: IR bundle + Rust runtime vs static codegen vs hybrid

### 4.1 The honest framing

The IR+runtime design is the only one of the three that can convert the
whole app in one run without first solving typed Rust codegen for closures,
custom hooks, external stores, async, generics/unions and ~3,110 server
procedures. That is its strength and it is real. But two of Patrik's
constraints are only satisfied if the design is held to a stricter standard
than `ONE-CONVERSION.md` currently states, and one constraint is in genuine
tension with it. Naming those precisely is the point of this audit.

### 4.2 Constraint by constraint

**Drop-in: existing TSX/TS stays, minimal/no rewrite.**
IR+runtime satisfies this best. Static per-component codegen satisfies it in
principle and violates it in practice at DockFlow scale: every construct
outside the typed subset becomes either a refusal that blocks the conversion
or a source rewrite to fit the transpiler, which Patrik explicitly banned
(2026-12-28). The measured refusal surface (effects, spread, refs, custom
hooks, cross-file components) is not edge-case usage; it is the median file.
Verdict: IR+runtime is the drop-in design; static codegen is not, today.

**No embedded JS engine.**
Satisfied literally: no V8/QuickJS/Boa, no TypeScript executed at runtime.
Satisfied in spirit only if the IR is *semantic*, not a renamed JS AST.
If the front-end serialises expression trees and the Rust runtime evaluates
them with JS truthiness, JS equality, JS number formatting and prototype
method dispatch, then we have written a JavaScript engine in Rust and
renamed it. Patrik rejected Tier B (embedded engine) on 2026-12-28; an
AST interpreter would be Tier B with extra steps and worse performance.
The line that makes it right: conversion resolves everything resolvable at
convert time — import graph, component identity, hook slots, effect
dependencies, procedure registry, Zod schemas, style tokens, icon and i18n
bindings — and the runtime knows components, instances, effects, queries
and host capabilities, not JS modules, prototypes or `this`. Expression
lowering is a typed, enumerated subset with named refusals outside it.
Gate: the IR tag set in `src/convert/ir.ts` is reviewed against this line;
any tag that exists only to mirror a JS quirk must justify itself or refuse.

**Compiled app is Rust.**
This is the real tension. The binary is Rust; the app logic is data (the
bundle) interpreted by that binary. Patrik's 2026-12-28 formulation was
"compiled app Rust/Rune native+web", "no generated TS app". An interpreter
bundle is not a generated TS app, but it is also not compiled Rust in the
sense he meant, and pretending otherwise would be exactly the kind of
false-green claim he rejects. The fix that keeps one conversion and removes
the tension: the IR is the canonical definition, and the conversion emits
*both* executors from it — the interpreter (fast to build, used for
verification and development) and AOT Rust emission from the same IR (each
IR function becomes a Rust function over the runtime's `Value` type, closures
become captured-environment structs, components become Rust render
functions). AOT-from-IR is mechanical in a way typed static codegen is not,
because the value model stays dynamic; it does not need type inference.
Its risk is rustc scale over ~1M LOC of generated code, which is measurable
cheaply (generate 100 modules, time `cargo check`, extrapolate) and
mitigable by crate-per-package splitting. Recommendation: AOT emission is a
defined stage with a gate, not a vague "later optimisation" as
`ONE-CONVERSION.md` currently frames static codegen. Pure-function typed
codegen remains an optimisation on top.

**Same look and behaviour, verified.**
The largest correctness risk in IR+runtime is silent semantic divergence:
truthiness, `==` vs `===`, number-to-string, UTF-16 string indexing, array
mutation aliasing, object identity, `Date`/`JSON` behaviour, Promise
microtask ordering, React batching, key reconciliation, context propagation,
effect cleanup ordering. A refusal is honest; a subtly wrong render is not.
Static codegen has the same class of risk plus compile failures. What makes
either right is a differential test harness, not care: expression and hook
behaviour diffed against Node/React on a corpus seeded from DockFlow's own
constructs, screen trees diffed against the current client, procedure
responses diffed against the Bun server. No parity claim without those diffs.

**Named refusals, never silent.**
IR+runtime creates a standing temptation: a dynamic fallback for anything
unhandled (`Value::Any`, host call by name, placeholder node) converts a
refusal into a silent loss. The design must make the fallback impossible by
construction: every construct is Exact, Lossy-with-named-reason, or Refused,
per surface, in the loss report, and strict mode fails the conversion on
Lossy. Embeds (Monaco/Tiptap/xterm/dockview/Three/xyflow) and DOM APIs are
where this bites first: an embed node that renders a placeholder in Rune
native is a named loss with a file count attached, never a quiet blank box.

### 4.3 Comparison

| Axis | Static typed codegen | IR + interpreter | Hybrid (IR canonical, AOT-from-IR, typed pure fns) |
|---|---|---|---|
| One conversion of whole app | No: subset refusals block it | Yes | Yes |
| Drop-in, no source rewrite | Violated in practice | Held | Held |
| Closures/custom hooks/stores | Hardest problem, unsolved | Captured-env IR functions | Same as IR |
| Async/Promise | Rust async mismatch | Runtime scheduler | Same semantics, compiled |
| Performance | Best | Weakest; dense UI risk | Near-static for logic, dynamic values |
| Compile time | rustc over generated typed code | None (bundle) | rustc scale risk, measurable |
| Debuggability | Generated Rust, poor mapping | Source spans in IR, good | Spans emitted as comments/maps |
| Error surface | rustc errors at convert time | Runtime errors, must be span-mapped | Convert-time where possible |
| "Compiled Rust app" | Fully | Tension (see above) | Satisfied |
| Time to first real screen | Longest | Shortest | Interpreter first, AOT gated |

### 4.4 What must be true for IR+runtime to be right

1. IR is semantic, not AST-shaped (convert-time resolution list above).
2. Expression subset is enumerated with JS-semantics decisions written down
   per operator/method, each covered by a differential test vs Node.
3. React semantics are specified: instance identity (path + key), hook slot
   order, state persistence across renders, effect mount/update/cleanup
   ordering, batching, context, memo invalidation. Child-state reset (the
   PR #110 loss) is a failing test, not a note.
4. Styles are runtime-evaluated where dynamic (`cn(...)`, template classes,
   inline objects, CSS variables) and statically resolved where literal;
   coverage is measured over actual class tokens, and layout fidelity is
   screenshot-diffed, not asserted.
5. Host bindings are an enumerated capability list (stores, query cache,
   i18n, icons, embeds, DB, auth, fs, network), each with a named owner and
   a loss entry where a surface cannot honour it. No host call by arbitrary
   name.
6. Server procedures execute through the same runtime only where their
   bodies lower; Drizzle builder chains and better-auth are named host
   problems with counts, not assumed away.
7. AOT-from-IR stage exists with a rustc-scale gate, so "compiled Rust" is
   a dated deliverable, not a hope.
8. Conversion is deterministic: same DockFlow SHA in, byte-identical bundle
   and loss report out; reconversion diff is reviewable.

### 4.5 Top risks and cheapest retiring test

| # | Risk | Cheapest test that retires it |
|---|---|---|
| R1 | Front-end hangs/refuses on median file | Corpus scan over all tracked files with chosen parser; completion + refusal histogram |
| R2 | Silent JS/React semantic divergence | Differential corpus: expressions + hooks vs Node/React, seeded from DockFlow constructs |
| R3 | Rune does not build / no headless snapshot / missing input-scroll-popover | Minimal downstream crate at pinned rev, `--snap`/`--tree` on hello view |
| R4 | Style/layout fidelity (Tailwind triple vs Rune layout) | One dense real screen, screenshot + tree diff vs current client; class-token coverage % |
| R5 | Embeds/DOM APIs have no native equivalent | Count files per embed/DOM API; placeholder verdict per embed, named in loss report |
| R6 | Server: Drizzle/auth/procedure bodies don't lower | Registry extraction count; one procedure end-to-end diffed vs Bun server |
| R7 | AOT rustc scale over generated code | Generate 100 modules, time/memory `cargo check`, extrapolate with crate splitting |
| R8 | Interpreter performance on dense UI | Render largest screen tree, frame-time benchmark vs current client |
| R9 | tRPC/query-cache semantics (invalidation, optimistic updates) | One query+mutation+invalidation trace diffed against current client |
| R10 | Bundle/schema churn as DockFlow moves | Reconvert same SHA twice (byte-identical), then adjacent SHA (reviewable diff) |

## 5. Plan

Tracks already exist as worktrees/branches `convert/{frontend,runtime,
surfaces,server,driver}` off `convert/one-conversion`. One branch = one
track, exclusive write scopes, integration by Rommie. No track touches
DockFlow; it is read-only input to the conversion command and to scans.

### 5.1 Gates, in dependency order

**G0 — Contract freeze (blocks all tracks, small).**
`src/convert/ir.ts` defines `slop.convert/1` once: module/component/
function/procedure records, expression/statement tag set, style node,
host-binding capability list, loss tiers (Exact / Lossy-named / Refused,
per surface). Rust serde mirror is generated from it, never hand-edited.
Gate: schema + a hand-written bundle for the Counter example validates on
both sides (TS and Rust) and renders in the TUI snapshot harness.

**G1 — Front-end completes over the whole corpus (track A; retires R1).**
Chosen parser (section 2) + import-graph resolution + lowering in corpus
priority order (section 1). Gate: scan of every tracked `.ts/.tsx`
completes without hanging; refusal histogram by construct with file:line;
zero silent drops (every unlowered construct appears in losses).

**G2 — Runtime semantics proven differentially (track B; retires R2, R8).**
Value model, expression evaluator for the enumerated subset, component
instances keyed by path+key, hook slots, effects scheduler, dispatch,
query-cache and store host bindings. Gate: differential corpus vs
Node/React passes (expressions, hooks, effects ordering, child-state
persistence); largest-screen tree render benchmarked with frame time named.

**G3 — One real screen, same look, measured (track C; retires R3, R4, R5).**
Rune adapter crate at the pinned rev (section 3), ratatui renderer over the
same tree, style resolver (literal static, dynamic runtime-evaluated).
Gate: one dense DockFlow screen renders from the bundle; Rune headless
snapshot + tree diff and TUI snapshot diffed against the current client;
differences enumerated in the loss report, embed placeholders named.

**G4 — Server/CLI/MCP from the registry (track D; retires R6, R9).**
tRPC/Zod extraction into `procedures[]`, generated axum `/rpc/<id>`, clap
subcommands and MCP tools from the same descriptors, procedure bodies
executed through the runtime with DB/auth host bindings. Gate: registry
count reconciles with source count; one query + one mutation + invalidation
diffed end-to-end against the Bun server and current client.

**G5 — The one conversion command (track E; retires R10).**
`bun src/cli.ts convert <dockflow-path> --out <dir>` runs G1–G4 as one
pipeline. Gate: completes over the whole tree in one run; deterministic
(same SHA in, byte-identical bundle + loss report out); emitted Rust
workspace `cargo check` green (`cargo build` target); DockFlow
`git status` clean before/after, asserted by the driver itself.

**G6 — AOT Rust emission from IR (tracks B+E; retires R7).**
Each IR function emitted as a Rust function over the runtime `Value` type;
crate-per-package splitting. Gate: 100-module generation timed for
`cargo check` time/memory first (extrapolation named), then full emission
builds and passes the same differential corpus as the interpreter.
This gate is what makes "compiled app is Rust" true without qualification;
until it passes, reports must say interpreter bundle, not compiled app.

### 5.2 Parallelism

G0 first, alone, because every track derives from the IR definition.
After G0: A, B, C, D run parallel against the frozen schema with fixture
bundles; E builds the driver against fixture outputs from day one.
G1 histogram reorders A's lowering priorities and can force a G0 schema
revision — that revision is one coordinated change, regenerated mirrors,
never per-track forks. G3 depends on G2's tree shape; G4 depends on G1's
procedure extraction; G5 integrates; G6 depends on G2 semantics being
differentially proven, since AOT must match the interpreter exactly.

### 5.3 Exact output of the one conversion

```
<out>/
  bundle.json            slop.convert/1 IR bundle (deterministic)
  loss-report.json       every Lossy/Refused construct, file:line, per surface
  loss-report.md         human-readable rendering of the same data
  Cargo.toml             workspace: runtime, rune-adapter, tui, server, cli
  crates/runtime/        Value, evaluator, instances, effects, dispatch
  crates/app/            AOT-emitted Rust from IR (G6) or bundle loader (pre-G6)
  crates/rune-adapter/   only crate depending on anomalyco/rune, pinned rev
  crates/tui/            ratatui renderer over the same tree
  crates/server/         axum /rpc/<id> + OpenAPI from procedure registry
  crates/cli/            clap subcommands + MCP tools from same registry
  snapshots/             Rune --snap/--tree and TUI snapshots for gated screens
  conversion.json        DockFlow SHA, slop SHA, Rune rev, counts, gate results
```

Nothing in `<out>` is hand-maintained. Re-running the command against a
newer DockFlow SHA regenerates all of it; the reviewable artefact is the
diff in `bundle.json`, `loss-report.*` and `conversion.json`.

### 5.4 Unknowns, named

- Rune rev pin, buildability, headless snapshot, input/scroll/popover and
  web maturity: section 3 evidence or explicitly not verified.
- Corpus percentages until G1 histogram exists; section 1 is construct
  usage, not conversion coverage.
- Drizzle query-builder lowering and better-auth session validation in
  Rust: host-binding design not yet proven; G4 gate is one procedure, not
  all ~3,110.
- Embed equivalence natively (Monaco/Tiptap/xterm/dockview/Three/xyflow):
  placeholder + named loss is the default until a surface proves otherwise.
- AOT rustc scale and interpreter frame time: measured at G6/G2, not
  estimated here.
- Whether Patrik accepts interpreter-bundle as an intermediate deliverable
  before G6: his decision, flagged in section 4.2, not assumed.
- Conversion scope roots: tracked tree is 18,242 files, of which 1,839
  `.tsx` (980 `packages/client`, 798 `plugins/`) and 15,522 `.ts` including
  1,302 test files and `.dev/` tests/scripts (measured 2027-01-01,
  `git ls-files`). The December measurement (1,312 tsx / 2,580 ts) predates
  the plugin growth and must not be reused. G1 must define inclusion roots
  (app packages + plugins) and name exclusions (tests, `.dev`, fixtures)
  with counts; converting everything tracked by default would inflate the
  bundle with code that is not the app.
