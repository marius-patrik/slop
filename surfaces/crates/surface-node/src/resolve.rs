//! Canonical variant/extra resolution: one definition, both surfaces derive.
//!
//! `Style.variants` layers (hover/focus/dark/breakpoint/container/data-aria)
//! and `Style.extra` declarations used to be name-dropped by each surface
//! independently. Resolution now happens once here against a `SurfaceEnv`
//! (theme, viewport, container, motion) and a `NodeState` (hover/focus/
//! active/disabled/...), producing one effective `Style` plus exact
//! applied/dropped accounting. Surfaces render the resolved style and turn
//! `dropped` into named losses; they never re-decide variant semantics.
//!
//! Cascade order approximation (CSS specificity, deterministic): base <
//! breakpoint/container < dark < data/aria/has < state
//! (hover < focus < focus-visible < active < disabled). Within one class,
//! BTreeMap key order — source order is not preserved by emission, named
//! limitation. A layer applies only if EVERY segment matches; a segment
//! this resolver cannot evaluate drops the whole layer with the reason.

use crate::{Node, Style};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SurfaceEnv {
    /// Dark theme active (`dark:` variant). DockFlow default theme is dark.
    pub dark: bool,
    /// Viewport width in CSS px, for breakpoint variants (sm/md/lg/...).
    pub viewport_width_px: f32,
    /// Nearest container width in CSS px, for container variants (@md/...).
    /// Default = viewport width (full-window container assumption);
    /// surfaces with a real container ancestor width override it.
    /// None = explicitly unknown; container layers drop by name.
    pub container_width_px: Option<f32>,
    pub reduced_motion: bool,
    pub pointer_coarse: bool,
    pub rtl: bool,
}

impl Default for SurfaceEnv {
    fn default() -> Self {
        SurfaceEnv {
            dark: true,
            viewport_width_px: 1280.0,
            container_width_px: Some(1280.0),
            reduced_motion: false,
            pointer_coarse: false,
            rtl: false,
        }
    }
}

/// Interaction/structural state of one node at render time. Surfaces fill
/// hover/focus/active from their input state; disabled/checked/open and
/// data/aria matching derive from node attrs inside the resolver.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct NodeState {
    pub hover: bool,
    pub focus: bool,
    pub focus_visible: bool,
    pub active: bool,
    /// Index among siblings / sibling count, for first:/last:/odd:/even:.
    /// None = unknown; structural layers drop by name.
    pub sibling_index: Option<usize>,
    pub sibling_count: Option<usize>,
    /// Ancestor group/peer state for group-hover:/peer-focus: etc.
    pub group_hover: bool,
    pub group_focus: bool,
    pub peer_hover: bool,
    pub peer_focus: bool,
    pub peer_checked: bool,
    pub focus_within: bool,
    /// Data attributes of ancestors, for group-data-[k=v] variants.
    /// Filled by resolved_tree; nearest ancestor wins.
    pub ancestor_data: std::collections::BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedStyle {
    /// Effective style: variants consumed, applicable extra folded in.
    /// Remaining `extra` entries are exactly the dropped declarations.
    pub style: Style,
    /// Variant keys / extra properties applied, in cascade order.
    pub applied: Vec<String>,
    /// (variant key or extra property, reason) not applied.
    pub dropped: Vec<(String, String)>,
}

const BREAKPOINTS: [(&str, f32); 5] = [
    ("sm", 640.0), ("md", 768.0), ("lg", 1024.0),
    ("xl", 1280.0), ("2xl", 1536.0),
];
/// Tailwind container-query sizes (@3xs..@7xl), rem at 16px root.
const CONTAINERS: [(&str, f32); 13] = [
    ("3xs", 256.0), ("2xs", 288.0), ("xs", 320.0), ("sm", 384.0),
    ("md", 448.0), ("lg", 512.0), ("xl", 576.0), ("2xl", 672.0),
    ("3xl", 768.0), ("4xl", 896.0), ("5xl", 1024.0), ("6xl", 1152.0),
    ("7xl", 1280.0),
];

fn attr_truthy(node: &Node, name: &str) -> bool {
    match node.attrs.get(name) {
        Some(serde_json::Value::Bool(b)) => *b,
        Some(serde_json::Value::String(s)) => s != "false",
        Some(_) => true,
        None => false,
    }
}

fn attr_equals(node: &Node, name: &str, want: &str) -> bool {
    match node.attrs.get(name) {
        Some(serde_json::Value::String(s)) => s == want,
        Some(serde_json::Value::Bool(b)) => want == b.to_string(),
        Some(serde_json::Value::Number(n)) => want == n.to_string(),
        _ => false,
    }
}

/// Split a variant key on top-level ':' (bracket/paren aware).
fn segments(key: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut depth = 0i32;
    let mut cur = String::new();
    for ch in key.chars() {
        match ch {
            '[' | '(' => { depth += 1; cur.push(ch); }
            ']' | ')' => { depth -= 1; cur.push(ch); }
            ':' if depth == 0 => { out.push(std::mem::take(&mut cur)); }
            _ => cur.push(ch),
        }
    }
    out.push(cur);
    out
}

enum Seg {
    Match(u8),          // cascade class
    NoMatch,            // condition false in this env/state: layer inactive
    Unknown(String),    // cannot evaluate: layer dropped with reason
}

fn parse_len_px(v: &str) -> Option<f32> {
    let v = v.trim();
    if let Some(n) = v.strip_suffix("px") { n.parse().ok() }
    else if let Some(n) = v.strip_suffix("rem") { n.parse::<f32>().ok().map(|n| n * 16.0) }
    else if let Some(n) = v.strip_suffix("em") { n.parse::<f32>().ok().map(|n| n * 16.0) }
    else { v.parse().ok() }
}

fn segment(seg: &str, node: &Node, env: &SurfaceEnv, st: &NodeState) -> Seg {
    let disabled = attr_truthy(node, "disabled")
        || attr_equals(node, "aria-disabled", "true")
        || attr_equals(node, "data-disabled", "true");
    match seg {
        "hover" => return if st.hover { Seg::Match(40) } else { Seg::NoMatch },
        "focus" => return if st.focus { Seg::Match(41) } else { Seg::NoMatch },
        "focus-visible" => return if st.focus_visible || st.focus {
            Seg::Match(42) } else { Seg::NoMatch },
        "focus-within" => return if st.focus_within || st.focus {
            Seg::Match(41) } else { Seg::NoMatch },
        "rtl" => return if env.rtl { Seg::Match(15) } else { Seg::NoMatch },
        "ltr" => return if env.rtl { Seg::NoMatch } else { Seg::Match(15) },
        // @starting-style: entry-transition start state, inactive at rest.
        "starting" => return Seg::NoMatch,
        "active" => return if st.active { Seg::Match(43) } else { Seg::NoMatch },
        "disabled" => return if disabled { Seg::Match(44) } else { Seg::NoMatch },
        "enabled" => return if disabled { Seg::NoMatch } else { Seg::Match(44) },
        "checked" => return if attr_truthy(node, "checked")
            || attr_equals(node, "aria-checked", "true")
            || attr_equals(node, "data-state", "checked") {
            Seg::Match(44) } else { Seg::NoMatch },
        "required" => return if attr_truthy(node, "required") {
            Seg::Match(30) } else { Seg::NoMatch },
        "read-only" => return if attr_truthy(node, "readOnly")
            || attr_truthy(node, "readonly") {
            Seg::Match(30) } else { Seg::NoMatch },
        "dark" => return if env.dark { Seg::Match(20) } else { Seg::NoMatch },
        "light" | "not-dark" => return if env.dark {
            Seg::NoMatch } else { Seg::Match(20) },
        "motion-safe" => return if env.reduced_motion {
            Seg::NoMatch } else { Seg::Match(15) },
        "motion-reduce" => return if env.reduced_motion {
            Seg::Match(15) } else { Seg::NoMatch },
        "pointer-fine" => return if env.pointer_coarse {
            Seg::NoMatch } else { Seg::Match(15) },
        "pointer-coarse" => return if env.pointer_coarse {
            Seg::Match(15) } else { Seg::NoMatch },
        "group-hover" => return if st.group_hover {
            Seg::Match(40) } else { Seg::NoMatch },
        "group-focus" | "group-focus-visible" => return if st.group_focus {
            Seg::Match(41) } else { Seg::NoMatch },
        "peer-hover" => return if st.peer_hover {
            Seg::Match(40) } else { Seg::NoMatch },
        "peer-focus" | "peer-focus-visible" => return if st.peer_focus {
            Seg::Match(41) } else { Seg::NoMatch },
        "peer-checked" => return if st.peer_checked {
            Seg::Match(44) } else { Seg::NoMatch },
        "first" | "last" | "only" | "odd" | "even" => {
            return match (st.sibling_index, st.sibling_count) {
                (Some(i), Some(n)) => {
                    let m = match seg {
                        "first" => i == 0,
                        "last" => i + 1 == n,
                        "only" => n == 1,
                        "odd" => i % 2 == 0,   // CSS :nth-child(odd) = 1st,3rd
                        _ => i % 2 == 1,
                    };
                    if m { Seg::Match(25) } else { Seg::NoMatch }
                }
                _ => Seg::Unknown(format!(
                    "structural variant '{seg}' needs sibling position")),
            };
        }
        "before" | "after" | "placeholder" | "selection" | "marker"
        | "backdrop" | "file" | "first-letter" | "first-line" => {
            return Seg::Unknown(format!(
                "pseudo-element '::{seg}' has no node in the tree"));
        }
        "visited" | "target" | "autofill" | "inert" | "open" => {
            return Seg::Unknown(format!(
                "variant '{seg}' state is not tracked by surfaces"));
        }
        "*" | "**" => return Seg::Unknown(
            "child/descendant selector variant targets descendants, not this node".into()),
        _ => {}
    }
    // Breakpoints: sm/md/... and max-sm/...
    for (name, px) in BREAKPOINTS {
        if seg == name {
            return if env.viewport_width_px >= px {
                Seg::Match(10) } else { Seg::NoMatch };
        }
        if seg == format!("max-{name}") {
            return if env.viewport_width_px < px {
                Seg::Match(10) } else { Seg::NoMatch };
        }
    }
    // Container variants: @md, @max-md, @min-[400px], @[400px]
    if let Some(rest0) = seg.strip_prefix('@') {
        // Named container suffix (@md/sidebar) selects the container;
        // env carries one container width, so the name is stripped.
        let rest = rest0.split('/').next().unwrap_or(rest0);
        let width = match env.container_width_px {
            Some(w) => w,
            None => return Seg::Unknown(
                "container variant but no container width in env".into()),
        };
        for (name, px) in CONTAINERS {
            if rest == name {
                return if width >= px { Seg::Match(11) } else { Seg::NoMatch };
            }
            if rest == format!("max-{name}") {
                return if width < px { Seg::Match(11) } else { Seg::NoMatch };
            }
        }
        if let Some(inner) = rest.strip_prefix("min-[")
            .and_then(|s| s.strip_suffix(']')) {
            return match parse_len_px(inner) {
                Some(px) => if width >= px {
                    Seg::Match(11) } else { Seg::NoMatch },
                None => Seg::Unknown(format!("unparseable container size '{seg}'")),
            };
        }
        if let Some(inner) = rest.strip_prefix("max-[")
            .and_then(|s| s.strip_suffix(']')) {
            return match parse_len_px(inner) {
                Some(px) => if width < px {
                    Seg::Match(11) } else { Seg::NoMatch },
                None => Seg::Unknown(format!("unparseable container size '{seg}'")),
            };
        }
        // Arbitrary container size: @[26rem] = min-width 26rem.
        if let Some(inner) = rest.strip_prefix('[')
            .and_then(|s| s.strip_suffix(']')) {
            return match parse_len_px(inner) {
                Some(px) => if width >= px {
                    Seg::Match(11) } else { Seg::NoMatch },
                None => Seg::Unknown(format!("unparseable container size '{seg}'")),
            };
        }
        return Seg::Unknown(format!("unknown container variant '{seg}'"));
    }
    // Arbitrary min/max width: min-[400px], max-[400px]
    for (prefix, is_min) in [("min-[", true), ("max-[", false)] {
        if let Some(inner) = seg.strip_prefix(prefix)
            .and_then(|s| s.strip_suffix(']')) {
            return match parse_len_px(inner) {
                Some(px) => {
                    let m = if is_min { env.viewport_width_px >= px }
                        else { env.viewport_width_px < px };
                    if m { Seg::Match(10) } else { Seg::NoMatch }
                }
                None => Seg::Unknown(format!("unparseable breakpoint '{seg}'")),
            };
        }
    }
    // Named group/peer: group-hover/message, peer-focus/input — the name
    // selects which ancestor/sibling; state flags are per-surface, so the
    // name is stripped and the base segment evaluated.
    if (seg.starts_with("group-") || seg.starts_with("peer-"))
        && seg.contains('/') {
        let base = seg.split('/').next().unwrap();
        return segment(base, node, env, st);
    }
    // group-data-[collapsible=icon] / group-not-data-[mounted]:
    // ancestor data attributes (filled by resolved_tree).
    for (prefix, neg) in [("group-data-[", false), ("group-not-data-[", true)] {
        if let Some(inner) = seg.strip_prefix(prefix)
            .and_then(|s| s.strip_suffix(']')) {
            let hit = match inner.split_once('=') {
                Some((k, v)) => st.ancestor_data
                    .get(&format!("data-{k}")).map(|x| x == v).unwrap_or(false),
                None => st.ancestor_data.contains_key(&format!("data-{inner}")),
            };
            return if hit != neg { Seg::Match(30) } else { Seg::NoMatch };
        }
    }
    if seg == "group-open" || seg == "group-expanded" {
        let hit = st.ancestor_data.get("data-state")
            .map(|v| v == "open").unwrap_or(false)
            || st.ancestor_data.contains_key("data-open");
        return if hit { Seg::Match(30) } else { Seg::NoMatch };
    }
    // Arbitrary media: [@media(pointer:coarse)],
    // [@media(hover:hover)_and_(pointer:fine)]
    if let Some(inner) = seg.strip_prefix("[@media(")
        .and_then(|s| s.strip_suffix(")]")) {
        let mut verdict = Seg::Match(15);
        for cond in inner.split("_and_") {
            let cond = cond.trim_matches(|c| c == '(' || c == ')');
            let m = match cond {
                "pointer:coarse" => Some(env.pointer_coarse),
                "pointer:fine" => Some(!env.pointer_coarse),
                "hover:hover" => Some(!env.pointer_coarse),
                "hover:none" => Some(env.pointer_coarse),
                "prefers-reduced-motion:reduce" => Some(env.reduced_motion),
                "prefers-reduced-motion:no-preference" => Some(!env.reduced_motion),
                "prefers-color-scheme:dark" => Some(env.dark),
                "prefers-color-scheme:light" => Some(!env.dark),
                _ => None,
            };
            match m {
                Some(true) => {}
                Some(false) => { verdict = Seg::NoMatch; break; }
                None => {
                    verdict = Seg::Unknown(format!(
                        "arbitrary media condition '{cond}' not evaluated"));
                    break;
                }
            }
        }
        return verdict;
    }
    // data-[state=open] / data-[disabled] / data-open (presence shorthand)
    if let Some(inner) = seg.strip_prefix("data-[")
        .and_then(|s| s.strip_suffix(']')) {
        return match inner.split_once('=') {
            Some((k, v)) => if attr_equals(node, &format!("data-{k}"), v) {
                Seg::Match(30) } else { Seg::NoMatch },
            None => if node.attrs.contains_key(&format!("data-{inner}")) {
                Seg::Match(30) } else { Seg::NoMatch },
        };
    }
    if let Some(name) = seg.strip_prefix("data-") {
        if !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            return if node.attrs.contains_key(&format!("data-{name}")) {
                Seg::Match(30) } else { Seg::NoMatch };
        }
    }
    // aria-[expanded=true] / aria-expanded (shorthand for =true)
    if let Some(inner) = seg.strip_prefix("aria-[")
        .and_then(|s| s.strip_suffix(']')) {
        return match inner.split_once('=') {
            Some((k, v)) => if attr_equals(node, &format!("aria-{k}"), v) {
                Seg::Match(30) } else { Seg::NoMatch },
            None => if node.attrs.contains_key(&format!("aria-{inner}")) {
                Seg::Match(30) } else { Seg::NoMatch },
        };
    }
    if let Some(name) = seg.strip_prefix("aria-") {
        if !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            return if attr_equals(node, &format!("aria-{name}"), "true") {
                Seg::Match(30) } else { Seg::NoMatch };
        }
    }
    // not-aria-[haspopup] / not-data-[...] negation of attr variants
    if let Some(rest) = seg.strip_prefix("not-") {
        return match segment(rest, node, env, st) {
            Seg::Match(c) => {
                let _ = c;
                Seg::NoMatch
            }
            Seg::NoMatch => Seg::Match(30),
            Seg::Unknown(r) => Seg::Unknown(r),
        };
    }
    // has-data-[icon=inline-end]: applies if a descendant carries the
    // data attribute (Base UI button icon slots).
    if let Some(inner) = seg.strip_prefix("has-data-[")
        .and_then(|s| s.strip_suffix(']')) {
        fn desc_has(n: &Node, name: &str, want: Option<&str>) -> bool {
            n.children.iter().any(|c| {
                let hit = match want {
                    Some(v) => attr_equals(c, name, v),
                    None => c.attrs.contains_key(name),
                };
                hit || desc_has(c, name, want)
            })
        }
        return match inner.split_once('=') {
            Some((k, v)) => if desc_has(node, &format!("data-{k}"), Some(v)) {
                Seg::Match(30) } else { Seg::NoMatch },
            None => if desc_has(node, &format!("data-{inner}"), None) {
                Seg::Match(30) } else { Seg::NoMatch },
        };
    }
    if seg.starts_with("has-") || seg.starts_with("in-")
        || seg.starts_with("supports-") || seg.starts_with('[') {
        return Seg::Unknown(format!(
            "variant '{seg}' depends on descendants/ancestors or arbitrary selector"));
    }
    Seg::Unknown(format!("unknown variant segment '{seg}'"))
}

/// Overlay `over` onto `base`: every set field in `over` wins.
fn overlay(base: &mut Style, over: &Style) {
    macro_rules! fields {
        ($($f:ident),+ $(,)?) => {
            $( if over.$f.is_some() { base.$f = over.$f.clone(); } )+
        };
    }
    fields!(
        display, flex_direction, gap, padding, margin, width, height,
        min_width, min_height, max_width, max_height, flex_grow,
        flex_shrink, align_items, justify_content, background, color,
        border_width, border_color, border_radius, font_size, font_weight,
        opacity, overflow, position, z_index, shadow, cursor, inset,
        line_height, line_height_ratio, white_space, flex_wrap,
        text_overflow, text_align, font_family, font_style,
        font_variant_numeric, letter_spacing, text_transform,
        text_decoration, visibility, pointer_events, user_select,
        object_fit, align_self, align_content, justify_items, flex_basis,
        order, aspect_ratio, border_style, outline, outline_offset,
        grid_template_columns, grid_template_rows, grid_column, grid_row,
        background_image, fill, stroke, stroke_width, transform,
        transition, animation, word_break, overflow_wrap, list_style,
        vertical_align, container_type
    );
    for (k, v) in &over.extra {
        base.extra.insert(k.clone(), v.clone());
    }
}

/// Fold motion declarations from `extra` into typed spec strings.
/// Longhand lists zip by index (CSS list matching: shorter lists repeat).
/// Consumed declarations leave `extra` and count applied; anything that
/// does not parse into a spec stays for the named-drop path.
fn fold_motion(extra: &mut BTreeMap<String, String>, style: &mut Style,
               applied: &mut Vec<String>,
               dropped: &mut Vec<(String, String)>) {
    use crate::motion::{parse_animations, parse_transitions, split_list};
    let take = |extra: &mut BTreeMap<String, String>, k: &str|
        extra.remove(k);
    // Transition: shorthand wins, else compose longhands.
    if let Some(shorthand) = take(extra, "transition") {
        match parse_transitions(&shorthand) {
            Ok(_) => {
                style.transition = Some(shorthand);
                applied.push("transition".into());
            }
            Err(_) => {
                extra.insert("transition".into(), shorthand);
            }
        }
    } else if extra.contains_key("transition-property")
        || extra.contains_key("transition-duration") {
        let props = take(extra, "transition-property")
            .unwrap_or_else(|| "all".into());
        let durs = take(extra, "transition-duration")
            .unwrap_or_else(|| "0s".into());
        let easings = take(extra, "transition-timing-function")
            .unwrap_or_else(|| "ease".into());
        let delays = take(extra, "transition-delay")
            .unwrap_or_else(|| "0s".into());
        let (pl, dl, el, yl) = (split_list(&props), split_list(&durs),
            split_list(&easings), split_list(&delays));
        let pick = |l: &[String], i: usize, dflt: &str| -> String {
            if l.is_empty() { dflt.into() } else { l[i % l.len()].clone() }
        };
        let composed = pl.iter().enumerate().map(|(i, p)| format!(
            "{p} {} {} {}", pick(&dl, i, "0s"), pick(&el, i, "ease"),
            pick(&yl, i, "0s"))).collect::<Vec<_>>().join(", ");
        match parse_transitions(&composed) {
            Ok(_) => {
                style.transition = Some(composed);
                for k in ["transition-property", "transition-duration",
                          "transition-timing-function", "transition-delay"] {
                    applied.push(k.into());
                }
            }
            Err(_) => {
                // Restore verbatim; named-drop path reports each.
                extra.insert("transition-property".into(), props);
                extra.insert("transition-duration".into(), durs);
                extra.insert("transition-timing-function".into(), easings);
                extra.insert("transition-delay".into(), delays);
            }
        }
    }
    // Animation longhands compose into the typed animation string
    // (shorthand already lands in style.animation at emission).
    if extra.contains_key("animation-name") {
        let names = take(extra, "animation-name").unwrap();
        let durs = take(extra, "animation-duration")
            .unwrap_or_else(|| "0s".into());
        let easings = take(extra, "animation-timing-function")
            .unwrap_or_else(|| "ease".into());
        let delays = take(extra, "animation-delay")
            .unwrap_or_else(|| "0s".into());
        let counts = take(extra, "animation-iteration-count")
            .unwrap_or_else(|| "1".into());
        let fills = take(extra, "animation-fill-mode")
            .unwrap_or_else(|| "none".into());
        let dirs = take(extra, "animation-direction")
            .unwrap_or_else(|| "normal".into());
        let (nl, dl, el, yl, cl, fl, rl) = (split_list(&names),
            split_list(&durs), split_list(&easings), split_list(&delays),
            split_list(&counts), split_list(&fills), split_list(&dirs));
        let pick = |l: &[String], i: usize, dflt: &str| -> String {
            if l.is_empty() { dflt.into() } else { l[i % l.len()].clone() }
        };
        let composed = nl.iter().enumerate().map(|(i, n)| format!(
            "{n} {} {} {} {} {} {}", pick(&dl, i, "0s"),
            pick(&el, i, "ease"), pick(&yl, i, "0s"), pick(&cl, i, "1"),
            pick(&fl, i, "none"), pick(&rl, i, "normal")))
            .collect::<Vec<_>>().join(", ");
        match parse_animations(&composed) {
            Ok(_) => {
                style.animation = Some(composed);
                for k in ["animation-name", "animation-duration",
                          "animation-timing-function", "animation-delay",
                          "animation-iteration-count", "animation-fill-mode",
                          "animation-direction"] {
                    applied.push(k.into());
                }
            }
            Err(_) => {
                extra.insert("animation-name".into(), names);
                extra.insert("animation-duration".into(), durs);
            }
        }
    }
    // Validate typed animation shorthand so unknown/unparseable specs are
    // named here, not silently carried.
    if let Some(a) = &style.animation {
        if let Err(e) = parse_animations(a) {
            dropped.push(("animation".into(), e));
        }
    }
}

/// Fold applicable `Style.extra` declarations into typed fields.
/// Returns (applied, dropped-with-reason); dropped stay in `style.extra`.
fn apply_extra(style: &mut Style) -> (Vec<String>, Vec<(String, String)>) {
    let mut applied = Vec::new();
    let mut dropped = Vec::new();
    let mut extra: BTreeMap<String, String> = std::mem::take(&mut style.extra);
    // Motion longhands/shorthand fold into the typed transition/animation
    // spec strings (canonical motion data, motion.rs); surfaces animate
    // from those. Unparseable motion stays dropped by name below.
    fold_motion(&mut extra, style, &mut applied, &mut dropped);
    // Custom properties first: they feed var() in transform etc.
    let customs: BTreeMap<&str, &str> = extra.iter()
        .filter(|(k, _)| k.starts_with("--"))
        .map(|(k, v)| (k.as_str(), v.as_str())).collect();
    for (prop, val) in &extra {
        let v = val.trim();
        match prop.as_str() {
            // space-x/space-y: margin on every child but the first is
            // layout-equivalent to gap between children.
            "child-margin-inline-start" | "child-margin-block-start" => {
                match parse_len_px(v) {
                    Some(px) => {
                        if style.gap.is_none() { style.gap = Some(px); }
                        applied.push(prop.clone());
                    }
                    None => dropped.push((prop.clone(),
                        format!("unparseable child margin '{v}'"))),
                }
            }
            // sr-only clip: visually hidden, keep for a11y tree.
            "clip" | "clip-path" => {
                if v.contains("rect(0") || v.contains("inset(50%") {
                    style.visibility = Some("hidden".into());
                    applied.push(prop.clone());
                } else {
                    dropped.push((prop.clone(),
                        format!("clip '{v}' not mapped to a surface clip")));
                }
            }
            "margin-inline-start" | "margin-left" | "margin-inline-end"
            | "margin-right" | "margin-top" | "margin-bottom"
            | "margin-block-start" | "margin-block-end" => {
                match parse_len_px(v) {
                    Some(px) => {
                        let m = style.margin.get_or_insert_with(Default::default);
                        match prop.as_str() {
                            "margin-inline-start" | "margin-left"
                            | "margin-block-start" if prop.contains("block") => m.top = px,
                            "margin-inline-start" | "margin-left" => m.left = px,
                            "margin-inline-end" | "margin-right" => m.right = px,
                            "margin-top" => m.top = px,
                            _ => m.bottom = px,
                        }
                        applied.push(prop.clone());
                    }
                    None => dropped.push((prop.clone(),
                        format!("unparseable margin '{v}'"))),
                }
            }
            "padding-left" | "padding-right" | "padding-top"
            | "padding-bottom" | "padding-inline-start"
            | "padding-inline-end" | "padding-block-start"
            | "padding-block-end" => {
                match parse_len_px(v) {
                    Some(px) => {
                        let pad = style.padding.get_or_insert_with(Default::default);
                        match prop.as_str() {
                            "padding-left" | "padding-inline-start" => pad.left = px,
                            "padding-right" | "padding-inline-end" => pad.right = px,
                            "padding-top" | "padding-block-start" => pad.top = px,
                            _ => pad.bottom = px,
                        }
                        applied.push(prop.clone());
                    }
                    None => dropped.push((prop.clone(),
                        format!("unparseable padding '{v}'"))),
                }
            }
            "isolation" | "backface-visibility" => {
                applied.push(prop.clone());
            }
            "border-radius" => {
                match parse_len_px(v.split_whitespace().next().unwrap_or(v)) {
                    Some(px) => {
                        style.border_radius = Some(px);
                        applied.push(prop.clone());
                    }
                    None => dropped.push((prop.clone(),
                        format!("unparseable border-radius '{v}'"))),
                }
            }
            "outline-color" | "outline-width" | "outline-style"
            | "outline-offset" => {
                // Compose into the typed outline string surfaces carry.
                let cur = style.outline.take().unwrap_or_default();
                style.outline = Some(format!("{cur} {v}").trim().to_string());
                applied.push(prop.clone());
            }
            "scale" | "rotate" | "translate" => {
                let fn_name = prop.as_str();
                let args = v.replace(' ', ", ");
                let cur = style.transform.take().unwrap_or_default();
                style.transform = Some(
                    format!("{cur} {fn_name}({args})").trim().to_string());
                applied.push(prop.clone());
            }
            "-webkit-tap-highlight-color" | "-webkit-text-size-adjust"
            | "font-synthesis" | "text-rendering" | "-webkit-font-smoothing"
            | "-moz-osx-font-smoothing" => {
                applied.push(prop.clone());
            }
            // Rendering hints / rest-state no-ops: applying them changes
            // nothing visually, which is the correct application.
            "will-change" | "contain" | "content-visibility"
            | "forced-color-adjust" | "print-color-adjust"
            | "-webkit-print-color-adjust" | "touch-action"
            | "overscroll-behavior" | "scroll-behavior"
            | "scroll-margin" | "scroll-padding" | "text-indent"
            | "box-sizing" | "--marker" => {
                applied.push(prop.clone());
            }
            // Motion leftovers fold_motion could not parse into a spec.
            p if p.starts_with("transition") || p.starts_with("animation") => {
                dropped.push((prop.clone(),
                    format!("motion declaration '{prop}: {v}' not parseable into a canonical motion spec")));
            }
            "transform-origin" => {
                dropped.push((prop.clone(),
                    "transform-origin carried; surface transform mapping pending".into()));
            }
            p if p.starts_with("--") => {
                // Consumed below if referenced by transform; otherwise a
                // custom property with no consumer in the resolved style.
                let needle = format!("var({p}");
                let referenced = [style.transform.as_deref(),
                        style.shadow.as_deref(),
                        style.background_image.as_deref(),
                        style.outline.as_deref()]
                    .into_iter().flatten()
                    .any(|t| t.contains(&needle))
                    || extra.values().any(|v| v.contains(&needle));
                if referenced {
                    applied.push(prop.clone());
                } else {
                    dropped.push((prop.clone(),
                        "custom property with no consumer in resolved style".into()));
                }
            }
            _ => dropped.push((prop.clone(),
                format!("declaration {prop}: {v} has no typed Style field or surface mapping yet"))),
        }
    }
    // Resolve var(--x[, fallback]) in transform from custom properties.
    if let Some(t) = style.transform.clone() {
        let mut out = t.clone();
        for _ in 0..16 {
            let Some(i) = out.find("var(--") else { break };
            let Some(j) = out[i..].find(')').map(|j| i + j) else { break };
            let inner = &out[i + 4..j];
            let (name, fallback) = match inner.split_once(',') {
                Some((n, f)) => (n.trim(), Some(f.trim())),
                None => (inner.trim(), None),
            };
            let replacement = customs.get(name).copied().or(fallback);
            match replacement {
                Some(r) => out = format!("{}{}{}", &out[..i], r, &out[j + 1..]),
                None => break,
            }
        }
        style.transform = Some(out);
    }
    // Dropped declarations stay visible in extra (never silent).
    for (prop, _) in &dropped {
        if let Some(v) = extra.get(prop) {
            style.extra.insert(prop.clone(), v.clone());
        }
    }
    (applied, dropped)
}

/// Resolve one node's effective style for a surface environment + state.
pub fn resolve_style(node: &Node, env: &SurfaceEnv, st: &NodeState) -> ResolvedStyle {
    let mut style = node.style.clone();
    let variants = std::mem::take(&mut style.variants);
    let mut layers: Vec<(u8, String, Style)> = Vec::new();
    let mut dropped: Vec<(String, String)> = Vec::new();
    for (key, layer) in &variants {
        let mut class = 0u8;
        let mut verdict = Ok(());
        for seg in segments(key) {
            match segment(&seg, node, env, st) {
                Seg::Match(c) => class = class.max(c),
                Seg::NoMatch => { verdict = Err(None); break; }
                Seg::Unknown(r) => { verdict = Err(Some(r)); break; }
            }
        }
        match verdict {
            Ok(()) => layers.push((class, key.clone(), (**layer).clone())),
            // Inactive in this env/state is correct CSS behaviour, not a
            // loss. Only unevaluable layers are dropped by name.
            Err(None) => {}
            Err(Some(reason)) => dropped.push((key.clone(), reason)),
        }
    }
    layers.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let mut applied: Vec<String> = Vec::new();
    for (_, key, layer) in &layers {
        // Nested variants inside a layer (should not occur) are not
        // recursed; surface them as dropped rather than losing them.
        for nested in layer.variants.keys() {
            dropped.push((format!("{key}:{nested}"),
                "nested variant layer inside variant layer".into()));
        }
        let mut flat = layer.clone();
        flat.variants.clear();
        overlay(&mut style, &flat);
        applied.push(key.clone());
    }
    let (extra_applied, extra_dropped) = apply_extra(&mut style);
    applied.extend(extra_applied);
    dropped.extend(extra_dropped);
    ResolvedStyle { style, applied, dropped }
}

/// Resolve a whole tree: returns a clone whose styles are effective
/// (variants/extra consumed) plus per-path applied/dropped accounting.
/// `state_for` supplies interaction state per node path; sibling position
/// is filled in by the walk. Surfaces render the resolved clone and turn
/// dropped entries into named losses — one resolution, every surface.
pub fn resolved_tree(
    root: &Node,
    env: &SurfaceEnv,
    state_for: &dyn Fn(&[usize], &Node) -> NodeState,
) -> (Node, Vec<(Vec<usize>, Vec<String>, Vec<(String, String)>)>) {
    // Descendant-selector layers ([&_svg], [&>*]) style descendants, not
    // the node carrying them. They travel down the walk and overlay onto
    // matching descendants; accounting records them where they land.
    #[derive(Clone)]
    struct DescLayer { key: String, style: Style, direct_only: bool,
                       icon_only: bool, not_size_class: bool }
    fn desc_layer(key: &str, style: &Style) -> Option<DescLayer> {
        let segs = segments(key);
        let last = segs.last()?;
        let (direct_only, icon_only, not_size_class) = match last.as_str() {
            "[&>*]" | "*" | "[&_*]" | "**" => (true, false, false),
            "[&_svg]" | "[&>svg]" => (last.starts_with("[&>"), true, false),
            "[&_svg:not([class*='size-'])]" => (false, true, true),
            _ => return None,
        };
        // Only single-segment descendant layers are applied this way;
        // compound (hover:[&_svg]) stays dropped by name.
        if segs.len() != 1 { return None; }
        Some(DescLayer { key: key.to_string(), style: style.clone(),
            direct_only, icon_only, not_size_class })
    }
    fn walk(
        n: &Node,
        env: &SurfaceEnv,
        path: &mut Vec<usize>,
        sibling: (Option<usize>, Option<usize>),
        state_for: &dyn Fn(&[usize], &Node) -> NodeState,
        accounting: &mut Vec<(Vec<usize>, Vec<String>, Vec<(String, String)>)>,
        inherited_desc: &[DescLayer],
        ancestor_data: &std::collections::BTreeMap<String, String>,
    ) -> Node {
        let mut st = state_for(path, n);
        if st.sibling_index.is_none() { st.sibling_index = sibling.0; }
        if st.sibling_count.is_none() { st.sibling_count = sibling.1; }
        if st.ancestor_data.is_empty() {
            st.ancestor_data = ancestor_data.clone();
        }
        let mut r = resolve_style(n, env, &st);
        // Descendant layers carried by this node: not dropped here, they
        // apply (or not) on descendants below.
        let own_desc: Vec<DescLayer> = n.style.variants.iter()
            .filter_map(|(k, v)| desc_layer(k, v)).collect();
        if !own_desc.is_empty() {
            r.dropped.retain(|(k, _)| !own_desc.iter().any(|d| &d.key == k));
        }
        // Inherited descendant layers landing on this node.
        for layer in inherited_desc {
            let icon_ok = !layer.icon_only || n.kind == crate::Kind::Icon;
            let size_ok = !layer.not_size_class || !n
                .attr_str("class_name").map(|c| c.contains("size-"))
                .unwrap_or(false);
            if icon_ok && size_ok {
                let mut flat = layer.style.clone();
                flat.variants.clear();
                overlay(&mut r.style, &flat);
                r.applied.push(format!("descendant:{}", layer.key));
            }
        }
        if !r.applied.is_empty() || !r.dropped.is_empty() {
            accounting.push((path.clone(), r.applied, r.dropped));
        }
        let mut out = n.clone();
        out.style = r.style;
        let count = n.children.len();
        let mut child_desc: Vec<DescLayer> = inherited_desc.iter()
            .filter(|l| !l.direct_only).cloned().collect();
        child_desc.extend(own_desc);
        out.children = n.children.iter().enumerate().map(|(i, c)| {
            path.push(i);
            let mut child_data = ancestor_data.clone();
            for (k, v) in &n.attrs {
                if k.starts_with("data-") {
                    let val = match v {
                        serde_json::Value::String(s) => s.clone(),
                        serde_json::Value::Bool(b) => b.to_string(),
                        _ => String::new(),
                    };
                    child_data.insert(k.clone(), val);
                }
            }
            let child = walk(c, env, path, (Some(i), Some(count)),
                state_for, accounting, &child_desc, &child_data);
            path.pop();
            child
        }).collect();
        out
    }
    let mut accounting = Vec::new();
    let tree = walk(root, env, &mut Vec::new(), (None, None),
        state_for, &mut accounting, &[],
        &std::collections::BTreeMap::new());
    (tree, accounting)
}

/// Whole-tree accounting: (applied variant layers, dropped variant layers,
/// applied extra, dropped extra) under one env, default node state with
/// sibling positions filled. This is the variant/extra applied count.
pub fn resolve_tree_counts(root: &Node, env: &SurfaceEnv)
    -> (usize, usize, usize, usize) {
    fn walk(n: &Node, env: &SurfaceEnv, st: NodeState,
            acc: &mut (usize, usize, usize, usize)) {
        let r = resolve_style(n, env, &st);
        for a in &r.applied {
            if n.style.variants.contains_key(a) { acc.0 += 1; } else { acc.2 += 1; }
        }
        for (d, _) in &r.dropped {
            if n.style.variants.contains_key(d) { acc.1 += 1; } else { acc.3 += 1; }
        }
        let count = n.children.len();
        for (i, c) in n.children.iter().enumerate() {
            walk(c, env, NodeState {
                sibling_index: Some(i), sibling_count: Some(count),
                ..NodeState::default()
            }, acc);
        }
    }
    let mut acc = (0, 0, 0, 0);
    walk(root, env, NodeState::default(), &mut acc);
    acc
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Kind;

    fn node(json: &str) -> Node { serde_json::from_str(json).unwrap() }

    #[test]
    fn dark_breakpoint_data_state_cascade() {
        let n = node(r#"{"kind":"button","attrs":{"data-state":"open","aria-expanded":"true"},
            "style":{"background":{"r":1,"g":1,"b":1},
              "variants":{
                "dark":{"background":{"r":2,"g":2,"b":2}},
                "md":{"gap":8},
                "lg":{"gap":16},
                "data-[state=open]":{"opacity":0.5},
                "aria-expanded":{"border_width":2},
                "hover":{"background":{"r":3,"g":3,"b":3}},
                "disabled":{"opacity":0.25}}}}"#);
        let env = SurfaceEnv { viewport_width_px: 1024.0, ..Default::default() };
        let r = resolve_style(&n, &env, &NodeState::default());
        // dark applied, hover/disabled inactive (not dropped), lg inactive
        assert_eq!(r.style.background.unwrap().r, 2);
        assert_eq!(r.style.gap, Some(8.0));
        assert_eq!(r.style.opacity, Some(0.5));
        assert_eq!(r.style.border_width, Some(2.0));
        assert!(r.dropped.is_empty(), "{:?}", r.dropped);
        // hover state wins over dark (state class > dark class)
        let r2 = resolve_style(&n, &env, &NodeState { hover: true, ..Default::default() });
        assert_eq!(r2.style.background.unwrap().r, 3);
        // light env: dark inactive
        let r3 = resolve_style(&n, &SurfaceEnv { dark: false, ..env },
            &NodeState::default());
        assert_eq!(r3.style.background.unwrap().r, 1);
    }

    #[test]
    fn container_and_unknown_segments() {
        let n = node(r#"{"kind":"box","style":{"variants":{
            "@md":{"gap":4},"@max-md":{"gap":2},
            "[&_svg]":{"opacity":0.5},"before":{"opacity":0.1},
            "has-data-[icon=inline-end]":{"gap":9}}}}"#);
        let env = SurfaceEnv { container_width_px: Some(500.0), ..Default::default() };
        let r = resolve_style(&n, &env, &NodeState::default());
        assert_eq!(r.style.gap, Some(4.0));
        // [&_svg] + before drop; has-data-[icon=...] is inactive (no such
        // descendant), not dropped.
        assert_eq!(r.dropped.len(), 2, "{:?}", r.dropped);
        // no container width: container layers drop by name too
        let r2 = resolve_style(&n, &SurfaceEnv {
            container_width_px: None, ..SurfaceEnv::default() },
            &NodeState::default());
        assert_eq!(r2.dropped.len(), 4, "{:?}", r2.dropped);
    }

    #[test]
    fn extra_application() {
        let n = node(r#"{"kind":"col","style":{
            "transform":"translateX(var(--translate-x, 0))",
            "extra":{"child-margin-block-start":"12px",
                     "clip":"rect(0 0 0 0)",
                     "transition-duration":"150ms",
                     "--translate-x":"4px",
                     "will-change":"transform",
                     "made-up-prop":"x"}}}"#);
        let r = resolve_style(&n, &SurfaceEnv::default(), &NodeState::default());
        assert_eq!(r.style.gap, Some(12.0));
        assert_eq!(r.style.visibility.as_deref(), Some("hidden"));
        assert_eq!(r.style.transform.as_deref(), Some("translateX(4px)"));
        assert!(r.applied.contains(&"will-change".to_string()));
        let dropped: Vec<_> = r.dropped.iter().map(|d| d.0.as_str()).collect();
        assert!(dropped.contains(&"made-up-prop"), "{dropped:?}");
        // Motion longhands fold into the typed spec (applied, consumed);
        // dropped stay in extra.
        assert_eq!(r.style.transition.as_deref(),
            Some("all 150ms ease 0s"));
        assert!(!r.style.extra.contains_key("transition-duration"));
        assert!(!r.style.extra.contains_key("clip"));
    }

    #[test]
    fn motion_longhands_fold_to_spec() {
        // Button shape: transition-property list + var-resolved duration.
        let n = node(r#"{"kind":"button","style":{"extra":{
            "transition-property":"color,background-color,transform",
            "transition-duration":"120ms"}}}"#);
        let r = resolve_style(&n, &SurfaceEnv::default(), &NodeState::default());
        assert!(r.dropped.is_empty(), "{:?}", r.dropped);
        let (specs, _, _) = crate::motion_specs(&r.style);
        assert_eq!(specs.len(), 3);
        assert_eq!(specs[1].properties, ["background-color"]);
        assert_eq!(specs[1].duration_ms, 120.0);
        // Unresolved var() duration: named drop, stays in extra.
        let n = node(r#"{"kind":"button","style":{"extra":{
            "transition-property":"color",
            "transition-duration":"var(--motion-duration-fast)"}}}"#);
        let r = resolve_style(&n, &SurfaceEnv::default(), &NodeState::default());
        assert!(r.style.transition.is_none());
        assert!(r.dropped.iter().any(|d| d.0 == "transition-duration"),
            "{:?}", r.dropped);
        // Animation longhands (animate-in shape).
        let n = node(r#"{"kind":"box","style":{"extra":{
            "animation-name":"enter","animation-duration":"180ms",
            "animation-timing-function":"ease-out"}}}"#);
        let r = resolve_style(&n, &SurfaceEnv::default(), &NodeState::default());
        assert!(r.dropped.is_empty(), "{:?}", r.dropped);
        let (_, anims, _) = crate::motion_specs(&r.style);
        assert_eq!(anims[0].name, "enter");
        assert_eq!(anims[0].duration_ms, 180.0);
    }

    #[test]
    fn descendant_svg_layer_lands_on_icon() {
        let n = node(r#"{"kind":"button","style":{"variants":{
            "[&_svg]":{"opacity":0.5},
            "has-data-[icon=inline-end]":{"gap":9}}},
            "children":[{"kind":"icon","attrs":{"data-icon":"inline-end"}},
                        {"kind":"text","text":"x"}]}"#);
        let (tree, accounting) = resolved_tree(&n, &SurfaceEnv::default(),
            &|_, _| NodeState::default());
        assert_eq!(tree.style.gap, Some(9.0));
        assert_eq!(tree.children[0].style.opacity, Some(0.5));
        assert_eq!(tree.children[1].style.opacity, None);
        let dropped: Vec<_> = accounting.iter()
            .flat_map(|(_, _, d)| d.iter().map(|x| x.0.clone())).collect();
        assert!(dropped.is_empty(), "{dropped:?}");
    }

    #[test]
    fn structural_and_negation() {
        let n = node(r#"{"kind":"button","style":{"variants":{
            "first":{"gap":1},"active:not-aria-[haspopup]":{"opacity":0.7}}}}"#);
        let st = NodeState { active: true, sibling_index: Some(0),
            sibling_count: Some(3), ..Default::default() };
        let r = resolve_style(&n, &SurfaceEnv::default(), &st);
        assert_eq!(r.style.gap, Some(1.0));
        assert_eq!(r.style.opacity, Some(0.7));
        assert_eq!(n.kind, Kind::Button);
    }
}
