# TSX -> Rune IR / Rust (drop-in transpiler)

This is a drop-in transpiler for existing React-style TSX: the component
source stays as written, and the output is Rune IR (plain JSON, schema
`slop.rune/1`) plus self-contained Rust with no crate dependencies. It is
not a shell, not a renderer, and not a parity claim about any existing
app. Anything outside the subset below is a named T2 refusal in the loss
report (`slop.loss/1`), never a silent rewrite and never a guess.

## Use

Library:

```ts
import { transpileTsx, tryTranspileTsx } from "slop"; // src/index.ts

const { ir, rust, report } = transpileTsx(source, {
  // Rust bindings for imported helpers (see Registry below)
  registry: [
    { ts: "formatDate", rust: "crate::dates::format_date",
      pure: true, returns: { kind: "string" } },
  ],
});
```

`transpileTsx` throws `Refusal` (with `.report` attached) when any T2
construct is present; `tryTranspileTsx` returns `{ refused: true, report }`
instead. `allowLossy: true` emits best-effort Rust with explicit
placeholders while the report still names every T2 construct.

CLI:

```
bun src/cli.ts tsx-rune Component.tsx [--out component.rs] [--ir]
                       [--allow-lossy] [--report]
```

Exit codes follow the rest of the CLI: 0 ok, 1 usage/IO, 2 refused.
`--ir` prints the Rune IR JSON instead of Rust. The report goes to stderr
with `--report`, and always on refusal.

A worked example lives in `examples/tsx-rune/Counter.tsx` with its
generated `Counter.rs` committed next to it; a test fails if the two
drift apart.

## What the Rust looks like

For each component the emitter produces a props struct (`CounterProps`),
a component struct holding the props and one field per `useState` /
`useRef`, and an `impl` with three kinds of methods:

- `new(props)` — state fields initialized from the hook initializers,
  which may read props.
- `render(&self) -> RuneNode` — derived values recomputed, then the JSX
  tree as `RuneNode` values: tag, attributes, resolved Tailwind style
  declarations, variant styles (`hover:` etc. kept separate), the
  verbatim `class_name`, event names with handler names, children, key.
- `dispatch(&mut self, handler: &str, event: RuneEvent) -> bool` — routes
  a handler name from a rendered node to the handler method. Inline
  arrow handlers become generated methods (`on_click_0`, ...); named
  handlers and callback props keep their names.

`RuneNode` and `RuneEvent` are emitted into every output file, so the
result compiles with a bare `rustc --edition 2021` and no dependencies.
A host (native, web, TUI, CLI) consumes the node tree and feeds events
back through `dispatch`; building that host is deliberately not part of
this slice.

Types map as: `number` -> `f64`, `string` -> `String`, `boolean` ->
`bool`, `T[]` -> `Vec<T>`, `T | null` and optional props/fields ->
`Option<T>`, an interface declared in the same file -> a struct with the
same fields, `ReactNode` -> `RuneNode`, and a callback prop type
`() => void` / `(value: string) => void` -> a Rust `fn` pointer
(`Option<fn...>` when optional). A prop with a destructuring default is
`Option<T>` in the struct and the default is applied when the prop is
read, so omitting it behaves as it does in React.

## Supported subset

Components:

- Function components: `function Name(props: Props) {...}`,
  `const Name = ({ title, count = 0 }: Props) => {...}`,
  `const Name: React.FC<Props> = ...`, expression-bodied arrows,
  `export` / `export default`. Props types must be an interface declared
  in the same file or an inline object type.
- Early return: `if (cond) return <.../>;` before the main return.
- Child components declared in the same file, including `children`
  (the child must declare a `children` prop), `key`, and callback props
  forwarded from the parent's own callback props.
- JSX: elements, fragments, self-closing tags, text (JSX whitespace
  rules), expression children, `{cond && <X/>}`, ternaries between
  elements, `{items.map(item => <li key={item.id}>...)}` with optional
  index parameter, string/expression/boolean attributes, `style={{...}}`
  with string or number literal values, event attributes.

Hooks state:

- `useState<T>(init)` / `useState(init)` with the type inferred from the
  initializer when it is not annotated. Setters accept a value or an
  updater function (`setCount(c => c + 1)`).
- `useRef(init)` for value refs (`clicks.current`); DOM node refs refuse.
- `useMemo(() => expr, deps)` and plain `const` derivations: recomputed
  on every render (T1 note; the dependency array is ignored, which
  changes nothing for a pure computation).
- `useCallback(fn, deps)`: a plain handler method (T1 note).
- Handlers: named functions, arrow consts, inline arrows. They may call
  setters, other handlers, pure functions, registered bindings, callback
  props, and read `event.target.value`, `event.target.checked`,
  `event.target.name`, `event.key`. `preventDefault` /
  `stopPropagation` are no-ops with a T1 note.

Pure TypeScript functions in the same file:

- Typed parameters and return type (untyped parameters refuse, because
  there is no honest Rust signature to emit).
- `let`/`const`, assignment and compound assignment, `if`/`else`,
  `for...of`, C-style `for`, `while`, `break`/`continue`, `return`.
- Expressions: arithmetic, comparison, strict equality, `&&`/`||`
  between booleans, `??` on optionals, ternaries, template literals,
  string concatenation, array literals including spread, object literals
  where the expected type is a declared interface (return value, typed
  variable, argument, state initializer), indexing, `.length`.
- String methods: `toUpperCase`, `toLowerCase`, `trim`, `trimStart`,
  `trimEnd`, `includes`, `startsWith`, `endsWith`, `split`, `replace`
  (first occurrence, matching JS), `replaceAll`, `slice`/`substring`,
  `indexOf`, `repeat`, `toString`; number `toFixed`, `toString`.
- Array methods: `map`, `filter`, `find`, `some`, `every` (arrow
  callbacks, optional index), `includes`, `indexOf`, `join` on string
  arrays, `slice`, `concat`.
- Module-level literal consts (`const MAX = 10;`, string and array
  literals) become Rust `const`s.
- Purity is checked: `console.*`, `fetch`, `Date`, `Math.random`,
  timers, storage, `document`/`window`, `await` inside a pure function
  refuse as `tsx-rune/impure-fn`.

Tailwind subset (`tailwindStyle` / `tailwindClass` are exported):

- Layout: display, flex direction/wrap/grow/shrink, align/justify/
  content/self, grid template columns/rows, column/row span, order,
  position, inset/top/right/bottom/left, overflow, visibility, z-index.
- Spacing scale for padding/margin/gap/width/height/min/max/basis/
  indent, including negative margins and fractions (`w-1/2`), plus
  arbitrary values for the common properties (`w-[340px]`).
- Typography: font sizes with line heights, weights, families,
  alignment, transform, decoration, leading, tracking, truncate,
  whitespace, break-words/all.
- Color: the full default palette (slate through rose, shades 50-950)
  for `bg-`, `text-`, `border-`, `ring-`, `fill-`, `stroke-`,
  `placeholder-`, `decoration-`, `outline-`, plus white/black/transparent.
- Borders and radius, shadows, opacity, cursor, select, pointer-events,
  object fit/position, list style, outline-none, resize, sr-only.
- Variants (`hover:`, `focus:`, `sm:`, `dark:`, ...) resolve to
  `variant_style` entries kept separate from the base style.
- Classes outside the subset (for example `space-y-4` and `divide-y`,
  which style children rather than the element itself) are preserved
  verbatim in `class_name` and reported T1 as
  `tsx-rune/tailwind-unknown`. Dynamic `className={expr}` is carried as
  an expression with a T1 note; no static resolution is attempted.

## Rust function registry

Imported helpers and globals have no Rust equivalent until one is
registered. A binding maps the TypeScript callee name to Rust: either a
path called with the same arguments, or a template with `{0}`, `{1}`
placeholders for the emitted arguments.

```ts
import { RustFnRegistry, defaultRustFnRegistry, RT } from "slop";

const registry = defaultRustFnRegistry()
  .register({ ts: "formatDate", rust: "crate::dates::format_date",
              pure: true, returns: RT.string });
transpileTsx(source, { registry });
```

Passing an array instead merges those bindings over the defaults.
Defaults cover `Math.abs/floor/ceil/round/trunc/sqrt/pow/min/max`
(min/max accept any arity) and `parseFloat`; `Math.PI`/`Math.E`,
`parseInt`, `String`/`Number`/`Boolean`, and `isNaN` are handled by the
emitter. A binding declared `pure: false` may run in handlers but is
refused during render and in pure functions. An unregistered import
refuses as `tsx-rune/unregistered-import` and the message names the
function and the fix.

## Refusals (T2, by construct name)

Effects and non-state hooks (`useEffect`, `useContext`, `useReducer`,
custom hooks), async/`await`/`Promise`, class components, cross-file
components, unknown identifiers/props/fields/handlers (the emitter never
emits Rust it cannot resolve), spread attributes, `ref` attributes,
`dangerouslySetInnerHTML`, object spread, destructuring outside props,
rest props/parameters, generic functions/interfaces/types, union types
other than `T | null`, `any`/`unknown`/`Record`/`Map`/`Set`/`Date`
types, `JSON.*`, `Object.*`, `Math.random`, direct state assignment,
mutating array methods (`push`, `sort`, ...), `reduce`/`flatMap`,
stored closures, callback props bound to a local handler (callback props
are `fn` pointers in this slice, so only a parent callback prop can be
forwarded), and impure pure-functions. Each refusal message says what
was found and, where there is one, what to do instead.

Known T1 bridges are reported the same way: unknown Tailwind classes
preserved verbatim, dynamic className, `useMemo`/`useCallback`
dependency arrays ignored, child component state not persisting across
parent renders (a fresh child instance is created per render), array
index panicking out of bounds where JS returns `undefined`, string
length/index/slice counting chars instead of UTF-16 code units, loose
equality lowered to strict, `console.*` in handlers lowered to
`println!`/`eprintln!`.

## Non-goals for this slice

No shell or host runtime, no DOM rendering, no cross-file component
resolution, no effects, no claim that any particular existing app
transpiles unchanged. The IR is the stable surface: a host or another
emitter consumes `slop.rune/1` without re-parsing TSX.
