# Host bindings (issue #111)

One canonical registry: `src/convert/host.ts`. Frontend loss emission,
Workflow 1 host modules, and Workflow 2 name resolution all derive from
it. A symbol listed there is implemented in both Rust runtimes
(`src/convert/aot/support.rs` for wf2, `src/convert/aot/rt-host.ts`
appended to the generated wf1 `rt.rs`); `tests/convert-host.test.ts`
checks the table against both runtime sources and executes proof
fixtures in both workflows.

Tiers:

- **provided** — real semantics; no `convert/host-import` /
  `wf2/host-binding` loss.
- **partial** — builder/data semantics implemented; a named remainder
  (DB execution, animation playback, streams, async stdio) keeps the
  loss, and the loss message names the remainder. Per-symbol:
  `partialSymbols` in the registry; listed symbols not named there are
  fully provided even in a partial package.
- **missing** — panic stub in wf1 host modules, `host(...)` returning
  Undefined in wf2, loss naming the symbol. Never silent.

## Ranked by occurrence (integrate2 whole-tree losses, before)

`convert/host-import` 7,365 + `wf2/host-binding` 3,247 +
`aot/host-binding` 156. Top packages (host-import + wf2 occurrences):

| package | before | tier | semantics |
|---|---:|---|---|
| react | 2,188 | provided | hooks (state slots / rt::hook), elements, memo/forwardRef/lazy, createContext, Children, cloneElement |
| bun:test | 1,302 | provided | describe/test registry, expect assertions, mock/spyOn, hooks, `__run` |
| react-i18next | 1,293 | provided | `t()` resource bundles, `{{interpolation}}`, count plurals, defaultValue, namespaces |
| @tanstack/react-query | 1,068 | provided | query cache by queryKey, useQuery/useMutation/useQueryClient, invalidate/set/getQueryData |
| lucide-react | 746 | provided | Icon nodes with real SVG path data extracted from the app's node_modules |
| node:fs + node:fs/promises | 560 | partial | sync fs over std::fs, Stats, glob; streams/watch/fd ops named remainder |
| node:path | 524 | provided | POSIX join/dirname/basename/extname/resolve/relative/normalize/parse/format |
| zod | 399 | provided | schema builders + parse/safeParse with issues, coerce, transform/refine, unions, records, tuples |
| drizzle-orm + pg-core | 385 | partial | where/order/column/table builders as data; Postgres execution is the server obligation |
| @trpc/server | 270 | partial | initTRPC builder chain as data, TRPCError; transport is the axum registry |
| motion/react | 264 | partial | motion values get/set/subscribe, transform interpolation, animate settles; animation playback named remainder |
| @hugeicons/* | 221 | provided | icon data with real path data extracted at conversion time |
| lucide-animated | 145 | missing | static Icon node via icon-factory classification; animation named loss remains |
| cn | 132 | provided | clsx flattening + tailwind-merge conflict groups |
| node:crypto | 109 | partial | randomUUID/randomBytes, SHA-256 + HMAC-SHA-256 in-tree, timingSafeEqual; asymmetric/cipher named remainder |
| node:os | 90 | provided | tmpdir/homedir/hostname/platform/userInfo/meminfo/cpus |
| node:child_process | 65 | partial | spawnSync/execFileSync/execSync real; async spawn completes synchronously, named |
| react-dom | 46 | provided | createPortal node, flushSync |
| node:url / node:util | 25 | provided | file URLs, URL/URLSearchParams, promisify/callbackify/inspect/format |

Also provided: i18next, clsx, tailwind-merge, class-variance-authority.
JS globals route through the same dispatch in both runtimes
(`String(x)`, `Math.floor`, `JSON.parse/stringify`, `Object.keys`,
timers with `host_run_timers`, console, localStorage/sessionStorage,
navigator.clipboard, process.env/cwd/platform). `fetch` returns a
named not-provided response (`ok: false`, status 0) — no network in
the host binding.

Icon path data is extracted read-only from the source app's
`node_modules` at conversion time (`src/convert/host-icons.ts`):
lucide aliases resolve through the package export map
(`Trash2` → `trash.mjs`), hugeicons from per-icon data files. Icons
whose data is not found emit `wf2/icon-paths` and carry the name only.

## After (measured 2027-01-01, this track)

The full driver conversion on this branch was OOM-killed twice under
parallel-track load (exit 137) after writing `components-rust`
(438 icons with real path data in `src/icons.rs`), `functions-rust`
(185 host modules) and `server`, before the bundle/losses summary.
The numbers below are therefore measured per stage, not from one
driver run; a clean whole-tree re-run is still owed at integration.

- `convert/host-import`: **7,365 → 1,005**, measured directly:
  `convertProject(~/workspace/dockflow)` frontend over 17,365 files.
  Remaining top: drizzle-orm 275, drizzle-orm/pg-core 110, sharp 61,
  lucide-animated 53, motion/react 40, node:child_process 32,
  pdf-lib 23, jszip 20, yaml 20, gsap 18, pg 17, @tiptap/react 17,
  node:zlib 14, @monaco-editor/react 12, three 11, node:net 10,
  node:crypto 9, node:fs 8. Every remaining entry names the exact
  unprovided/partial symbols.
- `wf2/host-binding`: **3,247 → 511**, derived deterministically from
  the integrate2 `losses.json` symbol table through the registry
  (emission suppresses exactly the provided symbols; proof component
  verifies the rule end to end). Remaining top: motion/react 129
  (partial: animation playback), ogl 108, lucide-animated 92,
  gsap 32, vgpu 32, three 14, @xyflow/react 10.
- `wf2/host-constructor`: **598 → 0**. Map/Set/Date/Error/Promise/
  URL/URLSearchParams/RegExp now have real constructor + method
  semantics in both runtimes (`host_construct_obj` /
  `host_object_method`); RegExp matching stays literal-substring
  (named regex limitation). The wf1 `new Date(string)` epoch defect
  and `new Promise` pending-only special cases are removed.
- Derived total: 42,551 − 6,360 − 2,736 − 598 ≈ **32,857** losses,
  before other tracks' deltas. Not a whole-tree measurement.

## Not verified / remainders

- Identical-to-React fidelity: unchanged by this track; icon paths now
  reach Icon node attrs, but surface-rune still renders icons as a
  named loss (surface track owns drawing them).
- Query/mutation async: queryFn returning a promise cannot suspend
  (no async suspension yet); it reports `pending` with initialData.
- i18n bundles must be registered by converted init code
  (`addResourceBundle` / `host_register_translations`); locale part
  files are ordinary converted modules, not auto-loaded.
- Drizzle/tRPC execution, motion animation, fs streams, crypto
  asymmetric operations: named remainders above, losses kept.
