// Supplementary Tailwind resolution for the conversion front-end.
// The base subset lives in src/tsx-rune/ir.ts (tailwindClass) and is tried
// first; this module only resolves what that subset does not, notably
// DockFlow's theme-token utilities (shadcn-style CSS variables, verified in
// packages/client/src/theme-defaults.generated.css + index.css:
// --background, --muted-foreground, --text-caption, --button-radius, ...).
// A theme utility resolves to the CSS variable it names — exact, because
// the theme defines the variable; the runtime supplies variable values.
import type { StyleDecl } from "../ir";
import { tailwindClass } from "../../tsx-rune/ir";

const SPACING: Record<string, string> = {
  "0": "0px", px: "1px", "0.5": "0.125rem", "1": "0.25rem", "1.5": "0.375rem",
  "2": "0.5rem", "2.5": "0.625rem", "3": "0.75rem", "3.5": "0.875rem",
  "4": "1rem", "5": "1.25rem", "6": "1.5rem", "7": "1.75rem", "8": "2rem",
  "9": "2.25rem", "10": "2.5rem", "11": "2.75rem", "12": "3rem",
  "14": "3.5rem", "16": "4rem", "20": "5rem", "24": "6rem", "28": "7rem",
  "32": "8rem", "36": "9rem", "40": "10rem", "44": "11rem", "48": "12rem",
  "52": "13rem", "56": "14rem", "60": "15rem", "64": "16rem", "72": "18rem",
  "80": "20rem", "88": "22rem", "96": "24rem",
};

const THEME_TOKENS = new Set([
  "background", "foreground", "card", "card-foreground", "popover",
  "popover-foreground", "primary", "primary-foreground", "secondary",
  "secondary-foreground", "muted", "muted-foreground", "accent",
  "accent-foreground", "destructive", "destructive-foreground", "border",
  "input", "ring", "chart-1", "chart-2", "chart-3", "chart-4", "chart-5",
  "sidebar", "sidebar-foreground", "sidebar-primary",
  "sidebar-primary-foreground", "sidebar-accent", "sidebar-accent-foreground",
  "sidebar-border", "sidebar-ring", "success", "warning", "info",
]);

const COLOR_PROPS: Record<string, string> = {
  bg: "background-color", text: "color", border: "border-color",
  ring: "--tw-ring-color", fill: "fill", stroke: "stroke",
  outline: "outline-color", decoration: "text-decoration-color",
  placeholder: "color", caret: "caret-color", accent: "accent-color",
  divide: "border-color", shadow: "--tw-shadow-color", from: "--tw-gradient-from",
  via: "--tw-gradient-via", to: "--tw-gradient-to",
};

const STATIC: Record<string, StyleDecl[]> = {
  "tabular-nums": [{ property: "font-variant-numeric", value: "tabular-nums" }],
  "text-start": [{ property: "text-align", value: "start" }],
  "text-end": [{ property: "text-align", value: "end" }],
  "overflow-clip": [{ property: "overflow", value: "clip" }],
  "overflow-visible": [{ property: "overflow", value: "visible" }],
  "overflow-x-clip": [{ property: "overflow-x", value: "clip" }],
  "overflow-y-clip": [{ property: "overflow-y", value: "clip" }],
  "touch-none": [{ property: "touch-action", value: "none" }],
  "touch-auto": [{ property: "touch-action", value: "auto" }],
  "will-change-transform": [{ property: "will-change", value: "transform" }],
  "will-change-opacity": [{ property: "will-change", value: "opacity" }],
  "box-border": [{ property: "box-sizing", value: "border-box" }],
  "box-content": [{ property: "box-sizing", value: "content-box" }],
  "@container": [{ property: "container-type", value: "inline-size" }],
  group: [{ property: "--marker", value: "group" }],
  peer: [{ property: "--marker", value: "peer" }],
  "sr-only": [{ property: "position", value: "absolute" },
    { property: "width", value: "1px" }, { property: "height", value: "1px" },
    { property: "overflow", value: "hidden" }],
  "not-sr-only": [{ property: "position", value: "static" }],
  "transition-colors": [{ property: "transition-property",
    value: "color, background-color, border-color, text-decoration-color, fill, stroke" }],
  "transition-opacity": [{ property: "transition-property", value: "opacity" }],
  "transition-transform": [{ property: "transition-property", value: "transform" }],
  "transition-all": [{ property: "transition-property", value: "all" }],
  "transition-none": [{ property: "transition-property", value: "none" }],
  transition: [{ property: "transition-property",
    value: "color, background-color, border-color, opacity, transform" }],
  "place-items-center": [{ property: "place-items", value: "center" }],
  "place-items-start": [{ property: "place-items", value: "start" }],
  "place-items-end": [{ property: "place-items", value: "end" }],
  "place-items-stretch": [{ property: "place-items", value: "stretch" }],
  "place-content-center": [{ property: "place-content", value: "center" }],
  "items-baseline": [{ property: "align-items", value: "baseline" }],
  "content-center": [{ property: "align-content", value: "center" }],
  "justify-normal": [{ property: "justify-content", value: "normal" }],
  "flex-1": [{ property: "flex", value: "1 1 0%" }],
  "flex-auto": [{ property: "flex", value: "1 1 auto" }],
  "flex-initial": [{ property: "flex", value: "0 1 auto" }],
  "flex-none": [{ property: "flex", value: "none" }],
  "shrink-0": [{ property: "flex-shrink", value: "0" }],
  shrink: [{ property: "flex-shrink", value: "1" }],
  "grow-0": [{ property: "flex-grow", value: "0" }],
  grow: [{ property: "flex-grow", value: "1" }],
  "basis-full": [{ property: "flex-basis", value: "100%" }],
  "basis-auto": [{ property: "flex-basis", value: "auto" }],
  "w-auto": [{ property: "width", value: "auto" }],
  "h-auto": [{ property: "height", value: "auto" }],
  "size-full": [{ property: "width", value: "100%" }, { property: "height", value: "100%" }],
  "size-auto": [{ property: "width", value: "auto" }, { property: "height", value: "auto" }],
  "min-w-0": [{ property: "min-width", value: "0px" }],
  "min-h-0": [{ property: "min-height", value: "0px" }],
  "max-w-none": [{ property: "max-width", value: "none" }],
  "max-h-none": [{ property: "max-height", value: "none" }],
  "inset-0": [{ property: "inset", value: "0px" }],
  "inset-auto": [{ property: "inset", value: "auto" }],
  "ms-auto": [{ property: "margin-inline-start", value: "auto" }],
  "me-auto": [{ property: "margin-inline-end", value: "auto" }],
  "mx-auto": [{ property: "margin-left", value: "auto" }, { property: "margin-right", value: "auto" }],
  "my-auto": [{ property: "margin-top", value: "auto" }, { property: "margin-bottom", value: "auto" }],
  "ml-auto": [{ property: "margin-left", value: "auto" }],
  "mr-auto": [{ property: "margin-right", value: "auto" }],
  "mt-auto": [{ property: "margin-top", value: "auto" }],
  "mb-auto": [{ property: "margin-bottom", value: "auto" }],
  "text-balance": [{ property: "text-wrap", value: "balance" }],
  "text-pretty": [{ property: "text-wrap", value: "pretty" }],
  "text-nowrap": [{ property: "text-wrap", value: "nowrap" }],
  "break-all": [{ property: "word-break", value: "break-all" }],
  "break-words": [{ property: "overflow-wrap", value: "break-word" }],
  "whitespace-pre-wrap": [{ property: "white-space", value: "pre-wrap" }],
  "whitespace-nowrap": [{ property: "white-space", value: "nowrap" }],
  "pointer-events-none": [{ property: "pointer-events", value: "none" }],
  "pointer-events-auto": [{ property: "pointer-events", value: "auto" }],
  "select-none": [{ property: "user-select", value: "none" }],
  "select-text": [{ property: "user-select", value: "text" }],
  "cursor-pointer": [{ property: "cursor", value: "pointer" }],
  "cursor-default": [{ property: "cursor", value: "default" }],
  "cursor-text": [{ property: "cursor", value: "text" }],
  "cursor-grab": [{ property: "cursor", value: "grab" }],
  "cursor-not-allowed": [{ property: "cursor", value: "not-allowed" }],
  "object-cover": [{ property: "object-fit", value: "cover" }],
  "object-contain": [{ property: "object-fit", value: "contain" }],
  "aspect-square": [{ property: "aspect-ratio", value: "1 / 1" }],
  "aspect-video": [{ property: "aspect-ratio", value: "16 / 9" }],
  "list-none": [{ property: "list-style-type", value: "none" }],
  "border-solid": [{ property: "border-style", value: "solid" }],
  "border-dashed": [{ property: "border-style", value: "dashed" }],
  "border-none": [{ property: "border-style", value: "none" }],
  "outline-none": [{ property: "outline-style", value: "none" }],
  "ring-inset": [{ property: "--tw-ring-inset", value: "inset" }],
  "bg-transparent": [{ property: "background-color", value: "transparent" }],
  "bg-current": [{ property: "background-color", value: "currentColor" }],
  "text-transparent": [{ property: "color", value: "transparent" }],
  "text-current": [{ property: "color", value: "currentColor" }],
  "border-transparent": [{ property: "border-color", value: "transparent" }],
  "border-current": [{ property: "border-color", value: "currentColor" }],
  "fill-none": [{ property: "fill", value: "none" }],
  "fill-current": [{ property: "fill", value: "currentColor" }],
  "stroke-none": [{ property: "stroke", value: "none" }],
  "stroke-current": [{ property: "stroke", value: "currentColor" }],
  "animate-none": [{ property: "animation", value: "none" }],
  "animate-spin": [{ property: "animation", value: "spin 1s linear infinite" }],
  "animate-pulse": [{ property: "animation", value: "pulse 2s cubic-bezier(0.4,0,0.6,1) infinite" }],
  "grid-flow-col": [{ property: "grid-auto-flow", value: "column" }],
  "grid-flow-row": [{ property: "grid-auto-flow", value: "row" }],
  "auto-cols-fr": [{ property: "grid-auto-columns", value: "minmax(0,1fr)" }],
  "auto-rows-fr": [{ property: "grid-auto-rows", value: "minmax(0,1fr)" }],
  "inline-grid": [{ property: "display", value: "inline-grid" }],
  "inline-flex": [{ property: "display", value: "inline-flex" }],
  isolate: [{ property: "isolation", value: "isolate" }],
  contents: [{ property: "display", value: "contents" }],
  "text-ellipsis": [{ property: "text-overflow", value: "ellipsis" }],
  "text-clip": [{ property: "text-overflow", value: "clip" }],
  "text-inherit": [{ property: "color", value: "inherit" }],
  "outline-hidden": [{ property: "outline-style", value: "none" }],
  "bg-none": [{ property: "background-image", value: "none" }],
  "bg-cover": [{ property: "background-size", value: "cover" }],
  "bg-center": [{ property: "background-position", value: "center" }],
  "decoration-none": [{ property: "text-decoration-line", value: "none" }],
  underline: [{ property: "text-decoration-line", value: "underline" }],
  "line-through": [{ property: "text-decoration-line", value: "line-through" }],
  italic: [{ property: "font-style", value: "italic" }],
  "not-italic": [{ property: "font-style", value: "normal" }],
  uppercase: [{ property: "text-transform", value: "uppercase" }],
  lowercase: [{ property: "text-transform", value: "lowercase" }],
  capitalize: [{ property: "text-transform", value: "capitalize" }],
  "normal-case": [{ property: "text-transform", value: "none" }],
  "whitespace-normal": [{ property: "white-space", value: "normal" }],
  "whitespace-pre": [{ property: "white-space", value: "pre" }],
  "whitespace-pre-line": [{ property: "white-space", value: "pre-line" }],
  "whitespace-break-spaces": [{ property: "white-space", value: "break-spaces" }],
  "appearance-none": [{ property: "appearance", value: "none" }],
  "appearance-auto": [{ property: "appearance", value: "auto" }],
  "m-auto": [{ property: "margin-top", value: "auto" },
    { property: "margin-right", value: "auto" },
    { property: "margin-bottom", value: "auto" },
    { property: "margin-left", value: "auto" }],
  "rounded-xs": [{ property: "border-radius", value: "0.125rem" }],
  "rounded-sm": [{ property: "border-radius", value: "0.25rem" }],
  "backdrop-blur": [{ property: "backdrop-filter", value: "blur(8px)" }],
  "backdrop-blur-none": [{ property: "backdrop-filter", value: "none" }],
  "backdrop-blur-sm": [{ property: "backdrop-filter", value: "blur(4px)" }],
  "backdrop-blur-md": [{ property: "backdrop-filter", value: "blur(12px)" }],
  "backdrop-blur-lg": [{ property: "backdrop-filter", value: "blur(16px)" }],
  "backdrop-blur-xl": [{ property: "backdrop-filter", value: "blur(24px)" }],
  "backdrop-blur-2xl": [{ property: "backdrop-filter", value: "blur(40px)" }],
  "backdrop-blur-3xl": [{ property: "backdrop-filter", value: "blur(64px)" }],
  "border-collapse": [{ property: "border-collapse", value: "collapse" }],
  "border-separate": [{ property: "border-collapse", value: "separate" }],
  "transition-shadow": [{ property: "transition-property", value: "box-shadow" }],
  "animate-in": [{ property: "animation-name", value: "enter" }],
  "animate-out": [{ property: "animation-name", value: "exit" }],
  "fade-in": [{ property: "--tw-enter-opacity", value: "1" }],
  "fade-out": [{ property: "--tw-exit-opacity", value: "0" }],
  "table-auto": [{ property: "table-layout", value: "auto" }],
  "table-fixed": [{ property: "table-layout", value: "fixed" }],
  "caption-top": [{ property: "caption-side", value: "top" }],
  outline: [{ property: "outline-style", value: "solid" },
    { property: "outline-width", value: "1px" }],
  "outline-solid": [{ property: "outline-style", value: "solid" }],
  "outline-dashed": [{ property: "outline-style", value: "dashed" }],
  "outline-dotted": [{ property: "outline-style", value: "dotted" }],
  "outline-double": [{ property: "outline-style", value: "double" }],
  "outline-current": [{ property: "outline-color", value: "currentColor" }],
  "outline-transparent": [{ property: "outline-color", value: "transparent" }],
  antialiased: [{ property: "-webkit-font-smoothing", value: "antialiased" }],
  "subpixel-antialiased": [{ property: "-webkit-font-smoothing", value: "auto" }],
  "bg-no-repeat": [{ property: "background-repeat", value: "no-repeat" }],
  "bg-repeat": [{ property: "background-repeat", value: "repeat" }],
  "bg-repeat-x": [{ property: "background-repeat", value: "repeat-x" }],
  "bg-repeat-y": [{ property: "background-repeat", value: "repeat-y" }],
  "bg-contain": [{ property: "background-size", value: "contain" }],
  "bg-clip-text": [{ property: "background-clip", value: "text" }],
  "bg-clip-border": [{ property: "background-clip", value: "border-box" }],
  "bg-clip-padding": [{ property: "background-clip", value: "padding-box" }],
  "bg-clip-content": [{ property: "background-clip", value: "content-box" }],
  "bg-gradient-to-t": [{ property: "background-image", value: "linear-gradient(to top, var(--tw-gradient-from), var(--tw-gradient-to))" }],
  "bg-gradient-to-b": [{ property: "background-image", value: "linear-gradient(to bottom, var(--tw-gradient-from), var(--tw-gradient-to))" }],
  "bg-gradient-to-l": [{ property: "background-image", value: "linear-gradient(to left, var(--tw-gradient-from), var(--tw-gradient-to))" }],
  "bg-gradient-to-r": [{ property: "background-image", value: "linear-gradient(to right, var(--tw-gradient-from), var(--tw-gradient-to))" }],
  "bg-gradient-to-tl": [{ property: "background-image", value: "linear-gradient(to top left, var(--tw-gradient-from), var(--tw-gradient-to))" }],
  "bg-gradient-to-tr": [{ property: "background-image", value: "linear-gradient(to top right, var(--tw-gradient-from), var(--tw-gradient-to))" }],
  "bg-gradient-to-bl": [{ property: "background-image", value: "linear-gradient(to bottom left, var(--tw-gradient-from), var(--tw-gradient-to))" }],
  "bg-gradient-to-br": [{ property: "background-image", value: "linear-gradient(to bottom right, var(--tw-gradient-from), var(--tw-gradient-to))" }],
  "shadow-inner": [{ property: "box-shadow", value: "inset 0 2px 4px 0 rgb(0 0 0 / 0.05)" }],
  "shadow-xs": [{ property: "box-shadow", value: "0 1px 2px 0 rgb(0 0 0 / 0.05)" }],
  "shadow-sm": [{ property: "box-shadow", value: "0 1px 3px 0 rgb(0 0 0 / 0.1)" }],
  "shadow-md": [{ property: "box-shadow", value: "0 4px 6px -1px rgb(0 0 0 / 0.1)" }],
  "shadow-lg": [{ property: "box-shadow", value: "0 10px 15px -3px rgb(0 0 0 / 0.1)" }],
  "shadow-xl": [{ property: "box-shadow", value: "0 20px 25px -5px rgb(0 0 0 / 0.1)" }],
  "shadow-none": [{ property: "box-shadow", value: "none" }],
  "align-baseline": [{ property: "vertical-align", value: "baseline" }],
  "align-top": [{ property: "vertical-align", value: "top" }],
  "align-middle": [{ property: "vertical-align", value: "middle" }],
  "align-bottom": [{ property: "vertical-align", value: "bottom" }],
  "align-text-top": [{ property: "vertical-align", value: "text-top" }],
  "align-text-bottom": [{ property: "vertical-align", value: "text-bottom" }],
  "box-decoration-clone": [{ property: "box-decoration-break", value: "clone" }],
  "box-decoration-slice": [{ property: "box-decoration-break", value: "slice" }],
  "object-top": [{ property: "object-position", value: "top" }],
  "object-bottom": [{ property: "object-position", value: "bottom" }],
  "object-left": [{ property: "object-position", value: "left" }],
  "object-right": [{ property: "object-position", value: "right" }],
  "object-center": [{ property: "object-position", value: "center" }],
  "list-inside": [{ property: "list-style-position", value: "inside" }],
  "list-outside": [{ property: "list-style-position", value: "outside" }],
  "list-disc": [{ property: "list-style-type", value: "disc" }],
  "list-decimal": [{ property: "list-style-type", value: "decimal" }],
  "order-first": [{ property: "order", value: "-9999" }],
  "order-last": [{ property: "order", value: "9999" }],
  "order-none": [{ property: "order", value: "0" }],
  "z-auto": [{ property: "z-index", value: "auto" }],
  "col-auto": [{ property: "grid-column", value: "auto" }],
  "row-auto": [{ property: "grid-row", value: "auto" }],
  "grid-cols-none": [{ property: "grid-template-columns", value: "none" }],
  "grid-rows-none": [{ property: "grid-template-rows", value: "none" }],
  "caret-transparent": [{ property: "caret-color", value: "transparent" }],
  "decoration-current": [{ property: "text-decoration-color", value: "currentColor" }],
  "decoration-transparent": [{ property: "text-decoration-color", value: "transparent" }],
  "caption-bottom": [{ property: "caption-side", value: "bottom" }],
};

const SPACING_PROPS: Record<string, string[]> = {
  size: ["width", "height"], "inset-x": ["left", "right"],
  "inset-y": ["top", "bottom"], inset: ["inset"],
  ms: ["margin-inline-start"], me: ["margin-inline-end"],
  ps: ["padding-inline-start"], pe: ["padding-inline-end"],
  start: ["inset-inline-start"], end: ["inset-inline-end"],
  "gap-x": ["column-gap"], "gap-y": ["row-gap"],
  "space-x": ["child-margin-inline-start"], "space-y": ["child-margin-block-start"],
  "min-w": ["min-width"], "min-h": ["min-height"],
  "max-w": ["max-width"], "max-h": ["max-height"],
  indent: ["text-indent"], basis: ["flex-basis"],
  w: ["width"], h: ["height"], top: ["top"], bottom: ["bottom"],
  left: ["left"], right: ["right"],
  "scroll-mt": ["scroll-margin-top"], "scroll-mb": ["scroll-margin-bottom"],
  "scroll-ml": ["scroll-margin-left"], "scroll-mr": ["scroll-margin-right"],
  "scroll-pt": ["scroll-padding-top"], "scroll-pb": ["scroll-padding-bottom"],
  scroll: ["scroll-margin"], "scroll-m": ["scroll-margin"],
  "scroll-p": ["scroll-padding"],
};

const ARBITRARY_PROPS: Record<string, string> = {
  tracking: "letter-spacing", shadow: "box-shadow", leading: "line-height",
  gap: "gap", "gap-x": "column-gap", "gap-y": "row-gap", inset: "inset",
  "inset-x": "left", flex: "flex", basis: "flex-basis",
  "grid-cols": "grid-template-columns", "grid-rows": "grid-template-rows",
  content: "content", font: "font-family", text: "font-size",
  stroke: "stroke", fill: "fill", duration: "transition-duration",
  delay: "transition-delay", ease: "transition-timing-function",
  animate: "animation", cursor: "cursor", aspect: "aspect-ratio",
  rounded: "border-radius", border: "border-width", outline: "outline-width",
  ring: "box-shadow", divide: "border-width", translate: "translate",
  rotate: "rotate", scale: "scale", opacity: "opacity", z: "z-index",
  order: "order", col: "grid-column", row: "grid-row",
  "col-span": "grid-column", "row-span": "grid-row",
  w: "width", h: "height", size: "width", bg: "background-color",
  "max-w": "max-width", "min-w": "min-width", "max-h": "max-height",
  "min-h": "min-height", p: "padding", m: "margin", top: "top",
  bottom: "bottom", left: "left", right: "right",
  mt: "margin-top", mb: "margin-bottom", ml: "margin-left", mr: "margin-right",
  ms: "margin-inline-start", me: "margin-inline-end",
  pt: "padding-top", pb: "padding-bottom", pl: "padding-left", pr: "padding-right",
  ps: "padding-inline-start", pe: "padding-inline-end",
  start: "inset-inline-start", end: "inset-inline-end",
  transition: "transition-property", "will-change": "will-change",
  "outline-offset": "outline-offset", origin: "transform-origin",
  indent: "text-indent", "scroll-m": "scroll-margin", "scroll-p": "scroll-padding",
  "rounded-t": "border-top-left-radius", "rounded-b": "border-bottom-left-radius",
  "rounded-l": "border-top-left-radius", "rounded-r": "border-top-right-radius",
  "rounded-tl": "border-top-left-radius", "rounded-tr": "border-top-right-radius",
  "rounded-bl": "border-bottom-left-radius", "rounded-br": "border-bottom-right-radius",
  "border-t": "border-top-width", "border-b": "border-bottom-width",
  "border-l": "border-left-width", "border-r": "border-right-width",
  "max-h": "max-height", "min-w": "min-width",
};

function withOpacity(color: string, opacity: string | undefined): string {
  if (!opacity) return color;
  const pct = opacity.startsWith("[") ? opacity.slice(1, -1) : `${opacity}%`;
  return `color-mix(in oklab, ${color} ${pct}, transparent)`;
}

/** DockFlow @theme overrides of Tailwind defaults (index.css type scale
 *  + radius scale). These must win over the base subset: text-sm is
 *  calc(13/14*1rem)=13px at the 14px root, not Tailwind's 0.875rem
 *  (12.25px) — pixel-diff geometry proved the mismatch. Values stay
 *  var(--*) so theme resolution supplies exact numbers. */
const THEME_OVERRIDES: Record<string, StyleDecl[]> = {
  ...Object.fromEntries(
    [["xs", "1.4"], ["sm", "1.4"], ["base", "1.5"], ["lg", "1.4"],
     ["xl", "1.35"], ["2xl", "1.3"], ["3xl", "1.25"], ["4xl", "1.2"]]
    .map(([name, lh]) => [`text-${name}`, [
      { property: "font-size", value: `var(--text-${name})` },
      { property: "line-height", value: lh },
    ]])),
  rounded: [{ property: "border-radius", value: "var(--radius-sm)" }],
  "rounded-sm": [{ property: "border-radius", value: "var(--radius-sm)" }],
  "rounded-md": [{ property: "border-radius", value: "var(--radius-md)" }],
  "rounded-lg": [{ property: "border-radius", value: "var(--radius-lg)" }],
  "rounded-xl": [{ property: "border-radius", value: "var(--radius-xl)" }],
  "rounded-2xl": [{ property: "border-radius", value: "var(--radius-2xl)" }],
};

// Token-keyed tables must not inherit Object.prototype: a corpus token
// like "constructor" is a class candidate, not a declaration list.
for (const table of [STATIC, SPACING, COLOR_PROPS, ARBITRARY_PROPS,
    SPACING_PROPS, THEME_OVERRIDES])
  Object.setPrototypeOf(table, null);

export function themeClass(cls: string): StyleDecl[] | undefined {
  const important = cls.endsWith("!");
  const base = important ? cls.slice(0, -1) : cls;
  const decls = THEME_OVERRIDES[base];
  if (!decls) return undefined;
  return decls.map((d) => important
    ? { ...d, value: d.value + " !important" } : { ...d });
}

/** Resolve one utility class (variants already stripped) that the base
 *  subset could not. Undefined = still unknown, caller reports it. */
export function extraClass(clsIn: string): StyleDecl[] | undefined {
  const important = clsIn.endsWith("!") || clsIn.startsWith("!");
  const cls = clsIn.replace(/^!/, "").replace(/!$/, "");
  const done = (d: StyleDecl[] | undefined) => d && important
    ? d.map((x) => ({ ...x, value: x.value + " !important" })) : d;
  if (STATIC[cls]) return done(STATIC[cls].map((d) => ({ ...d })));
  const neg = cls.startsWith("-");
  const body = neg ? cls.slice(1) : cls;
  let m: RegExpMatchArray | null;

  // theme-token colors: bg-background, text-muted-foreground, bg-muted/40
  if ((m = body.match(/^([a-z]+)-(.+?)(?:\/(\d+|\[[^\]]+\]))?$/)) &&
      COLOR_PROPS[m[1]!] && THEME_TOKENS.has(m[2]!))
    return done([{ property: COLOR_PROPS[m[1]!]!,
      value: withOpacity(`var(--${m[2]})`, m[3]) }]);

  // custom font-size tokens: text-caption, text-mini (theme --text-*)
  if ((m = body.match(/^text-(caption|mini|micro|tiny|display|title|heading|body|label)$/)))
    return done([{ property: "font-size", value: `var(--text-${m[1]})` }]);

  // spacing-driven props the base subset lacks
  if ((m = body.match(/^([a-z]+(?:-[a-z]+)?)-([0-9]+(?:\.[0-9]+)?|px|full|auto|screen|svh|dvh|lvh|svw|dvw|lvw)$/)) &&
      SPACING_PROPS[m[1]!]) {
    const raw = SPACING[m[2]!] ?? (m[2] === "full" ? "100%"
      : m[2] === "screen" ? (m[1]!.startsWith("h") || m[1]!.includes("h-") ? "100vh" : "100vw")
      : ["svh", "dvh", "lvh", "svw", "dvw", "lvw"].includes(m[2]!)
        ? `100${m[2]}`
        : /^[0-9.]+$/.test(m[2]!) ? `${Number(m[2]) * 0.25}rem` : m[2]);
    const value = neg && raw !== "0px" ? `-${raw}` : raw;
    return done(SPACING_PROPS[m[1]!]!.map((property) => ({ property, value })));
  }
  // fractions for size/inset/basis/translate
  if ((m = body.match(/^(size|inset-x|inset-y|basis|w|h|top|bottom|left|right)-(\d+)\/(\d+)$/))) {
    const pct = `${(Number(m[2]) / Number(m[3])) * 100}%`;
    const props = SPACING_PROPS[m[1]!] ?? [{ w: "width", h: "height", top: "top",
      bottom: "bottom", left: "left", right: "right" }[m[1]!]!];
    return done(props.map((property) => ({ property, value: neg ? `-${pct}` : pct })));
  }
  // translate / rotate / scale
  if ((m = body.match(/^translate-([xy])-(\d+)\/(\d+)$/)))
    return done([{ property: m[1] === "x" ? "--translate-x" : "--translate-y",
      value: `${neg ? "-" : ""}${(Number(m[2]) / Number(m[3])) * 100}%` }]);
  if ((m = body.match(/^translate-([xy])-([0-9.]+|px|full)$/))) {
    const raw = SPACING[m[2]!] ?? "100%";
    return done([{ property: m[1] === "x" ? "--translate-x" : "--translate-y",
      value: neg && raw !== "0px" ? `-${raw}` : raw }]);
  }
  if ((m = body.match(/^rotate-(\d+)$/)))
    return done([{ property: "rotate", value: `${neg ? "-" : ""}${m[1]}deg` }]);
  if ((m = body.match(/^scale-(\d+)$/)))
    return done([{ property: "scale", value: String(Number(m[1]) / 100) }]);
  if ((m = body.match(/^duration-(\d+)$/)))
    return done([{ property: "transition-duration", value: `${m[1]}ms` }]);
  if ((m = body.match(/^delay-(\d+)$/)))
    return done([{ property: "transition-delay", value: `${m[1]}ms` }]);
  if ((m = body.match(/^ease-(linear|in|out|in-out)$/)))
    return done([{ property: "transition-timing-function", value: m[1]! }]);
  if ((m = body.match(/^border-([xytrblse])-(0|2|4|8)$/)))
    return done([{ property: `border-${{ x: "inline", y: "block", t: "top", r: "right",
      b: "bottom", l: "left", s: "inline-start", e: "inline-end" }[m[1]!]}-width`,
      value: `${m[2]}px` }]);
  if ((m = body.match(/^divide-([xy])-(0|1|2|4|8)$/)))
    return done([{ property: m[1] === "x" ? "child-border-inline-start-width"
      : "child-border-block-start-width", value: `${m[2]}px` }]);
  if ((m = body.match(/^stroke-(\d+(?:\.\d+)?)$/)))
    return done([{ property: "stroke-width", value: m[1]! }]);
  if ((m = body.match(/^line-clamp-(\d+)$/)))
    return done([{ property: "-webkit-line-clamp", value: m[1]! },
      { property: "display", value: "-webkit-box" },
      { property: "overflow", value: "hidden" }]);
  if (body === "line-clamp-none")
    return done([{ property: "-webkit-line-clamp", value: "none" }]);

  // text-(--shell-foreground): a color-named variable is a color, not a
  // font-size (Tailwind's untyped shorthand defaults to font-size, but
  // DockFlow uses color variables here; mapping to font-size produced
  // unresolvable style-value losses). --text-* stays font-size.
  if ((m = body.match(/^text-\(--([a-z0-9-]+)(?:,(.+))?\)$/)) &&
      !m[1]!.startsWith("text-") &&
      /(foreground|background|ink|accent|muted|primary|secondary|destructive|border|ring|color|fill|ground|sheet|surface|warning|success|info|magenta|cyan|yellow|green|red|blue)/.test(m[1]!))
    return done([{ property: "color",
      value: m[2] ? `var(--${m[1]}, ${m[2].replace(/_/g, " ")})` : `var(--${m[1]})` }]);
  // font-(--x-weight[,500]) is a weight, not a family
  if ((m = body.match(/^font-\(--([a-z0-9-]*weight[a-z0-9-]*)(?:,(.+))?\)$/)))
    return done([{ property: "font-weight",
      value: m[2] ? `var(--${m[1]}, ${m[2]})` : `var(--${m[1]})` }]);

  // CSS-variable shorthand: rounded-(--button-radius), bg-(--brand),
  // h-(--sidebar-header-height,1.5rem) with fallback
  if ((m = body.match(/^([a-z-]+)-\(--([a-z0-9-]+)(?:,(.+))?\)$/)) && ARBITRARY_PROPS[m[1]!])
    return done([{ property: ARBITRARY_PROPS[m[1]!]!,
      value: m[3] ? `var(--${m[2]}, ${m[3].replace(/_/g, " ")})` : `var(--${m[2]})` }]);

  // typed arbitrary: text-[color:var(--x)], text-[length:12px], bg-[color:...]
  if ((m = body.match(/^([a-z-]+)-\[(color|length|percentage|number):(.+)\]$/))) {
    const prop = m[2] === "color" ? COLOR_PROPS[m[1]!] : ARBITRARY_PROPS[m[1]!];
    if (prop) return done([{ property: prop, value: m[3]!.replace(/_/g, " ") }]);
  }
  // arbitrary values for heads the base subset lacks
  if ((m = body.match(/^([a-z]+(?:-[a-z]+)?)-\[(.+)\]$/)) && ARBITRARY_PROPS[m[1]!])
    return done([{ property: ARBITRARY_PROPS[m[1]!]!,
      value: (neg ? "-" : "") + m[2]!.replace(/_/g, " ") }]);

  // arbitrary CSS property: [mask-type:luminance]
  if ((m = body.match(/^\[([a-z-]+):(.+)\]$/)))
    return done([{ property: m[1]!, value: m[2]!.replace(/_/g, " ") }]);

  // generic families observed in the DockFlow corpus
  if ((m = body.match(/^origin-(center|top|bottom|left|right|top-left|top-right|bottom-left|bottom-right)$/)))
    return done([{ property: "transform-origin", value: m[1]!.replace(/-/g, " ") }]);
  if ((m = body.match(/^border-([xytrblse])$/)))
    return done([{ property: `border-${{ x: "inline", y: "block", t: "top", r: "right",
      b: "bottom", l: "left", s: "inline-start", e: "inline-end" }[m[1]!]}-width`, value: "1px" }]);
  if ((m = body.match(/^divide-([xy])$/)))
    return done([{ property: m[1] === "x" ? "child-border-inline-start-width"
      : "child-border-block-start-width", value: "1px" }]);
  if ((m = body.match(/^ring-(0|1|2|4|8)$/)))
    return done([{ property: "--ring-width", value: `${m[1]}px` }]);
  if (body === "ring") return done([{ property: "--ring-width", value: "1px" }]);
  if ((m = body.match(/^outline-(0|1|2|4|8)$/)))
    return done([{ property: "outline-width", value: `${m[1]}px` }]);
  if ((m = body.match(/^(?:ring|outline)-\(length:--([a-z0-9-]+)\)$/)))
    return done([{ property: body.startsWith("ring") ? "--ring-width" : "outline-width",
      value: `var(--${m[1]})` }]);
  if ((m = body.match(/^leading-(ui|prose|compact|flat|none|tight|snug|normal|relaxed|loose)$/)))
    return done([{ property: "line-height",
      value: ["ui","prose","compact","flat"].includes(m[1]!) ? `var(--leading-${m[1]})`
        : { none: "1", tight: "1.25", snug: "1.375", normal: "1.5", relaxed: "1.625", loose: "2" }[m[1]!]! }]);
  if ((m = body.match(/^cursor-([a-z-]+)$/)))
    return done([{ property: "cursor", value: m[1]! }]);
  if ((m = body.match(/^touch-(pan-x|pan-y|pan-left|pan-right|pan-up|pan-down|pinch-zoom|manipulation)$/)))
    return done([{ property: "touch-action", value: m[1]! }]);
  if ((m = body.match(/^overscroll-(auto|contain|none)$/)))
    return done([{ property: "overscroll-behavior", value: m[1]! }]);
  if ((m = body.match(/^(row|col)-(start|end)-(\d+|auto)$/)))
    return done([{ property: `grid-${m[1] === "row" ? "row" : "column"}-${m[2]}`,
      value: m[3]! }]);
  if ((m = body.match(/^justify-self-(auto|start|end|center|stretch)$/)))
    return done([{ property: "justify-self", value: m[1]! }]);
  if ((m = body.match(/^justify-items-(start|end|center|stretch|normal)$/)))
    return done([{ property: "justify-items", value: m[1]! }]);
  if ((m = body.match(/^content-(start|end|center|between|around|evenly|baseline|stretch|normal)$/)))
    return done([{ property: "align-content",
      value: { between: "space-between", around: "space-around", evenly: "space-evenly" }[m[1]!] ?? m[1]! }]);
  if ((m = body.match(/^underline-offset-(\d+|auto)$/)))
    return done([{ property: "text-underline-offset", value: m[1] === "auto" ? "auto" : `${m[1]}px` }]);
  if ((m = body.match(/^scale-([xy])-(\d+)$/)))
    return done([{ property: m[1] === "x" ? "--scale-x" : "--scale-y",
      value: String((neg ? -1 : 1) * Number(m[2]) / 100) }]);
  if ((m = body.match(/^font-(thin|extralight|light|normal|medium|semibold|bold|extrabold|black)$/)))
    return done([{ property: "font-weight", value: String(
      { thin: 100, extralight: 200, light: 300, normal: 400, medium: 500,
        semibold: 600, bold: 700, extrabold: 800, black: 900 }[m[1]!]!) }]);
  if ((m = body.match(/^font-([a-z][a-z0-9-]*)$/)))
    return done([{ property: "font-family", value: `var(--font-${m[1]})` }]);
  // group/plate, peer/x markers (variant anchors, no declarations)
  if ((m = body.match(/^(group|peer)\/.+$/)))
    return done([{ property: "--marker", value: m[1]! }]);
  // tw-animate enter/exit helpers
  if ((m = body.match(/^(fade|zoom)-(in|out)-(\d+)$/)))
    return done([{ property: m[1] === "fade"
      ? `--tw-${m[2] === "in" ? "enter" : "exit"}-opacity`
      : `--tw-${m[2] === "in" ? "enter" : "exit"}-scale`,
      value: String(Number(m[3]) / 100) }]);
  if ((m = body.match(/^slide-(in|out)-(from|to)-(top|bottom|left|right)-(\d+(?:\.\d+)?)$/))) {
    const dist = SPACING[m[4]!] ?? `${Number(m[4]) * 0.25}rem`;
    const sign = (m[3] === "top" || m[3] === "left") === (m[2] === "from") ? "-" : "";
    return done([{ property: m[3] === "top" || m[3] === "bottom"
      ? `--tw-${m[1] === "in" ? "enter" : "exit"}-translate-y`
      : `--tw-${m[1] === "in" ? "enter" : "exit"}-translate-x`,
      value: `${sign}${dist}` }]);
  }
  // outline-offset
  if ((m = body.match(/^outline-offset-(\d+)$/)))
    return done([{ property: "outline-offset", value: `${m[1]}px` }]);
  // leading-<token> theme line-height
  if ((m = body.match(/^leading-([a-z][a-z0-9-]*)$/)))
    return done([{ property: "line-height", value: `var(--leading-${m[1]})` }]);
  // side border colors: border-t-transparent, border-t-primary, border-b-red-500/30
  if ((m = body.match(/^border-([trblse])-(.+?)(?:\/(\d+))?$/))) {
    const side = { t: "top", r: "right", b: "bottom", l: "left",
      s: "inline-start", e: "inline-end" }[m[1]!]!;
    const tok = m[2]!;
    const color = tok === "transparent" ? "transparent"
      : tok === "current" ? "currentColor"
      : THEME_TOKENS.has(tok) || /^(shell-|surface)/.test(tok) ? `var(--${tok})`
      : /^[a-z]+-\d+$/.test(tok) ? `var(--color-${tok})` : null;
    if (color) return done([{ property: `border-${side}-color`,
      value: withOpacity(color, m[3]) }]);
  }
  // palette / white / black colors with optional opacity:
  // bg-emerald-500/10, border-red-500/25, text-white/55
  if ((m = body.match(/^([a-z]+)-([a-z]+-\d+|white|black)(?:\/(\d+|\[[^\]]+\]))?$/)) &&
      COLOR_PROPS[m[1]!]) {
    const base = m[2] === "white" ? "#fff" : m[2] === "black" ? "#000"
      : `var(--color-${m[2]})`;
    return done([{ property: COLOR_PROPS[m[1]!]!, value: withOpacity(base, m[3]) }]);
  }
  // shell/surface theme tokens: bg-surface, text-shell-foreground
  if ((m = body.match(/^([a-z]+)-((?:shell|surface|chrome|terminal|editor|menu|tab|button|input|panel|group|main|highlight|cs|as|fp|sc)-[a-z0-9-]+|surface)(?:\/(\d+))?$/)) &&
      COLOR_PROPS[m[1]!])
    return done([{ property: COLOR_PROPS[m[1]!]!,
      value: withOpacity(`var(--${m[2]})`, m[3]) }]);
  // CSS-variable shorthand with opacity is a color: text-(--shell-fg)/50
  if ((m = body.match(/^([a-z]+)-\(--([a-z0-9-]+)\)\/(\d+)$/)) && COLOR_PROPS[m[1]!])
    return done([{ property: COLOR_PROPS[m[1]!]!,
      value: withOpacity(`var(--${m[2]})`, m[3]) }]);
  // typed CSS-variable shorthand: text-(color:--x), ring-(length:--x)
  if ((m = body.match(/^([a-z-]+)-\((color|length|percentage|number):--([a-z0-9-]+)\)(?:\/(\d+))?$/))) {
    const prop = m[2] === "color" ? COLOR_PROPS[m[1]!] : ARBITRARY_PROPS[m[1]!];
    if (prop) return done([{ property: prop,
      value: withOpacity(`var(--${m[3]})`, m[4]) }]);
  }
  // two-sided spacing var/arbitrary: px-(--tab-spacing), mx-[3px], py-[2px]
  if ((m = body.match(/^(px|py|mx|my)-\(--([a-z0-9-]+)\)$/)) ||
      (m = body.match(/^(px|py|mx|my)-\[(.+)\]$/))) {
    const value = m[0].includes("(--") ? `var(--${m[2]})`
      : m[2]!.replace(/_/g, " ");
    const sides = { px: ["padding-left", "padding-right"],
      py: ["padding-top", "padding-bottom"],
      mx: ["margin-left", "margin-right"],
      my: ["margin-top", "margin-bottom"] }[m[1]!]!;
    return done(sides.map((property) => ({ property,
      value: neg && !value.startsWith("-") ? `-${value}` : value })));
  }
  // palette color with arbitrary opacity: bg-red-500/[0.08]
  if ((m = body.match(/^([a-z]+)-([a-z]+-\d+)\/\[([0-9.]+)\]$/)) && COLOR_PROPS[m[1]!])
    return done([{ property: COLOR_PROPS[m[1]!]!,
      value: `color-mix(in oklab, var(--color-${m[2]}) ${Number(m[3]) * 100}%, transparent)` }]);

  // ring-offset color/width
  if ((m = body.match(/^ring-offset-(\d+)$/)))
    return done([{ property: "--tw-ring-offset-width", value: `${m[1]}px` }]);
  if ((m = body.match(/^ring-offset-(.+?)(?:\/(\d+))?$/))) {
    const tok = m[1]!;
    const color = tok === "transparent" ? "transparent"
      : tok === "current" ? "currentColor"
      : tok === "white" ? "#fff" : tok === "black" ? "#000"
      : THEME_TOKENS.has(tok) ? `var(--${tok})`
      : /^[a-z]+-\d+$/.test(tok) ? `var(--color-${tok})` : null;
    if (color) return done([{ property: "--tw-ring-offset-color",
      value: withOpacity(color, m[2]) }]);
  }
  // gradient stops + current/transparent colors for any color prop
  if ((m = body.match(/^([a-z]+)-(transparent|current|white|black|inherit)(?:\/(\d+))?$/)) &&
      COLOR_PROPS[m[1]!]) {
    const base = { transparent: "transparent", current: "currentColor",
      white: "#fff", black: "#000", inherit: "inherit" }[m[2]!]!;
    return done([{ property: COLOR_PROPS[m[1]!]!, value: withOpacity(base, m[3]) }]);
  }
  // filters
  if ((m = body.match(/^blur(?:-(none|sm|md|lg|xl|2xl|3xl))?$/)))
    return done([{ property: "filter", value: m[1] === "none" ? "none"
      : `blur(${({ sm: 4, md: 12, lg: 16, xl: 24, "2xl": 40, "3xl": 64 } as Record<string, number>)[m[1] ?? ""] ?? 8}px)` }]);
  if ((m = body.match(/^blur-\[(.+)\]$/)))
    return done([{ property: "filter", value: `blur(${m[1]})` }]);
  if ((m = body.match(/^backdrop-blur-\[(.+)\]$/)))
    return done([{ property: "backdrop-filter", value: `blur(${m[1]})` }]);
  if ((m = body.match(/^backdrop-blur-\(--([a-z0-9-]+)\)$/)))
    return done([{ property: "backdrop-filter", value: `blur(var(--${m[1]}))` }]);
  if ((m = body.match(/^backdrop-(brightness|contrast|saturate|grayscale|sepia|invert)-\[(.+)\]$/)))
    return done([{ property: "backdrop-filter", value: `${m[1]}(${m[2]})` }]);
  if ((m = body.match(/^(brightness|contrast|saturate)-(\d+)$/)))
    return done([{ property: "filter", value: `${m[1]}(${Number(m[2]) / 100})` }]);
  if ((m = body.match(/^(grayscale|sepia|invert)(?:-(\d+))?$/)))
    return done([{ property: "filter",
      value: `${m[1]}(${m[2] ? Number(m[2]) / 100 : 1})` }]);
  if ((m = body.match(/^hue-rotate-(\d+)$/)))
    return done([{ property: "filter", value: `hue-rotate(${neg ? "-" : ""}${m[1]}deg)` }]);
  if ((m = body.match(/^mix-blend-(multiply|screen|overlay|darken|lighten|difference|normal)$/)))
    return done([{ property: "mix-blend-mode", value: m[1]! }]);
  if ((m = body.match(/^bg-blend-(multiply|screen|overlay|darken|lighten|difference|normal)$/)))
    return done([{ property: "background-blend-mode", value: m[1]! }]);
  // decoration thickness/style, underline offset arbitrary
  if ((m = body.match(/^decoration-(\d+)$/)))
    return done([{ property: "text-decoration-thickness", value: `${m[1]}px` }]);
  if ((m = body.match(/^decoration-(solid|double|dotted|dashed|wavy)$/)))
    return done([{ property: "text-decoration-style", value: m[1]! }]);
  if ((m = body.match(/^underline-offset-\[(.+)\]$/)))
    return done([{ property: "text-underline-offset", value: m[1]! }]);
  // rounded side/corner sizes
  if ((m = body.match(/^rounded-([trblse]|tl|tr|bl|br|ss|se|es|ee)(?:-(none|xs|sm|md|lg|xl|2xl|3xl|full))?$/))) {
    const size = { none: "0px", xs: "0.125rem", sm: "0.25rem", md: "0.375rem",
      lg: "0.5rem", xl: "0.75rem", "2xl": "1rem", "3xl": "1.5rem",
      full: "9999px" }[m[2] ?? "md"]!;
    const corners: Record<string, string[]> = {
      t: ["border-top-left-radius", "border-top-right-radius"],
      b: ["border-bottom-left-radius", "border-bottom-right-radius"],
      l: ["border-top-left-radius", "border-bottom-left-radius"],
      r: ["border-top-right-radius", "border-bottom-right-radius"],
      s: ["border-start-start-radius", "border-end-start-radius"],
      e: ["border-start-end-radius", "border-end-end-radius"],
      tl: ["border-top-left-radius"], tr: ["border-top-right-radius"],
      bl: ["border-bottom-left-radius"], br: ["border-bottom-right-radius"],
      ss: ["border-start-start-radius"], se: ["border-start-end-radius"],
      es: ["border-end-start-radius"], ee: ["border-end-end-radius"] };
    return done(corners[m[1]!]!.map((property) => ({ property, value: size })));
  }
  // overscroll axis, translate arbitrary/fraction, leading fractional
  if ((m = body.match(/^overscroll-([xy])-(auto|contain|none)$/)))
    return done([{ property: `overscroll-behavior-${m[1]}`, value: m[2]! }]);
  if ((m = body.match(/^translate-([xy])-\[(.+)\]$/)))
    return done([{ property: m[1] === "x" ? "--translate-x" : "--translate-y",
      value: (neg ? "-" : "") + m[2]!.replace(/_/g, " ") }]);
  if ((m = body.match(/^translate-(\d+)\/(\d+)$/))) {
    const pct = `${(neg ? -1 : 1) * (Number(m[1]) / Number(m[2])) * 100}%`;
    return done([{ property: "--translate-x", value: pct },
      { property: "--translate-y", value: pct }]);
  }
  if ((m = body.match(/^leading-([0-9]+(?:\.[0-9]+)?)$/)))
    return done([{ property: "line-height",
      value: SPACING[m[1]!] ?? `${Number(m[1]) * 0.25}rem` }]);
  if ((m = body.match(/^opacity-(\d+)$/)))
    return done([{ property: "opacity", value: String(Number(m[1]) / 100) }]);
  // font-(--var): weight vs family by var name (Tailwind resolves by
  // the theme namespace the var belongs to)
  if ((m = body.match(/^font-\(--([a-z0-9-]+)\)$/)))
    return done([{ property: /weight/.test(m[1]!) ? "font-weight" : "font-family",
      value: `var(--${m[1]})` }]);
  // text-(length:...) with fallback / calc
  if ((m = body.match(/^text-\(length:(.+)\)$/)))
    return done([{ property: "font-size", value: m[1]!.replace(/_/g, " ") }]);
  if ((m = body.match(/^text-\(color:(.+)\)$/)))
    return done([{ property: "color", value: m[1]!.replace(/_/g, " ") }]);

  // Numeric spacing beyond the named scale (p-0.75, mt-4.5): Tailwind v4
  // derives any multiple of --spacing (0.25rem).
  const SPACING_ALL: Record<string, string[]> = {
    p: ["padding"], px: ["padding-left", "padding-right"],
    py: ["padding-top", "padding-bottom"], pt: ["padding-top"],
    pb: ["padding-bottom"], pl: ["padding-left"], pr: ["padding-right"],
    m: ["margin"], mx: ["margin-left", "margin-right"],
    my: ["margin-top", "margin-bottom"], mt: ["margin-top"],
    mb: ["margin-bottom"], ml: ["margin-left"], mr: ["margin-right"],
    gap: ["gap"], "gap-x": ["column-gap"], "gap-y": ["row-gap"],
    w: ["width"], h: ["height"], size: ["width", "height"],
    "space-x": ["child-margin-inline-start"],
    "space-y": ["child-margin-block-start"],
  };
  if ((m = body.match(/^([a-z]+(?:-[xy])?)-([0-9]+(?:\.[0-9]+)?)$/)) &&
      SPACING_ALL[m[1]!]) {
    const raw = SPACING[m[2]!] ?? `${Number(m[2]) * 0.25}rem`;
    return done(SPACING_ALL[m[1]!]!.map((property) =>
      ({ property, value: neg && raw !== "0px" ? `-${raw}` : raw })));
  }
  if ((m = body.match(/^(space-[xy])-\[(.+)\]$/)))
    return done(SPACING_ALL[m[1]!]!.map((property) =>
      ({ property, value: m![2]!.replace(/_/g, " ") })));
  if ((m = body.match(/^flex-(shrink|grow)(?:-(\d+))?$/)))
    return done([{ property: `flex-${m[1]}`,
      value: m[2] ?? "1" }]);
  if ((m = body.match(/^(w|h|min-w|max-w|min-h|max-h|basis)-(fit|min|max)$/)))
    return done([{ property: { w: "width", h: "height", "min-w": "min-width",
      "max-w": "max-width", "min-h": "min-height", "max-h": "max-height",
      basis: "flex-basis" }[m[1]!]!, value: `${m[2]}-content` }]);
  if ((m = body.match(/^(start|end)-(\d+)\/(\d+)$/)))
    return done([{ property: `inset-inline-${m[1] === "start" ? "start" : "end"}`,
      value: `${(neg ? -1 : 1) * (Number(m[2]) / Number(m[3])) * 100}%` }]);
  if (body === "blur-0")
    return done([{ property: "filter", value: "blur(0px)" }]);
  if ((m = body.match(/^(brightness|contrast|saturate)-\[(.+)\]$/)))
    return done([{ property: "filter", value: `${m[1]}(${m[2]})` }]);
  if ((m = body.match(/^(mix-blend|bg-blend)-([a-z-]+)$/)))
    return done([{ property: m[1] === "mix-blend" ? "mix-blend-mode"
      : "background-blend-mode", value: m[2]! }]);
  if ((m = body.match(/^ring-offset-\[(.+)\]$/)))
    return done([{ property: "--tw-ring-offset-color",
      value: m[1]!.replace(/_/g, " ") }]);
  if ((m = body.match(/^decoration-\[(.+)\]$/)))
    return done([{ property: "text-decoration-thickness",
      value: m[1]!.replace(/_/g, " ") }]);
  if (body === "drop-shadow" || body.startsWith("drop-shadow-"))
    return done([{ property: "filter",
      value: "drop-shadow(0 1px 2px rgb(0 0 0 / 0.1))" }]);
  if ((m = body.match(/^@container(?:\/[a-z0-9-]+)?$/)))
    return done([{ property: "container-type", value: "inline-size" }]);

  return undefined;
}

/** Split "hover:@md:bg-red-500" / "data-[state=open]:bg-x" into variants
 *  and base, respecting brackets. */
export function splitVariants(cls: string): { variants: string[]; base: string } {
  const parts: string[] = [];
  let depth = 0, cur = "";
  for (const ch of cls) {
    if (ch === "[" || ch === "(") depth++;
    if (ch === "]" || ch === ")") depth--;
    if (ch === ":" && depth === 0) { parts.push(cur); cur = ""; }
    else cur += ch;
  }
  parts.push(cur);
  return { variants: parts.slice(0, -1), base: parts[parts.length - 1]! };
}

/** The one canonical utility resolution order, shared by static lowering
 *  and the runtime class table emitted as data for dynamic className:
 *  font-(--var) via extra, theme overrides, base subset, extra families. */
export function resolveUtilityClass(base: string): StyleDecl[] | undefined {
  return (/^font-\(--/.test(base) ? extraClass(base) : undefined)
    ?? themeClass(base) ?? tailwindClass(base) ?? extraClass(base);
}
