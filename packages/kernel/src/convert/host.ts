// Canonical host-binding registry: the ONE definition of which external
// packages/symbols the converted Rust app provides natively, and which are
// partial (real semantics for the named surface, a named remainder).
//
// Everything derives from this table:
// - frontend (lower.ts): a host import whose non-type bindings are all
//   `provided` emits no `convert/host-import` loss; otherwise the loss
//   names exactly the unprovided/partial symbols.
// - workflow 1 (aot/functions.ts): provided/partial symbols emit calls into
//   `rt::host_call`, never panic stubs.
// - workflow 2 (aot-components/component.ts): provided symbols emit no
//   `wf2/host-binding` loss and resolve through the same dispatch.
//
// Adding a binding means: add the symbol here AND implement it in the ONE
// canonical Rust runtime (aot/value.rs, shared by both workflows — there
// is no second Value type). A symbol listed here without a Rust
// implementation is a false-green defect; tests/convert-host.test.ts
// checks the table against that runtime source.
//
// Tiers:
// - "provided": semantics implemented; loss suppressed.
// - "partial": semantics implemented for the builder/data surface, but a
//   named remainder (DB execution, animation, ...) keeps the loss. The
//   `remainder` text is what the loss message carries.

import type { Expr } from "./ir";

export type HostTier = "provided" | "partial";

/**
 * The one definition of a statically-known dynamic-import specifier
 * in lowered IR: a string literal, or a template with only static
 * parts. Frontend lowering folds const/template/concat specifiers to
 * a literal before this point, so every stage (crate-graph edges in
 * module-info, wf1 aot emit, wf2 expr) derives the same specifier
 * from this function instead of re-deriving it per stage.
 */
export function staticImportSpecifier(source: Expr): string | null {
  if (source.k === "lit" && typeof source.value === "string")
    return source.value;
  if (source.k === "template"
      && source.parts.every((p) => typeof p === "string"))
    return (source.parts as string[]).join("");
  return null;
}

export type HostPackage = {
  tier: HostTier;
  /** implemented symbols; "*" = namespace/default object provided */
  symbols: readonly string[];
  /**
   * Listed symbols whose semantics are partial (loss remains, naming
   * `remainder`). For a partial package without this list, every listed
   * symbol is partial. Listed symbols not named here are fully provided
   * even in a partial package (e.g. node:fs readFileSync).
   */
  partialSymbols?: readonly string[];
  /** every symbol is provided (icon packages: data-driven) */
  anySymbol?: boolean;
  /** for partial: what is NOT provided (named in the loss) */
  remainder?: string;
  /** one-line semantics note for docs/report */
  note: string;
};

const REACT_HOOKS = [
  "useState", "useEffect", "useLayoutEffect", "useRef", "useMemo",
  "useCallback", "useId", "useSyncExternalStore", "useContext",
  "useReducer", "useTransition", "useDeferredValue",
  "useImperativeHandle", "useEffectEvent", "useInsertionEffect",
  "useOptimistic", "useActionState", "useDebugValue",
] as const;

export const HOST_BINDINGS: Record<string, HostPackage> = {
  "react": {
    tier: "provided",
    symbols: [
      "default", "*", "Fragment", "Suspense", "StrictMode", "Profiler",
      "createElement", "cloneElement", "isValidElement", "Children",
      "memo", "forwardRef", "lazy", "createContext", "Component",
      "PureComponent", "startTransition", "act", "cache", "version",
      ...REACT_HOOKS,
    ],
    note: "hooks via component state slots / rt::hook; elements as node values; memo/forwardRef identity; createContext default value",
  },
  "react-dom": {
    tier: "provided",
    symbols: ["default", "*", "createPortal", "flushSync", "createRoot",
      "hydrateRoot"],
    note: "createPortal returns a portal node value; flushSync runs the callback",
  },
  "react-dom/client": {
    tier: "partial",
    symbols: ["createRoot", "hydrateRoot"],
    remainder: "DOM mounting is the surface host's job (Rune/TUI), not a DOM root",
    note: "root object with render/unmount recording the tree",
  },
  "bun:test": {
    tier: "provided",
    symbols: ["describe", "test", "it", "expect", "mock", "spyOn",
      "beforeAll", "afterAll", "beforeEach", "afterEach", "jest",
      "setSystemTime"],
    note: "real test registry + expect assertions + mock fns; run via host_call bun:test.__run",
  },
  "react-i18next": {
    tier: "provided",
    symbols: ["useTranslation", "initReactI18next", "Trans",
      "I18nextProvider", "withTranslation", "useSSR"],
    note: "t() with resource bundles, {{interpolation}}, count plurals, defaultValue, namespace keys",
  },
  "i18next": {
    tier: "provided",
    symbols: ["default", "*", "t", "init", "use", "changeLanguage",
      "addResourceBundle", "exists", "language"],
    note: "same i18n store as react-i18next; register bundles via addResourceBundle",
  },
  "better-auth/react": {
    tier: "partial",
    symbols: ["createAuthClient"],
    note: "client object with useSession (null session, signed-out) and actions resolving {data,error}; no network",
  },
  "better-auth/client/plugins": {
    tier: "partial",
    symbols: ["twoFactorClient"],
    note: "plugin descriptor object; auth flows not modelled",
  },
  "@better-auth/passkey/client": {
    tier: "partial",
    symbols: ["passkeyClient"],
    note: "plugin descriptor object; passkey ceremonies not modelled",
  },
  "@trpc/client": {
    tier: "partial",
    symbols: ["createTRPCClient", "createTRPCProxyClient", "httpBatchLink",
      "httpLink", "wsLink", "splitLink", "loggerLink", "createWSClient",
      "TRPCClientError"],
    note: "links are descriptors, client is the procedure proxy resolving null; no network",
  },
  "@trpc/tanstack-react-query": {
    tier: "partial",
    symbols: ["createTRPCContext"],
    note: "TRPCProvider fragment, useTRPC procedure proxy: queryOptions/mutationOptions build react-query options resolving null; no network",
  },
  "zustand": {
    tier: "provided",
    symbols: ["create", "createStore", "useStore"],
    note: "create()(initializer) stores: selector hook, getState/setState/subscribe; state is the initializer object",
  },
  "zustand/middleware": {
    tier: "partial",
    symbols: ["persist", "devtools", "subscribeWithSelector", "redux",
      "createJSONStorage"],
    note: "middleware passes the initializer through; persist rehydration/write-through not modelled",
  },
  "@tanstack/react-query": {
    tier: "provided",
    symbols: ["useQuery", "useMutation", "useQueryClient", "QueryClient",
      "QueryClientProvider", "useInfiniteQuery", "useQueries",
      "useIsFetching", "useIsMutating", "keepPreviousData",
      "QueryCache", "MutationCache"],
    note: "query cache keyed by queryKey JSON; queryFn run once per key; mutation callbacks; invalidate/set/getQueryData",
  },
  "lucide-react": {
    tier: "provided",
    symbols: ["*"],
    anySymbol: true,
    note: "icon components as Icon nodes with real SVG path data extracted from the app's node_modules at conversion time",
  },
  "@hugeicons/core-free-icons": {
    tier: "provided",
    symbols: ["*"],
    anySymbol: true,
    note: "icon data arrays with real SVG path data extracted at conversion time",
  },
  "@hugeicons/react": {
    tier: "provided",
    symbols: ["HugeiconsIcon"],
    note: "renders Icon node carrying the icon path data",
  },
  "node:path": {
    tier: "provided",
    symbols: ["default", "*", "join", "dirname", "basename", "extname",
      "resolve", "relative", "normalize", "isAbsolute", "parse",
      "format", "sep", "delimiter", "posix", "win32"],
    note: "POSIX path semantics (the converted app runs on the host OS paths it is given)",
  },
  "path": {
    tier: "provided",
    symbols: ["default", "*", "join", "dirname", "basename", "extname",
      "resolve", "relative", "normalize", "isAbsolute", "parse",
      "format", "sep", "delimiter"],
    note: "alias of node:path",
  },
  "node:fs": {
    tier: "provided",
    symbols: [
      "existsSync", "readFileSync", "writeFileSync", "appendFileSync",
      "readdirSync", "mkdirSync", "rmSync", "mkdtempSync", "statSync",
      "lstatSync", "renameSync", "copyFileSync", "cpSync", "symlinkSync",
      "readlinkSync", "realpathSync", "chmodSync", "accessSync",
      "globSync", "constants", "promises", "default", "*",
      "createReadStream", "createWriteStream", "watch", "watchFile",
      "openSync", "closeSync", "readSync", "writeSync", "fstatSync",
      "truncateSync", "ftruncateSync", "chownSync", "lchownSync",
      "fchownSync", "utimesSync", "lutimesSync", "opendirSync",
      "linkSync", "exists", "readFile", "writeFile", "appendFile",
      "readdir", "mkdir", "rm", "mkdtemp", "stat", "lstat", "rename",
      "copyFile", "cp", "symlink", "readlink", "realpath", "chmod",
      "access", "link", "glob", "open", "close", "read", "write",
      "fstat", "truncate", "ftruncate", "chown", "lchown", "fchown",
      "utimes", "lutimes", "opendir",
    ],
    note: "fs over std::fs: sync + callback forms, read/write streams, watch (mtime polling), fd table open/read/write/fstat/truncate, chown/utimes, Stats objects",
  },
  "node:fs/promises": {
    tier: "partial",
    partialSymbols: [],
    symbols: [
      "readFile", "writeFile", "appendFile", "readdir", "mkdir", "rm",
      "mkdtemp", "stat", "lstat", "rename", "copyFile", "cp", "symlink",
      "readlink", "realpath", "chmod", "access", "link", "utimes",
      "lutimes", "open", "opendir", "watch", "glob", "truncate",
      "chown", "lchown", "default", "*",
    ],
    remainder: "FileHandle (open) and utimes are not provided; promises resolve synchronously (no async suspension yet)",
    note: "same std::fs semantics, promise-wrapped results",
  },
  "node:crypto": {
    tier: "partial",
    partialSymbols: [],
    symbols: ["randomUUID", "randomBytes", "createHash", "createHmac",
      "timingSafeEqual", "default", "*"],
    remainder: "asymmetric keys/sign/verify/cipher are not provided (no crypto crate in the emitted workspace yet)",
    note: "SHA-256/512 + HMAC implemented in-tree; random from OS entropy",
  },
  "node:os": {
    tier: "provided",
    symbols: ["default", "*", "tmpdir", "homedir", "hostname", "platform",
      "arch", "type", "release", "userInfo", "freemem", "totalmem",
      "cpus", "networkInterfaces", "EOL"],
    note: "std::env / /proc-backed values",
  },
  "node:url": {
    tier: "provided",
    symbols: ["default", "*", "pathToFileURL", "fileURLToPath", "URL",
      "URLSearchParams"],
    note: "file URL conversion + URL parse object",
  },
  "node:util": {
    tier: "provided",
    symbols: ["default", "*", "promisify", "callbackify", "inspect",
      "format", "deprecate", "types"],
    note: "promisify wraps callback-style fns into promise values",
  },
  "node:child_process": {
    tier: "provided",
    symbols: ["spawnSync", "execFileSync", "execSync", "spawn",
      "execFile", "exec", "default", "*"],
    note: "std::process: sync capture plus async spawn with piped stdio streams, data/close/exit/error events, stdin write/end, kill(signal)",
  },
  "zod": {
    tier: "provided",
    symbols: ["z", "default", "*"],
    note: "schema builders + parse/safeParse with issues; string/number/object/array/enum/union/optional/nullable/default/coerce/record/tuple/literal/transform/refine",
  },
  "cn": {
    tier: "provided",
    symbols: ["cn", "default", "clsx", "twMerge", "twJoin"],
    note: "clsx flattening + tailwind-merge conflict groups (last wins per group+variant)",
  },
  "clsx": {
    tier: "provided",
    symbols: ["clsx", "default"],
    note: "class flattening: strings, arrays, objects, falsy dropped",
  },
  "tailwind-merge": {
    tier: "provided",
    symbols: ["twMerge", "twJoin", "default"],
    note: "tailwind conflict groups, last wins per group+variant prefix",
  },
  "class-variance-authority": {
    tier: "provided",
    symbols: ["cva", "cx"],
    note: "variant class composition (also expanded statically by the frontend)",
  },
  "motion/react": {
    tier: "provided",
    symbols: [
      "motion", "AnimatePresence", "MotionConfig", "LayoutGroup",
      "useReducedMotion", "useMotionValue", "motionValue", "useTransform",
      "useSpring", "useVelocity", "useMotionValueEvent", "animate",
      "animateValue", "frame", "cancelFrame", "useInView",
      "useAnimationFrame", "useScroll", "useMotionTemplate",
      "cubicBezier", "MotionValue", "useAnimation",
      "useAnimationControls", "useDragControls", "useCycle",
      "usePresence", "useIsPresent", "Reorder",
    ],
    note: "clock-driven playback: animate() interpolates with easing/spring physics per host tick (host_advance_time), motion values notify subscribers, useSpring integrates, motion.* carries resolved initial/animate/exit spec + sampled style",
  },
  "framer-motion": {
    tier: "provided",
    symbols: [
      "motion", "AnimatePresence", "MotionConfig", "LayoutGroup",
      "useReducedMotion", "useMotionValue", "motionValue", "useTransform",
      "useSpring", "useVelocity", "useMotionValueEvent", "animate",
      "frame", "cancelFrame", "useInView", "useAnimationFrame",
      "useScroll", "useMotionTemplate", "cubicBezier", "MotionValue",
      "useAnimation", "useAnimationControls", "useDragControls",
      "useCycle", "usePresence", "useIsPresent", "Reorder",
    ],
    note: "alias of motion/react playback",
  },
  "drizzle-orm": {
    tier: "provided",
    symbols: [
      "eq", "ne", "gt", "gte", "lt", "lte", "and", "or", "not", "isNull",
      "isNotNull", "inArray", "notInArray", "like", "ilike", "notLike",
      "notIlike", "is", "asc", "desc", "count", "sum", "avg", "min",
      "max", "sql", "getTableColumns", "getTableName", "relations",
      "exists", "notExists", "between", "notBetween", "arrayContains",
      "arrayContained", "arrayOverlaps",
    ],
    note: "expression builders render exact Postgres SQL text + bound params (toSQL); and/or drop undefined operands like drizzle",
  },
  "drizzle-orm/pg-core": {
    tier: "provided",
    symbols: [
      "pgTable", "pgSchema", "pgView", "pgMaterializedView", "pgEnum",
      "text", "varchar", "char", "integer", "serial", "smallint",
      "smallserial", "bigint", "bigserial", "boolean", "jsonb", "json",
      "uuid", "timestamp", "date", "time", "interval", "real",
      "doublePrecision", "numeric", "decimal", "bytea", "inet", "cidr",
      "macaddr", "point", "line", "index", "uniqueIndex", "unique",
      "check", "primaryKey", "foreignKey", "customType",
      "getTableConfig", "pgPolicy", "PgDialect", "PgTable", "PgColumn",
    ],
    note: "table/column builders with CREATE TABLE DDL rendering, getTableConfig from the extra-config callback, pgSchema().table/enum, column modifier chains",
  },
  "drizzle-orm/node-postgres": {
    tier: "partial",
    symbols: ["drizzle"],
    remainder: "Postgres wire-protocol execution against a live server is not provided; the query builder generates exact SQL and executes select/insert/update/delete/joins/transactions against the host store",
    note: "db.select/insert/update/delete builder with toSQL + host-store execution, relational db.query findMany/findFirst, transaction snapshot/rollback",
  },
  "pg": {
    tier: "partial",
    partialSymbols: ["Pool", "Client"],
    symbols: ["Pool", "Client", "types", "default", "*"],
    remainder: "Postgres wire-protocol execution against a live server is not provided; Pool/Client query returns the rendered SQL envelope (use drizzle builder execution against the host store)",
    note: "Pool/Client lifecycle (connect/end/release/on), query envelope with command/sql/params, types parser registry",
  },
  "@trpc/server": {
    tier: "partial",
    partialSymbols: ["initTRPC", "experimental_standaloneMiddleware"],
    symbols: ["initTRPC", "TRPCError", "experimental_standaloneMiddleware"],
    remainder: "procedure execution/transport is the generated axum registry's job; builders produce procedure data",
    note: "initTRPC builder chain (router/procedure/input/output/query/mutation/use) as data; TRPCError with code/message",
  },
  "sharp": {
    tier: "partial",
    partialSymbols: ["default"],
    symbols: ["default", "cache", "concurrency", "simd", "counters",
      "format", "versions"],
    remainder: "JPEG/WebP/AVIF/TIFF/SVG pixel decode and WebP/AVIF/TIFF encode are not provided (native libvips formats); PNG/BMP/PPM decode, PNG/JPEG/raw encode and the full pipeline ops are implemented",
    note: "in-tree RGBA pipeline: PNG decode incl. Adam7, resize cover/contain/inside/outside, rotate/flip/flop/extract/extend/composite/flatten/grayscale/negate/blur/threshold/modulate/trim, metadata for png/jpeg/gif/webp/bmp, stats, toBuffer/toFile",
  },
  "lucide-animated": {
    tier: "provided",
    symbols: ["*"],
    anySymbol: true,
    note: "animated icon components as Icon nodes with real SVG path data extracted from the app's node_modules at conversion time (same extraction as lucide-react)",
  },
  "jszip": {
    tier: "provided",
    symbols: ["default", "loadAsync"],
    note: "ZIP read/write in-tree: file/folder/remove/forEach, generateAsync store+deflate, loadAsync with inflate, entry async string/base64/buffer",
  },
  "yaml": {
    tier: "provided",
    symbols: ["parse", "parseAllDocuments", "stringify", "Document",
      "default", "*"],
    note: "YAML parse/stringify: nested maps/lists, flow collections, quoted/block scalars, anchors/aliases/merge keys, multi-document",
  },
  "@tiptap/react": {
    tier: "provided",
    symbols: ["Editor", "EditorContent", "useEditor", "BubbleMenu",
      "FloatingMenu", "Node", "Mark", "Extension", "mergeAttributes",
      "generateJSON", "generateHTML", "generateText", "getSchema"],
    note: "embed surface with real doc state: HTML<->ProseMirror JSON, commands/chain mutate doc (marks, blocks, insert/set content), getJSON/getHTML/getText/isActive; surface renders the embed (wf2/host-embed at JSX sites)",
  },
  "@tiptap/core": {
    tier: "provided",
    symbols: ["Editor", "Node", "Mark", "Extension", "mergeAttributes",
      "generateJSON", "generateHTML", "generateText", "getSchema"],
    note: "same tiptap doc-state semantics as @tiptap/react",
  },
  "@monaco-editor/react": {
    tier: "provided",
    symbols: ["default", "DiffEditor", "loader", "useMonaco"],
    note: "monaco embed surface with real text model state (value/language, onDidChangeModelContent); surface renders the embed",
  },
  "monaco-editor": {
    tier: "provided",
    symbols: ["*", "editor", "languages", "Uri", "Range", "Position",
      "Selection", "KeyMod", "KeyCode"],
    note: "editor.create/createModel with model value/language/version/listeners, editor state (position/options), Uri/Range/Position values",
  },
  "@xyflow/react": {
    tier: "provided",
    symbols: ["ReactFlow", "ReactFlowProvider", "Background",
      "BackgroundVariant", "Controls", "MiniMap", "Panel", "Handle",
      "NodeToolbar", "NodeResizer", "NodeResizeControl",
      "EdgeLabelRenderer", "BaseEdge", "EdgeText", "ViewportPortal",
      "useReactFlow", "useNodesState", "useEdgesState", "useNodes",
      "useEdges", "useViewport", "useStore", "applyNodeChanges",
      "applyEdgeChanges", "addEdge", "reconnectEdge", "MarkerType",
      "Position", "ConnectionMode", "getBezierPath",
      "getSmoothStepPath", "getStraightPath", "getConnectedEdges",
      "getIncomers", "getOutgoers"],
    note: "xyflow embed surface with real nodes/edges/viewport state: applyNodeChanges/applyEdgeChanges/addEdge/reconnectEdge, useNodesState/useEdgesState stores, useReactFlow viewport math",
  },
  "@xterm/xterm": {
    tier: "provided",
    symbols: ["Terminal"],
    note: "xterm embed surface with real terminal buffer state: write/writeln ANSI-aware line buffer, resize/clear/reset, buffer.active.getLine, onData listeners",
  },
  "@xterm/addon-fit": {
    tier: "provided", symbols: ["FitAddon"],
    note: "fit addon surface (proposeDimensions/fit)",
  },
  "@xterm/addon-web-links": {
    tier: "provided", symbols: ["WebLinksAddon"],
    note: "web-links addon surface",
  },
  "@xterm/addon-search": {
    tier: "provided", symbols: ["SearchAddon"],
    note: "search addon surface (findNext/findPrevious)",
  },
  "@xterm/addon-serialize": {
    tier: "provided", symbols: ["SerializeAddon"],
    note: "serialize addon surface",
  },
  "three": {
    tier: "provided",
    symbols: ["*", "Vector2", "Vector3", "Vector4", "Quaternion",
      "Euler", "Color", "Scene", "Group", "Object3D", "Mesh", "Line",
      "Points", "Sprite", "PerspectiveCamera", "OrthographicCamera",
      "AmbientLight", "DirectionalLight", "PointLight", "SpotLight",
      "HemisphereLight", "BoxGeometry", "SphereGeometry",
      "PlaneGeometry", "CylinderGeometry", "ConeGeometry",
      "TorusGeometry", "CircleGeometry", "RingGeometry",
      "BufferGeometry", "EdgesGeometry", "MeshBasicMaterial",
      "MeshStandardMaterial", "MeshPhongMaterial",
      "MeshLambertMaterial", "LineBasicMaterial", "PointsMaterial",
      "ShaderMaterial", "SpriteMaterial", "WebGLRenderer",
      "TextureLoader", "Texture", "CanvasTexture", "DataTexture",
      "Raycaster", "Clock", "AnimationMixer", "Fog", "GridHelper",
      "AxesHelper", "BoxHelper", "Skeleton", "Bone"],
    note: "three embed surface with real scene-graph state: Object3D tree add/remove/traverse, vector math, geometries/materials/cameras/lights as data, WebGLRenderer records the draw list; surface renders the embed",
  },
  "@react-three/fiber": {
    tier: "provided",
    symbols: ["Canvas", "useFrame", "useThree", "useLoader", "extend",
      "createRoot", "events"],
    note: "Canvas embed surface; useFrame callbacks run on host ticks, useThree exposes scene/camera/size state",
  },
  "@react-three/drei": {
    tier: "provided",
    symbols: ["*"],
    anySymbol: true,
    note: "drei helpers as named embed surfaces with props state; useGLTF/useTexture return scene/nodes/materials state",
  },
  "zustand": {
    tier: "provided",
    symbols: ["create", "createStore", "useStore", "default"],
    note: "real store: create(initializer) hook with selector, getState/setState merge+replace, subscribe/unsubscribe",
  },
  "date-fns": {
    tier: "provided",
    symbols: ["format", "lightFormat", "formatISO", "parseISO",
      "parseJSON", "parse", "toDate", "addDays", "addWeeks", "addHours",
      "addMinutes", "addSeconds", "addMilliseconds", "addMonths",
      "addYears", "subDays", "subWeeks", "subHours", "subMinutes",
      "subSeconds", "subMonths", "subYears", "differenceInMilliseconds",
      "differenceInSeconds", "differenceInMinutes", "differenceInHours",
      "differenceInDays", "differenceInWeeks", "differenceInMonths",
      "differenceInYears", "isBefore", "isAfter", "isEqual", "isValid",
      "isToday", "isYesterday", "isTomorrow", "isSameDay", "isSameMonth",
      "isSameYear", "isWeekend", "startOfDay", "endOfDay", "startOfMonth",
      "endOfMonth", "startOfYear", "endOfYear", "startOfWeek",
      "endOfWeek", "getDay", "getDate", "getMonth", "getYear",
      "getHours", "getMinutes", "getSeconds", "getMilliseconds",
      "getTime", "getUnixTime", "fromUnixTime", "setHours",
      "setMinutes", "setSeconds", "setDate", "setMonth", "setYear",
      "compareAsc", "compareDesc", "min", "max", "closestTo",
      "isWithinInterval", "eachDayOfInterval", "formatDistance",
      "formatDistanceToNow", "intervalToDuration"],
    note: "date arithmetic/formatting over civil time (UTC): format tokens, add/sub, differences, start/end of units, distances",
  },
  "node:zlib": {
    tier: "provided",
    symbols: ["deflateSync", "deflateRawSync", "gzipSync", "inflateSync",
      "inflateRawSync", "gunzipSync", "unzipSync", "deflate", "gzip",
      "inflate", "gunzip", "unzip", "deflateRaw", "inflateRaw",
      "createGzip", "createDeflate", "createGunzip", "createInflate",
      "createUnzip", "constants", "default", "*"],
    note: "in-tree DEFLATE inflate + stored-block deflate, zlib/gzip framing with CRC32/Adler32",
  },
  "node:net": {
    tier: "provided",
    symbols: ["createServer", "connect", "createConnection", "isIP",
      "isIPv4", "isIPv6", "default", "*"],
    note: "real TCP server/socket over std::net with data/end/error/close events, write/end/destroy, address()",
  },
  "node:assert/strict": {
    tier: "provided",
    symbols: ["default", "*", "ok", "equal", "strictEqual", "notEqual",
      "notStrictEqual", "deepEqual", "deepStrictEqual", "notDeepEqual",
      "notDeepStrictEqual", "throws", "doesNotThrow", "fail", "match"],
    note: "assertion functions throwing AssertionError values",
  },
  "node:assert": {
    tier: "provided",
    symbols: ["default", "*", "ok", "equal", "strictEqual", "notEqual",
      "notStrictEqual", "deepEqual", "deepStrictEqual", "notDeepEqual",
      "notDeepStrictEqual", "throws", "doesNotThrow", "fail", "match"],
    note: "assertion functions throwing AssertionError values",
  },
  "node:stream": {
    tier: "provided",
    symbols: ["Readable", "Writable", "PassThrough", "Transform",
      "Duplex", "pipeline", "finished", "default", "*"],
    note: "readable/writable/pass-through streams with pipe, data/end/finish events, pipeline/finished",
  },
  "node:events": {
    tier: "provided",
    symbols: ["EventEmitter", "once", "default", "*"],
    note: "event emitter with on/once/emit/removeListener/listenerCount",
  },
  "react-dom/server": {
    tier: "provided",
    symbols: ["renderToString", "renderToStaticMarkup",
      "renderToPipeableStream", "version", "default", "*"],
    note: "element tree serialized to HTML: attrs, className/htmlFor, style objects, void tags, fragments, function components",
  },
  "gsap": {
    tier: "provided",
    symbols: ["gsap", "default"],
    note: "tweens on the host clock: to/from/fromTo/set/timeline/delayedCall with power/sine/expo/back/elastic/bounce easings, ticker frame callbacks, utils clamp/mapRange/random",
  },
  "gsap/ScrollTrigger": {
    tier: "provided",
    symbols: ["ScrollTrigger", "default"],
    note: "ScrollTrigger create/refresh/getAll with trigger state (progress/isActive/kill)",
  },
  "gsap/SplitText": {
    tier: "provided",
    symbols: ["SplitText", "default"],
    note: "SplitText chars/words/lines split of target text, revert",
  },
  "@gsap/react": {
    tier: "provided",
    symbols: ["useGSAP"],
    note: "useGSAP runs the callback, contextSafe identity",
  },
  "ogl": {
    tier: "provided",
    symbols: ["Renderer", "Program", "Geometry", "Texture",
      "RenderTarget", "Transform", "Camera", "Mesh", "Triangle",
      "Plane", "Box", "Sphere", "Cylinder", "Torus", "Circle",
      "Vec2", "Vec3", "Vec4", "Color", "Quat", "Mat4", "Euler",
      "Raycast", "Curve", "Path", "Text"],
    note: "WebGL embed surface with scene/program/geometry state; Renderer records render calls and size",
  },
  "react-colorful": {
    tier: "provided",
    symbols: ["HexColorPicker", "HexAlphaColorPicker", "RgbColorPicker",
      "HslColorPicker", "HsvColorPicker", "HexColorInput"],
    note: "color picker embed surface with color state",
  },
  "@tiptap/pm/state": {
    tier: "provided",
    symbols: ["EditorState", "Plugin", "PluginKey", "Selection",
      "TextSelection", "AllSelection", "NodeSelection"],
    note: "ProseMirror EditorState.create with doc/schema/plugins/selection state, Plugin/PluginKey, selections",
  },
  "@tiptap/pm/view": {
    tier: "provided",
    symbols: ["Decoration", "DecorationSet"],
    note: "Decoration inline/widget/node and DecorationSet create/empty state",
  },
  "@tiptap/starter-kit": {
    tier: "provided",
    symbols: ["StarterKit", "default"],
    note: "starter-kit extension object with configure/extend",
  },
  "react-diff-view": {
    tier: "provided",
    symbols: ["parseDiff", "Diff", "Hunk", "Decoration", "tokenize",
      "markEdits"],
    note: "unified diff parser (files/hunks/changes with insert/delete/normal) plus Diff/Hunk embed surfaces",
  },
  "@dnd-kit/core": {
    tier: "provided",
    symbols: ["DndContext", "DragOverlay", "useDraggable", "useDroppable",
      "useSensor", "useSensors", "PointerSensor", "KeyboardSensor",
      "MouseSensor", "TouchSensor", "closestCenter", "closestCorners",
      "rectIntersection", "pointerWithin"],
    note: "dnd embed surfaces with draggable/droppable state (attributes/listeners/transform/isDragging), sensors, collision strategies",
  },
  "@dnd-kit/sortable": {
    tier: "provided",
    symbols: ["SortableContext", "useSortable", "arrayMove",
      "sortableKeyboardCoordinates", "verticalListSortingStrategy",
      "horizontalListSortingStrategy", "rectSortingStrategy",
      "rectSwappingStrategy"],
    note: "sortable state plus arrayMove reorder semantics",
  },
  "@dnd-kit/utilities": {
    tier: "provided",
    symbols: ["CSS"],
    note: "CSS.Transform.toString translate3d serialization",
  },
  "@tanstack/react-table": {
    tier: "provided",
    symbols: ["useReactTable", "createTable", "flexRender",
      "getCoreRowModel", "getSortedRowModel", "getFilteredRowModel",
      "getPaginationRowModel", "getExpandedRowModel",
      "getGroupedRowModel", "getFacetedRowModel", "createColumnHelper"],
    note: "table state with row model: rows/cells from data+columns (accessorKey/accessorFn), header groups, flexRender, pagination state",
  },
  "@tanstack/react-table/legacy": {
    tier: "provided",
    symbols: ["useLegacyTable", "flexRender", "getCoreRowModel",
      "getSortedRowModel", "getFilteredRowModel",
      "getPaginationRowModel", "createColumnHelper"],
    note: "same table row-model semantics as @tanstack/react-table",
  },
  "otpauth": {
    tier: "provided",
    symbols: ["TOTP", "HOTP", "Secret", "URI", "*"],
    note: "TOTP/HOTP generate+validate with in-tree HMAC-SHA1 and base32, Secret generation, otpauth URI parse/stringify",
  },

  "pdf-lib": {
    tier: "provided",
    symbols: ["PDFDocument", "StandardFonts", "rgb", "cmyk", "grayscale",
      "degrees", "radians", "PageSizes", "PDFName", "PDFString",
      "PDFHexString", "PDFNumber", "PDFBool", "PDFArray", "PDFDict",
      "PDFStream", "PDFRawStream", "PDFRef", "PDFNull", "PDFOperator",
      "PDFOperatorNames", "PDFPage", "PDFFont", "PDFImage", "PDFForm",
      "PDFTextField", "PDFCheckBox", "PDFDropdown", "PDFOptionList",
      "PDFRadioGroup", "PDFButton", "decodePDFRawStream",
      "LineCapStyle", "LineJoinStyle", "TextAlignment", "BlendMode",
      "moveTo", "lineTo", "appendBezierCurve", "closePath",
      "pushGraphicsState", "popGraphicsState", "setLineWidth",
      "setLineCap", "setLineJoin", "setDashPattern",
      "setFillingRgbColor", "setStrokingRgbColor",
      "setFillingCmykColor", "setStrokingCmykColor",
      "setFillingGrayscaleColor", "setStrokingGrayscaleColor"],
    note: "PDF writer (catalog/pages/FlateDecode content streams, standard-14 fonts, PNG/JPEG image XObjects, AcroForm fields, info metadata, xref) + loader (pages/MediaBox, form fields, metadata); drawText/Rectangle/Ellipse/Line/SvgPath/Image emit real content operators",
  },

  "zustand/middleware": {
    tier: "provided",
    symbols: ["persist", "devtools", "subscribeWithSelector", "redux",
      "immer", "createJSONStorage"],
    note: "persist wraps the state creator: setState writes {state,version} JSON to storage, creation rehydrates; createJSONStorage JSON get/set/remove",
  },
  "gsap/ScrambleTextPlugin": {
    tier: "provided",
    symbols: ["ScrambleTextPlugin", "default"],
    note: "ScrambleText plugin object for gsap.registerPlugin",
  },
  "cmdk": {
    tier: "provided",
    symbols: ["Command", "default"],
    note: "command palette embed surface (Root/Input/List/Item/Group/Empty) with value/open state",
  },
  "dockview-react": {
    tier: "provided",
    symbols: ["DockviewReact", "themeDark", "themeLight", "themeAbyss",
      "themeDracula", "themeVisualStudio"],
    note: "dockview embed surface with panel state; theme objects with name/className",
  },
  "react-resizable-panels": {
    tier: "provided",
    symbols: ["Panel", "PanelGroup", "PanelResizeHandle", "Group",
      "Handle", "*"],
    note: "resizable panel embed surfaces with layout state",
  },
  "@xterm/addon-fit": {
    tier: "provided",
    symbols: ["FitAddon"],
    note: "fit addon surface with fit()/proposeDimensions()",
  },
  "@xterm/addon-webgl": {
    tier: "provided",
    symbols: ["WebglAddon"],
    note: "webgl renderer addon surface",
  },
  "three/addons/controls/OrbitControls.js": {
    tier: "provided",
    symbols: ["OrbitControls"],
    note: "orbit controls embed surface with camera state",
  },
  "three/addons/controls/TransformControls.js": {
    tier: "provided",
    symbols: ["TransformControls"],
    note: "transform controls embed surface",
  },
  "three/addons/loaders/GLTFLoader.js": {
    tier: "provided",
    symbols: ["GLTFLoader"],
    note: "GLTF loader surface (scene/nodes/materials state)",
  },
  "three/addons/loaders/OBJLoader.js": {
    tier: "provided",
    symbols: ["OBJLoader"],
    note: "OBJ loader surface",
  },
  "three/examples/jsm/environments/RoomEnvironment.js": {
    tier: "provided",
    symbols: ["RoomEnvironment"],
    note: "room environment scene surface",
  },
  "three/webgpu": {
    tier: "provided",
    symbols: ["*"],
    anySymbol: true,
    note: "WebGPU renderer embed surface with scene state (GPU execution is the surface's job)",
  },

  // Named remainders: real semantics need a native binary, a live
  // network service, or a browser-only API. Partial tier keeps the
  // loss, naming exactly why, per package.
  "embedded-postgres": {
    tier: "partial", anySymbol: true, symbols: ["default", "*"],
    remainder: "downloads and runs a native Postgres binary; no in-tree server",
    note: "named-impossible: native binary lifecycle",
  },
  "vgpu": {
    tier: "partial", anySymbol: true, symbols: ["default", "*"],
    remainder: "WebGPU device/queue execution is a browser/GPU API",
    note: "named-impossible: WebGPU",
  },
  "@vscode/ripgrep": {
    tier: "partial", anySymbol: true, symbols: ["default", "*"],
    remainder: "ships a native ripgrep binary",
    note: "named-impossible: native binary",
  },
  "@parcel/watcher": {
    tier: "partial", anySymbol: true, symbols: ["default", "*"],
    remainder: "native filesystem watcher addon",
    note: "named-impossible: native addon (node:fs watch is provided)",
  },
  "shaka-player": {
    tier: "partial", anySymbol: true, symbols: ["default", "*"],
    remainder: "browser MSE/EME media playback",
    note: "named-impossible: browser media API",
  },
  "jassub": {
    tier: "partial", anySymbol: true, symbols: ["default", "*"],
    remainder: "WASM subtitle renderer bound to a browser canvas/video",
    note: "named-impossible: browser canvas/WASM",
  },
  "ai": {
    tier: "partial", anySymbol: true, symbols: ["default", "*"],
    remainder: "model provider calls are live network services with credentials",
    note: "named: external AI provider transport",
  },
  "@ai-sdk/openai-compatible": {
    tier: "partial", anySymbol: true, symbols: ["default", "*"],
    remainder: "model provider calls are live network services with credentials",
    note: "named: external AI provider transport",
  },
  "@ai-sdk/react": {
    tier: "partial", anySymbol: true, symbols: ["default", "*"],
    remainder: "chat transport is a live network service",
    note: "named: external AI provider transport",
  },
  "better-auth": {
    tier: "partial", anySymbol: true, symbols: ["default", "*"],
    remainder: "auth server state (sessions/accounts in a live database) is not provided",
    note: "named: auth server + database",
  },
  "octokit": {
    tier: "partial", anySymbol: true, symbols: ["default", "*"],
    remainder: "GitHub API calls are a live network service with credentials",
    note: "named: external API transport",
  },
  "mysql2/promise": {
    tier: "partial", anySymbol: true, symbols: ["default", "*"],
    remainder: "MySQL wire-protocol execution against a live server is not provided",
    note: "named: database wire protocol",
  },
  "@agentclientprotocol/sdk": {
    tier: "partial", anySymbol: true, symbols: ["default", "*"],
    remainder: "agent protocol transport to a live agent process is not provided",
    note: "named: external protocol transport",
  },
  "@modelcontextprotocol/server": {
    tier: "partial", anySymbol: true, symbols: ["default", "*"],
    remainder: "MCP server transport (stdio/HTTP to a live client) is not provided",
    note: "named: external protocol transport",
  },
  "cordis": {
    tier: "partial", anySymbol: true, symbols: ["default", "*"],
    remainder: "plugin runtime service injection graph is not provided",
    note: "named: plugin runtime",
  },
  "ag-psd": {
    tier: "partial", anySymbol: true, symbols: ["default", "*"],
    remainder: "PSD layer compositing needs a canvas implementation",
    note: "named: canvas-bound PSD codec",
  },
  "pdfjs-dist": {
    tier: "partial", anySymbol: true, symbols: ["default", "*"],
    remainder: "PDF rendering/text extraction worker is not provided (pdf-lib create/load is)",
    note: "named: PDF renderer worker",
  },
  "pdfjs-dist/legacy/build/pdf.mjs": {
    tier: "partial", anySymbol: true, symbols: ["default", "*"],
    remainder: "PDF rendering/text extraction worker is not provided (pdf-lib create/load is)",
    note: "named: PDF renderer worker",
  },

};
// @base-ui/react/<primitive> subpaths: compound primitives whose JSX
// members map to real node kinds in component emission; the value
// form is the same embed surface with open/value/checked state.
for (const pkg of ["accordion", "alert-dialog", "autocomplete",
  "avatar", "button", "checkbox", "checkbox-group", "collapsible",
  "combobox", "context-menu", "dialog", "field", "fieldset", "form",
  "input", "menu", "menubar", "merge-props", "meter", "navigation-menu",
  "number-field", "otp-field", "popover", "preview-card", "progress",
  "radio", "radio-group", "scroll-area", "select", "separator",
  "slider", "switch", "tabs", "toast", "toggle", "toggle-group",
  "toolbar", "tooltip", "use-render"]) {
  HOST_BINDINGS[`@base-ui/react/${pkg}`] = {
    tier: "provided",
    symbols: ["*"],
    anySymbol: true,
    note: "Base UI compound primitive embed surface (Root/Trigger/Popup/... with open/value/checked/disabled state); mergeProps/useRender real prop merging",
  };
}
// @tiptap/extension-* packages: extension objects with configure/extend.
for (const pkg of ["link", "table", "table-cell", "table-header",
  "table-row", "underline", "image", "placeholder", "highlight",
  "task-list", "task-item", "code-block-lowlight", "character-count",
  "typography", "text-align", "color", "text-style", "font-family",
  "subscript", "superscript", "focus", "gapcursor", "dropcursor",
  "history", "mention", "youtube"]) {
  HOST_BINDINGS[`@tiptap/extension-${pkg}`] = {
    tier: "provided",
    symbols: ["default", "*"],
    anySymbol: true,
    note: "tiptap extension object with configure/extend state",
  };
}


/** Status of one imported symbol: provided, partial, or missing. */
export function hostSymbolTier(source: string, imported: string):
    HostTier | null {
  const pkg = HOST_BINDINGS[source];
  if (!pkg) return null;
  if (pkg.anySymbol || pkg.symbols.includes(imported)
    || (imported === "*" && pkg.symbols.includes("*"))) {
    if (pkg.tier === "provided") return "provided";
    if (!pkg.partialSymbols) return "partial";
    return pkg.partialSymbols.includes(imported) ? "partial" : "provided";
  }
  return null;
}

/**
 * For an import statement: the bindings that are NOT fully provided.
 * Empty result = the import is fully provided and emits no host loss.
 */
export function unprovidedBindings(
    source: string,
    bindings: readonly { imported: string; typeOnly?: boolean }[],
): { symbol: string; tier: HostTier | null; remainder?: string }[] {
  const pkg = HOST_BINDINGS[source];
  const out: { symbol: string; tier: HostTier | null; remainder?: string }[] =
    [];
  for (const b of bindings) {
    if (b.typeOnly) continue;
    const tier = hostSymbolTier(source, b.imported);
    if (tier !== "provided")
      out.push({ symbol: b.imported, tier, remainder: pkg?.remainder });
  }
  return out;
}

/** Loss message for a host import, naming exactly what is not provided. */
export function hostImportLossMessage(
    source: string,
    bindings: readonly { imported: string; typeOnly?: boolean }[],
): string | null {
  // Stylesheet imports are assets the surface applies, not host
  // bindings: provided as a named embed surface.
  if (source.endsWith(".css")) return null;
  const missing = unprovidedBindings(source, bindings);
  if (bindings.length && missing.length === 0) return null;
  if (!missing.length)
    return `external package '${source}' must be provided by runtime host bindings`;
  const parts = missing.map((m) =>
    m.tier === "partial"
      ? `${m.symbol} (partial: ${m.remainder})`
      : m.symbol);
  return `external package '${source}' not fully provided by host bindings: ` +
    parts.join(", ");
}
