# Markup / document / data / style languages

13 presets in `src/langs/markup.ts`, all lifting to one shared **Doc IR**
(`src/doc-ir.ts`) and emitting from it. Any markup → any markup is
lift + emit through the tree (2N adapters, never N²):

| Preset | id | Extensions | Kind |
|---|---|---|---|
| Markdown | `lang/markdown` | `md`, `markdown` | prose |
| HTML | `lang/html` | `html`, `htm` | prose |
| LaTeX | `lang/latex` | `tex`, `latex` | prose |
| Typst | `lang/typst` | `typ` | prose |
| reStructuredText | `lang/rst` | `rst` | prose |
| AsciiDoc | `lang/asciidoc` | `adoc`, `asciidoc` | prose |
| Org-mode | `lang/org` | `org` | prose |
| XML | `lang/xml` | `xml` | prose + generic elements |
| CSS | `lang/css` | `css` | stylesheet |
| SCSS | `lang/scss` | `scss` | stylesheet |
| JSON | `lang/json` | `json` | data |
| YAML | `lang/yaml` | `yaml`, `yml` | data |
| TOML | `lang/toml` | `toml` | data |

## Doc IR

A lifted document is a single IR decl `{ kind: "doc", blocks: DocBlock[] }`
(the `doc` variant of `Decl` in `src/ir.ts`; `DocBlock` is defined in
`src/doc-ir.ts` and imported type-only, so there is no runtime cycle).

Blocks: `heading` (1–6), `para`, `list` (ordered/start, nested, task
`checked`), `code` (lang + text), `table` (header/rows/align), `quote`,
`hr`, `math` (display), `footnoteDef`, `meta` (frontmatter/title/author/…),
`data` (JSON/YAML/TOML value), `rule`/`var` (CSS/SCSS), `element`
(generic XML/unknown HTML container with attrs), `comment`, `raw`.

Inlines: `text`, `emphasis`, `strong`, `strike`, `code`, `link`
(href/title), `image` (src/alt/title), `math` (TeX source is canonical),
`footnoteRef`, `break`, `raw`.

`raw` is the unsupported-construct escape hatch: verbatim in its home
format (and CSS→SCSS, HTML→Markdown at T1), **T2 refused** cross-format.
Nothing is silently dropped — every bridge below reports T1, every
refusal T2, in the usual loss report.

### The native marker (document → code)

Every markup lift also emits a companion
`{ kind: "native", lang: "doc", source: "document (N blocks); …" }` decl.
Code-language emitters switch on `Decl.kind` with no default, so a bare
`doc` decl would be silently dropped by e.g. Python. The marker makes
every code emitter report `native/doc` **T2** instead: document → code
is refused, never silent (with `allowLossy` it becomes a T2 comment).
Markup emitters recognise and skip the marker. Remove it once code
emitters handle `doc` natively. The reverse direction is handled in the
markup emitters: code decls (`fn`/`struct`/…) emitted to a document
bridge as a TypeScript code listing, T1 `doc/code-decl`.

All 13 presets share one semantics block (documents have no integer
overflow/division/etc.), so markup→markup has no semantics-delta noise,
and the combination matches no code preset.

## Per-format subset

**Prose formats** (Markdown/HTML/LaTeX/Typst/RST/AsciiDoc/Org/XML) all
support: headings, paragraphs, emphasis/strong/strike/inline code, links,
images, nested + ordered (with start) + task lists, block quotes, fenced/
verbatim code blocks, tables with alignment, horizontal rules, inline +
display math, footnotes, hard breaks, comments, and metadata
(frontmatter / `<title>`+`<meta>` / `\title`+`\author`+`\date`+abstract /
`#set document` / field list / document attributes / `#+KEY:` / `<meta>`).
Metadata keys with no native form ride in a `slop-meta: {…}` comment at
T1 and lift back, so metadata round-trips everywhere.

Format specifics and known gaps:

- **Markdown**: ATX + setext headings, YAML frontmatter, GFM tables/task
  lists/strikethrough, footnotes, `$$` math, inline HTML lifted to blocks
  (T1) or kept raw. Reference-style links are kept literal (T1), not resolved.
- **HTML**: full document emit (`<!DOCTYPE html>`, title in `<head>`);
  `<style>` lifts to stylesheet rules, `<script>` is raw. MathML bridges
  as `<math alttext="…TeX…">` (T1 both ways). `sub`/`sup`/`u` flatten (T1),
  definition lists bridge to bullet lists (T1), colspan/rowspan not
  modelled (T1). Unknown elements are preserved as `element` blocks.
- **LaTeX**: article preamble emitted (hyperref/graphicx/booktabs/
  listings/amsmath/ulem/enumitem). `\section`…`\subparagraph` (level 6
  clamps, T1), itemize/enumerate (enumitem `start=`), quote, verbatim/
  lstlisting/minted, equation, tabular with booktabs rules (header =
  row before `\midrule`/`\hline`), figure/table floats bridge to their
  content (T1), `\footnote` inlines the definition (custom footnote ids
  renumber, T1), image alt/title and link titles drop (T1). Unknown
  environments/commands (`tikzpicture`, `\cite`, `\newcommand`, …) are raw.
- **Typst**: `=` headings, `#table`/`table.header`, `#quote`, `#figure`
  bridges to image + caption (T1), `#footnote` inlines the definition.
  Math is TeX-canonical in the IR, so TeX commands in Typst math report
  T1 `typst/math`. `#set`/`#show`/`#let`/`#import` (other than
  `#set document(title:, author:)`) and citations are raw.
- **RST**: adornment levels assigned in order of first appearance
  (emit `= - ~ ^ " '`), grid + simple + list + csv tables, `code-block`,
  `math`, `image`/`figure`, footnotes, field-list metadata. Quotes emit
  as `.. epigraph::` (an indented quote after a list would be swallowed
  as list continuation); indented block quotes still lift. Admonitions
  bridge to quotes with a bold label (T1). No strikethrough (→ emphasis,
  T1), inline images bridge to links (T1; lone image paragraphs use
  `.. image::`), table alignment drops (T1). Unknown directives are raw.
- **AsciiDoc**: `=` title … `======`, document attributes as metadata,
  `**strong**`, `[source,lang]` listings, `|===` tables
  (`[options="header"]`), `____` quotes, `[stem]` math, `footnote:[…]`
  inlines the definition, checklist items native. Example/sidebar blocks
  and admonitions bridge to quotes (T1), description lists to bullet
  lists (T1), table alignment drops (T1). `include::`/conditionals raw.
- **Org**: `*` headings (TODO keywords/tags drop, T1), `#+KEY:` metadata,
  `#+BEGIN_SRC/QUOTE/EXAMPLE/COMMENT`, pipe tables, `[fn:id]` footnotes,
  checkbox lists native, drawers raw. Table alignment drops (T1).
- **XML**: semantic tags (`h1`–`h6`, `p`, `ul`, `table`, …) map to Doc IR
  like HTML; any other vocabulary is preserved as nested `element`
  blocks with attributes, so generic XML round-trips. Emit wraps in
  `<document>` unless the document is a single preserved element.
  Flattening generic elements into other prose formats reports T1
  `…/element` (attributes named in the message).

**Stylesheets** (CSS/SCSS): rules with selector + declarations,
`@media`/`@supports`/`@font-face`/`@keyframes` nesting, statement
at-rules (`@import`, `@charset`), comments. SCSS adds `$variables` and
nested rules (incl. `&`). SCSS→CSS flattens nesting and bridges
`$var` → `:root { --var }` + `var(--var)` (T1); CSS→SCSS is exact.
`@mixin`/`@function`/`@include`/`@extend`/control flow are raw (T2 to
CSS). Stylesheet→HTML/XML bridges as `<style>` (T1), → other prose as a
CSS code listing (T1), → data as a selector→declarations object (T1;
comments drop with T1, `@import` becomes `{"@import": "url(…)"}`).
Prose→stylesheet bridges each block as a comment (T1 per block);
data→stylesheet reads selector objects back into rules (T1).

**Data** (JSON/YAML/TOML): one `data` block holding the value.
JSON↔YAML↔TOML preserve values (T0) within each format's expressiveness:
TOML has no `null` (T2 `toml/null`, key omitted under `allowLossy`) and
its root must be a table (non-table roots wrap as `{value = …}`, T1);
datetimes lift as strings (T1). YAML subset: block/flow collections,
quoted/plain scalars, block scalars (`|`/`>`), comments; anchors,
aliases, merge keys and multi-document files are T2, never guessed.
TOML subset: dotted keys, inline tables, arrays, arrays of tables,
basic/literal/multiline strings, hex/octal/binary integers.
Data→prose renders structure (scalar objects and arrays of objects as
tables, nested values as lists) at T1. Prose→data wraps the blocks as
`{"$slop": "doc", "blocks": […]}` at T1, which data lift recognises —
so md→json/yaml/toml→md is IR-exact. Stylesheet→data is the selector
object above, not the `$slop` wrapper.

## Verification

`tests/markup.test.ts` (69 tests): registry, markdown→every format
(content, self round-trip IR-hash, per-target syntax, reported losses),
md→html/xml/json/yaml/toml→md IR-exact, all 64 prose cross pairs,
native-format round-trip hash per language, data value preservation and
refusals, CSS/SCSS bridging, generic XML, code↔document T1/T2,
unsupported-construct raw/T2 behaviour, escaping, hard breaks, metadata
comment fallback. `bun test tests/markup.test.ts tests/core.test.ts`.
