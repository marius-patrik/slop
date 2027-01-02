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

use crate::{Color, Edges, Length, Loss, Node, Style};
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq)]
pub struct SurfaceEnv {
    /// Dark theme active (`dark:` variant). DockFlow default theme is dark.
    pub dark: bool,
    /// Viewport width in CSS px, for breakpoint variants (sm/md/lg/...).
    pub viewport_width_px: f32,
    /// Viewport height in CSS px, for vh/svh units in calc().
    pub viewport_height_px: f32,
    /// Px value of 1rem in the source app (DockFlow: 14, CSS default 16).
    pub rem_px: f32,
    /// Nearest container width in CSS px, for container variants (@md/...).
    /// Default = viewport width (full-window container assumption);
    /// surfaces with a real container ancestor width override it.
    /// None = explicitly unknown; container layers drop by name.
    pub container_width_px: Option<f32>,
    pub reduced_motion: bool,
    pub pointer_coarse: bool,
    pub rtl: bool,
    /// App theme custom properties (:root definitions, names without
    /// the -- prefix as emitted in the runtime CSS var table). They
    /// seed var() resolution for every node; ancestor/own definitions
    /// override. Without this, runtime style objects referencing
    /// theme vars (height: var(--panel-menu-row-height)) dropped.
    pub customs: BTreeMap<String, String>,
}

impl Default for SurfaceEnv {
    fn default() -> Self {
        SurfaceEnv {
            dark: true,
            viewport_width_px: 1280.0,
            viewport_height_px: 800.0,
            rem_px: 16.0,
            container_width_px: Some(1280.0),
            reduced_motion: false,
            pointer_coarse: false,
            rtl: false,
            customs: BTreeMap::new(),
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
    /// Variant keys / variant-prefixed extra declarations whose
    /// condition is false in this env/state: correct CSS behaviour,
    /// not a loss. Named so accounting can report the class.
    pub inactive: Vec<String>,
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

/// One bound of a grid track sizing function.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum TrackBound {
    Auto,
    Px(f32),
    /// Fraction of the container (50% = 0.5).
    Percent(f32),
    Fr(f32),
    MinContent,
    MaxContent,
    FitContentPx(f32),
    FitContentPercent(f32),
}

/// A parsed grid track: minmax(min, max) kept whole. The minimum is
/// load-bearing — minmax(0, 1fr) may shrink below content, plain 1fr
/// (min auto) may not; dropping it made profile-grid columns
/// content-sized instead of equal.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct GridTrackSpec {
    pub min: TrackBound,
    pub max: TrackBound,
}

fn track_bound(s: &str) -> TrackBound {
    let s = s.trim();
    match s {
        "auto" => return TrackBound::Auto,
        "min-content" => return TrackBound::MinContent,
        "max-content" => return TrackBound::MaxContent,
        _ => {}
    }
    if let Some(inner) = s.strip_prefix("fit-content(")
        .and_then(|r| r.strip_suffix(')')) {
        return match track_bound(inner) {
            TrackBound::Px(px) => TrackBound::FitContentPx(px),
            TrackBound::Percent(p) => TrackBound::FitContentPercent(p),
            _ => TrackBound::Auto,
        };
    }
    if let Some(fr) = s.strip_suffix("fr") {
        if let Ok(n) = fr.trim().parse() { return TrackBound::Fr(n); }
    }
    if let Some(px) = s.strip_suffix("px") {
        if let Ok(n) = px.trim().parse() { return TrackBound::Px(n); }
    }
    if let Some(p) = s.strip_suffix('%') {
        if let Ok(n) = p.trim().parse::<f32>() {
            return TrackBound::Percent(n / 100.0);
        }
    }
    // Bare 0 is a valid length in minmax(0, 1fr).
    if let Ok(n) = s.parse::<f32>() { return TrackBound::Px(n); }
    TrackBound::Auto
}

/// Grid template -> track specs. repeat(n, ...) expands (n may be
/// auto-fill/auto-fit: one track, caller named-drops the repetition);
/// named lines [name] are skipped.
pub fn grid_track_specs(template: &str) -> Vec<GridTrackSpec> {
    let mut out = Vec::new();
    let mut rest = template.trim();
    while !rest.is_empty() {
        if rest.starts_with('[') {
            // Named line(s): [full-start] — no track.
            match rest.find(']') {
                Some(end) => { rest = rest[end + 1..].trim_start(); continue; }
                None => break,
            }
        }
        // one track: up to top-level whitespace
        let mut depth = 0i32; let mut end = rest.len();
        for (i, ch) in rest.char_indices() {
            match ch { '(' => depth += 1, ')' => depth -= 1,
                c if c.is_whitespace() && depth == 0 => { end = i; break; }
                _ => {} }
        }
        let track = &rest[..end];
        rest = rest[end..].trim_start();
        if let Some(inner) = track.strip_prefix("repeat(")
            .and_then(|r| r.strip_suffix(')')) {
            if let Some((n, tracks)) = split_top(inner, ',')
                .split_first().map(|(n, t)| (n.clone(), t.join(","))) {
                let count: usize = n.trim().parse().unwrap_or(1);
                let t = grid_track_specs(&tracks);
                for _ in 0..count { out.extend(t.iter().copied()); }
            }
        } else if let Some(inner) = track.strip_prefix("minmax(")
            .and_then(|r| r.strip_suffix(')')) {
            let parts = split_top(inner, ',');
            let min = parts.first().map(|s| track_bound(s))
                .unwrap_or(TrackBound::Auto);
            let max = parts.get(1).map(|s| track_bound(s))
                .unwrap_or(TrackBound::Auto);
            out.push(GridTrackSpec { min, max });
        } else if !track.is_empty() {
            let b = track_bound(track);
            // A bare fr is minmax(auto, fr); other bare bounds are
            // fixed at themselves (auto/min/max-content/px/%).
            let min = if matches!(b, TrackBound::Fr(_)) {
                TrackBound::Auto
            } else { b };
            out.push(GridTrackSpec { min, max: b });
        }
    }
    if out.is_empty() {
        out.push(GridTrackSpec {
            min: TrackBound::Auto, max: TrackBound::Fr(1.0) });
    }
    out
}

/// Grid track list -> column weights (fr) / fixed px, for surfaces
/// that approximate grid as flex splits (TUI). Derived from the one
/// canonical parser above.
pub fn grid_tracks(template: &str) -> Vec<(f32, Option<f32>)> {
    grid_track_specs(template).iter().map(|t| match t.max {
        TrackBound::Fr(fr) => (fr, None),
        TrackBound::Px(px) => (0.0, Some(px)),
        _ => (1.0, None),
    }).collect()
}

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

/// One media feature `name: value` against the env. None = feature
/// this resolver cannot evaluate (layer drops by name); Some(false)
/// is a known feature that does not hold here (layer inactive —
/// forced-colors, multi-segment viewports, contrast preferences are
/// off in the default surface env, not losses).
fn media_feature(part: &str, env: &SurfaceEnv) -> Option<bool> {
    let (name, v) = part.split_once(':')?;
    let v = v.trim();
    Some(match name.trim() {
        "min-width" => env.viewport_width_px >= parse_len_px(v)?,
        "max-width" => env.viewport_width_px <= parse_len_px(v)?,
        "min-height" => env.viewport_height_px >= parse_len_px(v)?,
        "max-height" => env.viewport_height_px <= parse_len_px(v)?,
        "prefers-color-scheme" => (v == "dark") == env.dark,
        "prefers-reduced-motion" => (v == "reduce") == env.reduced_motion,
        "prefers-contrast" => v == "no-preference",
        "pointer" => (v == "coarse") == env.pointer_coarse,
        "hover" => (v == "none") == env.pointer_coarse,
        "forced-colors" => v == "none",
        "horizontal-viewport-segments"
        | "vertical-viewport-segments" => v == "1",
        "orientation" => (v == "landscape")
            == (env.viewport_width_px >= env.viewport_height_px),
        _ => return None,
    })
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
    // App-defined breakpoints (Tailwind v4 @theme --breakpoint-<name>):
    // the definitions travel in env.customs, so max-status-shed-lg: /
    // min-shell: / max-standard: evaluate like the built-ins instead
    // of dropping as unknown segments (statusbar shedding at 800px
    // silently never applied).
    {
        let (name, is_max) = if let Some(n) = seg.strip_prefix("max-") {
            (n, true)
        } else if let Some(n) = seg.strip_prefix("min-") {
            (n, false)
        } else {
            (seg, false)
        };
        if !name.is_empty()
            && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            let px = env.customs.get(&format!("breakpoint-{name}"))
                .or_else(|| env.customs.get(&format!("--breakpoint-{name}")))
                .and_then(|v| parse_len_px(v));
            if let Some(px) = px {
                let m = if is_max { env.viewport_width_px < px }
                    else { env.viewport_width_px >= px };
                return if m { Seg::Match(10) } else { Seg::NoMatch };
            }
        }
    }
    // At-rule variants from app CSS (@layer base, @media (...),
    // @supports (...)): cascade layers always apply (lowest class,
    // unlayered wins); media conditions evaluate against the env;
    // supports/container conditions we cannot evaluate drop by name.
    if seg.starts_with("@layer") {
        return Seg::Match(5);
    }
    if let Some(cond) = seg.strip_prefix("@media") {
        let cond = cond.trim();
        let mut verdict = Seg::Match(15);
        for part in cond.split(" and ") {
            let part = part.trim().trim_matches(|c| c == '(' || c == ')');
            match media_feature(part, env) {
                Some(true) => {}
                Some(false) => { verdict = Seg::NoMatch; break; }
                None => {
                    verdict = Seg::Unknown(format!(
                        "media condition '{part}' not evaluated"));
                    break;
                }
            }
        }
        return verdict;
    }
    if seg.starts_with("@supports") || seg.starts_with("@container")
        || seg.starts_with("@scope") {
        return Seg::Unknown(format!(
            "at-rule variant '{seg}' not evaluated by surfaces"));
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
    // group-data-[collapsible=icon] / group-not-data-[mounted] /
    // in-data-[slot=tooltip-content]: ancestor data attributes
    // (filled by resolved_tree; in-* is Tailwind's ancestor variant,
    // same matching as group-* against the nearest ancestor carrying
    // the attribute).
    for (prefix, neg) in [("group-data-[", false),
                          ("group-not-data-[", true),
                          ("in-data-[", false),
                          ("in-not-data-[", true)] {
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
            match media_feature(cond, env) {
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

// ---- CSS value resolution: the one parser for var()/calc()/color-mix()/
// light-dark()/oklch()/hsl() values. Emission carries values it cannot
// resolve statically (custom properties defined by ancestors or runtime
// style objects) verbatim in Style.extra; apply_extra below and the
// runtime inline-style applier (value.rs __rt_apply_inline) both resolve
// through here, so a value means the same thing on every surface.

/// Split on a separator at paren depth 0.
pub fn split_top(s: &str, sep: char) -> Vec<String> {
    let mut parts = Vec::new();
    let mut depth = 0i32;
    let mut cur = String::new();
    for ch in s.chars() {
        match ch {
            '(' | '[' => { depth += 1; cur.push(ch); }
            ')' | ']' => { depth -= 1; cur.push(ch); }
            c if c == sep && depth == 0 => {
                parts.push(cur.trim().to_string()); cur = String::new();
            }
            _ => cur.push(ch),
        }
    }
    parts.push(cur.trim().to_string());
    parts
}

/// Split on whitespace at paren depth 0 (calc(1px + 2px) stays one part).
pub fn split_ws_top(s: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut depth = 0i32;
    let mut cur = String::new();
    for ch in s.chars() {
        match ch {
            '(' | '[' => { depth += 1; cur.push(ch); }
            ')' | ']' => { depth -= 1; cur.push(ch); }
            c if c.is_whitespace() && depth == 0 => {
                if !cur.is_empty() { parts.push(std::mem::take(&mut cur)); }
            }
            _ => cur.push(ch),
        }
    }
    if !cur.is_empty() { parts.push(cur); }
    parts
}

/// Substitute var(--name[, fallback]) using `lookup` (name includes --).
/// An unknown variable with no fallback stays as var(--name) text:
/// min()/max()/clamp() evaluation then uses its resolvable arguments
/// (runtime-only properties like --min-target-size must not zero a
/// whole height chain), and plain-value parsers name-drop the rest.
pub fn resolve_css_vars(v: &str,
                        lookup: &dyn Fn(&str) -> Option<String>)
    -> Option<String> {
    let mut out = v.to_string();
    let mut scan = 0usize;
    for _ in 0..32 {
        let Some(rel) = out[scan..].find("var(--") else {
            return Some(out);
        };
        let i = scan + rel;
        let mut depth = 0i32;
        let mut j = None;
        for (k, ch) in out[i..].char_indices() {
            match ch {
                '(' => depth += 1,
                ')' => { depth -= 1; if depth == 0 { j = Some(i + k); break; } }
                _ => {}
            }
        }
        let j = j?;
        let inner = out[i + 4..j].to_string();
        let parts = split_top(&inner, ',');
        let name = parts[0].trim();
        let replacement = lookup(name).or_else(|| {
            if parts.len() > 1 {
                Some(parts[1..].join(",").trim().to_string())
            } else { None }
        });
        match replacement {
            Some(r) => {
                out = format!("{}{}{}", &out[..i], r, &out[j + 1..]);
                scan = i;
            }
            None => { scan = j + 1; }
        }
    }
    Some(out)
}

/// light-dark(light, dark) picks by theme; generic over value kind.
pub fn resolve_light_dark(v: &str, dark: bool) -> String {
    let mut out = v.to_string();
    for _ in 0..8 {
        let Some(i) = out.find("light-dark(") else { break };
        let mut depth = 0i32;
        let mut j = None;
        for (k, ch) in out[i..].char_indices() {
            match ch {
                '(' => depth += 1,
                ')' => { depth -= 1; if depth == 0 { j = Some(i + k); break; } }
                _ => {}
            }
        }
        let Some(j) = j else { break };
        let parts = split_top(&out[i + 11..j], ',');
        if parts.len() != 2 { break; }
        let pick = if dark { &parts[1] } else { &parts[0] };
        out = format!("{}{}{}", &out[..i], pick, &out[j + 1..]);
    }
    out
}

/// A calc() value: px plus percent-of-containing-block points.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CssVal { pub px: f32, pub pct: f32 }

fn unit_val(n: f32, unit: &str, env: &SurfaceEnv, font_px: f32)
    -> Option<CssVal> {
    let container = env.container_width_px.unwrap_or(env.viewport_width_px);
    let px = match unit {
        "" | "px" => n,
        "rem" => n * env.rem_px,
        "em" => n * font_px,
        "%" => return Some(CssVal { px: 0.0, pct: n }),
        "vw" | "svw" | "dvw" | "lvw" => n * env.viewport_width_px / 100.0,
        "vh" | "svh" | "dvh" | "lvh" => n * env.viewport_height_px / 100.0,
        "cqw" | "cqi" => n * container / 100.0,
        "cqh" | "cqb" => n * env.viewport_height_px / 100.0,
        "cqmin" => n * container.min(env.viewport_height_px) / 100.0,
        "cqmax" => n * container.max(env.viewport_height_px) / 100.0,
        "vmin" => n * env.viewport_width_px.min(env.viewport_height_px) / 100.0,
        "vmax" => n * env.viewport_width_px.max(env.viewport_height_px) / 100.0,
        "ch" => n * font_px * 0.5,
        "ex" => n * font_px * 0.5,
        "pt" => n * 96.0 / 72.0,
        "pc" => n * 16.0,
        "in" => n * 96.0,
        "cm" => n * 96.0 / 2.54,
        "mm" => n * 96.0 / 25.4,
        "q" => n * 96.0 / 101.6,
        _ => return None,
    };
    Some(CssVal { px, pct: 0.0 })
}

/// Evaluate a CSS length expression: plain term, calc(), min(), max(),
/// clamp(), round(), with + - * / and parentheses. Percent terms stay
/// symbolic (pct) so width: calc(100% - 2px) keeps its meaning.
pub fn eval_css_length(v: &str, env: &SurfaceEnv, font_px: f32)
    -> Option<CssVal> {
    thread_local! { static D: std::cell::Cell<usize> =
        std::cell::Cell::new(0); }
    let d = D.with(|d| { d.set(d.get() + 1); d.get() });
    if d > 32 { D.with(|d| d.set(d.get() - 1)); return None; }
    let r = eval_css_length_inner(v, env, font_px);
    D.with(|d| d.set(d.get() - 1));
    r
}
fn eval_css_length_inner(v: &str, env: &SurfaceEnv, font_px: f32)
    -> Option<CssVal> {
    let v = v.trim().trim_end_matches("!important").trim();
    for fname in ["calc", "min", "max", "clamp", "round"] {
        // Only when the call spans the whole string: "max(a) + max(b)"
        // is arithmetic over two calls, not one max() (titlebar
        // height chain lost its second term to this).
        let whole_call = v.strip_prefix(fname)
            .and_then(|r| r.strip_prefix('('))
            .filter(|r| {
                let mut depth = 1i32;
                for (i, c) in r.char_indices() {
                    match c {
                        '(' => depth += 1,
                        ')' => {
                            depth -= 1;
                            if depth == 0 {
                                return i == r.len() - 1;
                            }
                        }
                        _ => {}
                    }
                }
                false
            });
        if let Some(rest) = whole_call
            .and_then(|r| r.strip_suffix(')')) {
            if fname == "calc" {
                return eval_css_length(rest, env, font_px);
            }
            // min/max/clamp with an unresolvable argument (a custom
            // property only the runtime sets, e.g. --min-target-size)
            // use the resolvable arguments instead of dropping the
            // whole length to zero height.
            let args: Vec<CssVal> = split_top(rest, ',').iter()
                .filter(|a| !matches!(a.trim(),
                    "nearest" | "up" | "down" | "to-zero"))
                .filter_map(|a| eval_css_length(a, env, font_px))
                .collect();
            if args.is_empty() { return None; }
            // Compare with percent evaluated against the container (the
            // containing block approximation this resolver documents).
            let containing = env.container_width_px
                .unwrap_or(env.viewport_width_px);
            let eff = |a: &CssVal| a.px + a.pct * containing / 100.0;
            return Some(match fname {
                "min" => *args.iter().min_by(|a, b|
                    eff(a).partial_cmp(&eff(b)).unwrap())?,
                "max" => *args.iter().max_by(|a, b|
                    eff(a).partial_cmp(&eff(b)).unwrap())?,
                "clamp" if args.len() == 3 => {
                    if eff(&args[1]) < eff(&args[0]) { args[0] }
                    else if eff(&args[1]) > eff(&args[2]) { args[2] }
                    else { args[1] }
                }
                "round" => {
                    let step = args.get(1).map(|a| eff(a)).unwrap_or(1.0);
                    if step == 0.0 { return None; }
                    CssVal { px: (eff(&args[0]) / step).round() * step,
                             pct: 0.0 }
                }
                _ => return None,
            });
        }
    }
    // Arithmetic expression over terms.
    #[derive(Debug, Clone, PartialEq)]
    enum Tok { Val(CssVal), Op(char) }
    let mut toks: Vec<Tok> = Vec::new();
    let chars: Vec<char> = v.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() { i += 1; continue; }
        if "+-*/()".contains(c) {
            // A sign directly before a number after an operator/open is
            // part of the term; handled by the parser's unary rule, so
            // always tokenise operators separately.
            toks.push(Tok::Op(c)); i += 1; continue;
        }
        if c.is_ascii_digit() || c == '.' {
            let start = i;
            while i < chars.len()
                && (chars[i].is_ascii_digit() || chars[i] == '.') { i += 1; }
            // exponent
            if i < chars.len() && (chars[i] == 'e' || chars[i] == 'E')
                && i + 1 < chars.len()
                && (chars[i + 1].is_ascii_digit()
                    || chars[i + 1] == '-' || chars[i + 1] == '+') {
                i += 1;
                if chars[i] == '-' || chars[i] == '+' { i += 1; }
                while i < chars.len() && chars[i].is_ascii_digit() { i += 1; }
            }
            let num: String = chars[start..i].iter().collect();
            let ustart = i;
            while i < chars.len()
                && (chars[i].is_ascii_alphabetic() || chars[i] == '%') {
                i += 1;
            }
            let unit: String = chars[ustart..i].iter().collect();
            toks.push(Tok::Val(unit_val(num.parse().ok()?, &unit,
                                        env, font_px)?));
            continue;
        }
        // Nested calc()/min()/... inside arithmetic: consume the call.
        if c.is_ascii_alphabetic() {
            let start = i;
            while i < chars.len()
                && (chars[i].is_ascii_alphabetic() || chars[i] == '-') {
                i += 1;
            }
            if i < chars.len() && chars[i] == '(' {
                let mut depth = 0i32;
                while i < chars.len() {
                    match chars[i] {
                        '(' => depth += 1,
                        ')' => { depth -= 1; if depth == 0 { i += 1; break; } }
                        _ => {}
                    }
                    i += 1;
                }
                let call: String = chars[start..i].iter().collect();
                // Only length functions recurse; color-mix() etc.
                // reaching a length slot is a named drop, and
                // recursing on the same string never terminates.
                let fname: String = chars[start..]
                    .iter().take_while(|c| **c != '(').collect();
                if !matches!(fname.as_str(),
                    "calc" | "min" | "max" | "clamp" | "round") {
                    return None;
                }
                toks.push(Tok::Val(eval_css_length(&call, env, font_px)?));
                continue;
            }
            return None;
        }
        return None;
    }
    struct P<'a> { toks: &'a [Tok], pos: usize }
    impl P<'_> {
        fn term(&mut self) -> Option<CssVal> {
            match self.toks.get(self.pos) {
                Some(Tok::Op('(')) => {
                    self.pos += 1;
                    let v = self.expr()?;
                    if self.toks.get(self.pos) != Some(&Tok::Op(')')) {
                        return None;
                    }
                    self.pos += 1;
                    Some(v)
                }
                Some(Tok::Op('-')) => {
                    self.pos += 1;
                    let v = self.term()?;
                    Some(CssVal { px: -v.px, pct: -v.pct })
                }
                Some(Tok::Op('+')) => { self.pos += 1; self.term() }
                Some(Tok::Val(v)) => { self.pos += 1; Some(*v) }
                _ => None,
            }
        }
        fn factor(&mut self) -> Option<CssVal> {
            let mut a = self.term()?;
            while matches!(self.toks.get(self.pos),
                           Some(Tok::Op('*')) | Some(Tok::Op('/'))) {
                let op = match self.toks[self.pos] { Tok::Op(c) => c, _ => unreachable!() };
                self.pos += 1;
                let b = self.term()?;
                a = if op == '*' {
                    if a.pct == 0.0 {
                        CssVal { px: a.px * b.px, pct: a.px * b.pct }
                    } else if b.pct == 0.0 {
                        CssVal { px: b.px * a.px, pct: b.px * a.pct }
                    } else { return None; }
                } else {
                    if b.pct != 0.0 || b.px == 0.0 { return None; }
                    CssVal { px: a.px / b.px, pct: a.pct / b.px }
                };
            }
            Some(a)
        }
        fn expr(&mut self) -> Option<CssVal> {
            let mut a = self.factor()?;
            while matches!(self.toks.get(self.pos),
                           Some(Tok::Op('+')) | Some(Tok::Op('-'))) {
                let op = match self.toks[self.pos] { Tok::Op(c) => c, _ => unreachable!() };
                self.pos += 1;
                let b = self.factor()?;
                let s = if op == '+' { 1.0 } else { -1.0 };
                a = CssVal { px: a.px + s * b.px, pct: a.pct + s * b.pct };
            }
            Some(a)
        }
    }
    let mut p = P { toks: &toks, pos: 0 };
    let r = p.expr()?;
    if p.pos == toks.len() { Some(r) } else { None }
}

/// Length keyword / term / calc() -> typed Length (percent preserved).
pub fn css_length(v: &str, env: &SurfaceEnv, font_px: f32)
    -> Option<Length> {
    let v = v.trim().trim_end_matches("!important").trim();
    match v {
        "auto" => return Some(Length::Auto),
        "max-content" => return Some(Length::MaxContent),
        "min-content" => return Some(Length::MinContent),
        "fit-content" => return Some(Length::FitContent),
        _ => {}
    }
    if v.starts_with("fit-content(") { return Some(Length::FitContent); }
    if let Some(n) = v.strip_suffix("vw")
        .and_then(|x| x.trim().parse::<f32>().ok()) {
        return Some(Length::ViewportWidth(n));
    }
    if let Some(n) = v.strip_suffix("vh")
        .and_then(|x| x.trim().parse::<f32>().ok()) {
        return Some(Length::ViewportHeight(n));
    }
    if let Some(n) = v.strip_suffix("ch")
        .and_then(|x| x.trim().parse::<f32>().ok()) {
        return Some(Length::Ch(n));
    }
    let val = eval_css_length(v, env, font_px)?;
    Some(if val.pct != 0.0 && val.px != 0.0 {
        Length::PercentPx(val.pct, val.px)
    } else if val.pct != 0.0 {
        Length::Percent(val.pct)
    } else {
        Length::Px(val.px)
    })
}

/// Px value of a length expression; percent needs a containing width.
pub fn css_px(v: &str, env: &SurfaceEnv, font_px: f32,
              containing_px: Option<f32>) -> Option<f32> {
    let val = eval_css_length(v, env, font_px)?;
    if val.pct == 0.0 { Some(val.px) }
    else { containing_px.map(|c| val.px + val.pct * c / 100.0) }
}

fn alpha_of(s: Option<&str>) -> u8 {
    match s {
        None => 255,
        Some(a) => {
            let a = a.trim();
            let f = if let Some(p) = a.strip_suffix('%') {
                p.parse::<f32>().unwrap_or(100.0) / 100.0
            } else { a.parse::<f32>().unwrap_or(1.0) };
            (f.clamp(0.0, 1.0) * 255.0).round() as u8
        }
    }
}

/// CSS color: hex, rgb()/rgba(), hsl()/hsla(), oklch(), color-mix()
/// (percentages optional, per spec), light-dark(), named, transparent,
/// currentColor. Vars must already be resolved by the caller.
pub fn css_color(v: &str, dark: bool) -> Option<Color> {
    let v = resolve_light_dark(v.trim(), dark);
    let v = v.trim().trim_end_matches("!important").trim();
    let named = |r: u8, g: u8, b: u8| Color { r, g, b, a: 255, current: false };
    match v {
        "currentColor" | "currentcolor" => return Some(Color::current()),
        "transparent" => return Some(Color { r: 0, g: 0, b: 0, a: 0, current: false }),
        "white" => return Some(named(255, 255, 255)),
        "black" => return Some(named(0, 0, 0)),
        "red" => return Some(named(255, 0, 0)),
        "green" => return Some(named(0, 128, 0)),
        "blue" => return Some(named(0, 0, 255)),
        "yellow" => return Some(named(255, 255, 0)),
        "orange" => return Some(named(255, 165, 0)),
        "purple" => return Some(named(128, 0, 128)),
        "pink" => return Some(named(255, 192, 203)),
        "gray" | "grey" => return Some(named(128, 128, 128)),
        "silver" => return Some(named(192, 192, 192)),
        "maroon" => return Some(named(128, 0, 0)),
        "olive" => return Some(named(128, 128, 0)),
        "lime" => return Some(named(0, 255, 0)),
        "aqua" | "cyan" => return Some(named(0, 255, 255)),
        "teal" => return Some(named(0, 128, 128)),
        "navy" => return Some(named(0, 0, 128)),
        "fuchsia" | "magenta" => return Some(named(255, 0, 255)),
        "brown" => return Some(named(165, 42, 42)),
        "gold" => return Some(named(255, 215, 0)),
        "coral" => return Some(named(255, 127, 80)),
        "salmon" => return Some(named(250, 128, 114)),
        "khaki" => return Some(named(240, 230, 140)),
        "beige" => return Some(named(245, 245, 220)),
        "ivory" => return Some(named(255, 255, 240)),
        "indigo" => return Some(named(75, 0, 130)),
        "violet" => return Some(named(238, 130, 238)),
        "turquoise" => return Some(named(64, 224, 208)),
        "crimson" => return Some(named(220, 20, 60)),
        "skyblue" => return Some(named(135, 206, 235)),
        "rebeccapurple" => return Some(named(102, 51, 153)),
        _ => {}
    }
    if let Some(hex) = v.strip_prefix('#') {
        let h: String = if hex.len() == 3 || hex.len() == 4 {
            hex.chars().flat_map(|c| [c, c]).collect()
        } else { hex.to_string() };
        if h.len() == 6 || h.len() == 8 {
            let n = u32::from_str_radix(&h, 16).ok()?;
            return Some(if h.len() == 6 {
                named((n >> 16) as u8, (n >> 8) as u8, n as u8)
            } else {
                Color { r: (n >> 24) as u8, g: (n >> 16) as u8,
                        b: (n >> 8) as u8, a: n as u8, current: false }
            });
        }
        return None;
    }
    let inner = |name: &str| v.strip_prefix(name)
        .and_then(|r| r.strip_prefix('('))
        .and_then(|r| r.strip_suffix(')'));
    if let Some(rest) = inner("color-mix") {
        let parts = split_top(rest, ',');
        if parts.len() != 3 { return None; }
        // parts[0] = "in <space>"; mixing is done in sRGB (the same
        // approximation emission uses for static color-mix).
        let parse_part = |p: &str| -> Option<(Color, Option<f32>)> {
            let p = p.trim();
            if let Some(idx) = p.rfind(char::is_whitespace) {
                let (head, tail) = (&p[..idx], p[idx..].trim());
                if let Some(pct) = tail.strip_suffix('%')
                    .and_then(|x| x.parse::<f32>().ok()) {
                    if let Some(c) = css_color(head, dark) {
                        return Some((c, Some(pct)));
                    }
                }
            }
            css_color(p, dark).map(|c| (c, None))
        };
        let (a, pa) = parse_part(&parts[1])?;
        let (b, pb) = parse_part(&parts[2])?;
        let (pa, pb) = match (pa, pb) {
            (Some(x), Some(y)) => (x, y),
            (Some(x), None) => (x, 100.0 - x),
            (None, Some(y)) => (100.0 - y, y),
            (None, None) => (50.0, 50.0),
        };
        let total = pa + pb;
        if total <= 0.0 { return None; }
        if a.current && b.a == 0 {
            return Some(Color { r: 0, g: 0, b: 0,
                a: (255.0 * pa / 100.0).round() as u8, current: true });
        }
        if b.current && a.a == 0 {
            return Some(Color { r: 0, g: 0, b: 0,
                a: (255.0 * pb / 100.0).round() as u8, current: true });
        }
        if a.current || b.current { return None; }
        let mix = |x: u8, y: u8| ((x as f32 * pa + y as f32 * pb) / total)
            .round().clamp(0.0, 255.0) as u8;
        // Sum below 100% scales alpha down (CSS Color 5).
        let alpha = ((a.a as f32 * pa + b.a as f32 * pb) / 100.0)
            .round().clamp(0.0, 255.0) as u8;
        return Some(Color { r: mix(a.r, b.r), g: mix(a.g, b.g),
                            b: mix(a.b, b.b), a: alpha, current: false });
    }
    if let Some(rest) = inner("rgb").or_else(|| inner("rgba")) {
        let (main, alpha) = match rest.split_once('/') {
            Some((m, a)) => (m, Some(a)),
            None => (rest, None),
        };
        let toks: Vec<String> = if main.contains(',') {
            split_top(main, ',')
        } else { split_ws_top(main) };
        if toks.len() < 3 { return None; }
        let chan = |t: &str| -> Option<u8> {
            let t = t.trim();
            if let Some(p) = t.strip_suffix('%') {
                Some((p.parse::<f32>().ok()? * 255.0 / 100.0)
                    .round().clamp(0.0, 255.0) as u8)
            } else {
                Some(t.parse::<f32>().ok()?.round().clamp(0.0, 255.0) as u8)
            }
        };
        let a = if toks.len() > 3 { alpha_of(Some(&toks[3])) }
            else { alpha_of(alpha) };
        return Some(Color { r: chan(&toks[0])?, g: chan(&toks[1])?,
                            b: chan(&toks[2])?, a, current: false });
    }
    if let Some(rest) = inner("hsl").or_else(|| inner("hsla")) {
        let (main, alpha) = match rest.split_once('/') {
            Some((m, a)) => (m, Some(a)),
            None => (rest, None),
        };
        let toks: Vec<String> = if main.contains(',') {
            split_top(main, ',')
        } else { split_ws_top(main) };
        if toks.len() < 3 { return None; }
        let h_raw = toks[0].trim();
        let h = if let Some(t) = h_raw.strip_suffix("turn") {
            t.parse::<f32>().ok()? * 360.0
        } else if let Some(t) = h_raw.strip_suffix("rad") {
            t.parse::<f32>().ok()? * 180.0 / std::f32::consts::PI
        } else {
            h_raw.trim_end_matches("deg").parse::<f32>().ok()?
        }.rem_euclid(360.0);
        let pct = |t: &str| t.trim().strip_suffix('%')
            .and_then(|x| x.parse::<f32>().ok()).map(|x| x / 100.0);
        let (s, l) = (pct(&toks[1])?, pct(&toks[2])?);
        let c = (1.0 - (2.0 * l - 1.0).abs()) * s;
        let x = c * (1.0 - ((h / 60.0) % 2.0 - 1.0).abs());
        let m = l - c / 2.0;
        let (r, g, b) = match h {
            h if h < 60.0 => (c, x, 0.0),
            h if h < 120.0 => (x, c, 0.0),
            h if h < 180.0 => (0.0, c, x),
            h if h < 240.0 => (0.0, x, c),
            h if h < 300.0 => (x, 0.0, c),
            _ => (c, 0.0, x),
        };
        let a = if toks.len() > 3 { alpha_of(Some(&toks[3])) }
            else { alpha_of(alpha) };
        let u = |f: f32| ((f + m) * 255.0).round().clamp(0.0, 255.0) as u8;
        return Some(Color { r: u(r), g: u(g), b: u(b), a, current: false });
    }
    if let Some(rest) = inner("oklch") {
        let (main, alpha) = match rest.split_once('/') {
            Some((m, a)) => (m, Some(a)),
            None => (rest, None),
        };
        let toks = split_ws_top(&main.replace(',', " "));
        if toks.len() < 3 { return None; }
        let mut l: f32 = toks[0].trim().strip_suffix('%')
            .map(|x| x.parse::<f32>().map(|n| n / 100.0))
            .unwrap_or_else(|| toks[0].parse()).ok()?;
        if l > 1.0 { l /= 100.0; }
        let c: f32 = toks[1].trim().strip_suffix('%')
            .map(|x| x.parse::<f32>().map(|n| n / 100.0 * 0.4))
            .unwrap_or_else(|| toks[1].parse()).ok()?;
        let h: f32 = toks[2].trim().trim_end_matches("deg").parse().ok()?;
        let hr = h * std::f32::consts::PI / 180.0;
        let (aa, bb) = (c * hr.cos(), c * hr.sin());
        let l_ = l + 0.3963377774 * aa + 0.2158037573 * bb;
        let m_ = l - 0.1055613458 * aa - 0.0638541728 * bb;
        let s_ = l - 0.0894841775 * aa - 1.2914855480 * bb;
        let (l3, m3, s3) = (l_.powi(3), m_.powi(3), s_.powi(3));
        let lin = [
            4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3,
            -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3,
            -0.0041960863 * l3 - 0.7034186147 * m3 + 1.7076147010 * s3,
        ];
        let u = |x: f32| {
            let g = if x <= 0.0031308 { 12.92 * x }
                else { 1.055 * x.max(0.0).powf(1.0 / 2.4) - 0.055 };
            (g.clamp(0.0, 1.0) * 255.0).round() as u8
        };
        return Some(Color { r: u(lin[0]), g: u(lin[1]), b: u(lin[2]),
                            a: alpha_of(alpha), current: false });
    }
    None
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
        vertical_align, container_type, line_clamp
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

/// Is this variant segment a descendant selector ([&_svg], [&>*], *)?
/// Such declarations style descendants, not the carrying node;
/// resolved_tree carries them down and they land where they match.
fn is_descendant_seg(seg: &str) -> bool {
    matches!(seg, "[&>*]" | "*" | "[&_*]" | "**" | "[&_svg]" | "[&>svg]"
        | "[&_svg:not([class*='size-'])]")
}

/// Fold applicable `Style.extra` declarations into typed fields.
/// Values are first resolved through custom properties (own + inherited
/// from ancestors: CSS custom properties inherit, and DockFlow defines
/// them in runtime style objects on ancestors) and light-dark(); then
/// var()/calc()/clamp()/color-mix() values map to the same typed fields
/// static emission produces. Returns (applied, dropped-with-reason,
/// inactive); dropped stay in `style.extra`, never silent.
///
/// Emission also encodes variant declarations as `variant:property`
/// extra keys (aria-invalid:border-color, disabled:cursor,
/// data-horizontal:width, dark:aria-invalid:--tw-ring-color) when the
/// declaration came through the dynamic class table instead of a
/// variant layer. Those keys are variant layers in all but encoding:
/// they are evaluated against env/state here exactly like
/// `Style.variants` — matching ones apply under the plain property
/// (winning over the base declaration, cascade order among
/// themselves), non-matching ones are inactive (not losses), and
/// unevaluable ones drop by name. Counting every inactive
/// hover/focus/aria declaration as a dropped loss was the bulk of the
/// shell's variant-extra count.
fn apply_extra(style: &mut Style, env: &SurfaceEnv,
               inherited: &BTreeMap<String, String>,
               node: &Node, st: &NodeState)
    -> (Vec<String>, Vec<(String, String)>, Vec<String>) {
    let mut applied = Vec::new();
    let mut dropped = Vec::new();
    let mut inactive = Vec::new();
    let mut extra: BTreeMap<String, String> = std::mem::take(&mut style.extra);
    // Variant-prefixed extra keys, evaluated before custom-property
    // collection so a matching `focus-visible:--ring-width` defines
    // the custom property for this state.
    let mut variant_labels: BTreeMap<String, String> = BTreeMap::new();
    let mut variant_unknown: BTreeMap<String, String> = BTreeMap::new();
    {
        let keys: Vec<String> = extra.keys().cloned().collect();
        let mut renames: Vec<(u8, String, String)> = Vec::new();
        for key in keys {
            if key.starts_with("class:") || !key.contains(':') { continue; }
            let segs = segments(&key);
            if segs.len() < 2 { continue; }
            let prop = segs.last().unwrap().clone();
            if prop.is_empty() { continue; }
            let vsegs = &segs[..segs.len() - 1];
            if vsegs.iter().any(|s| is_descendant_seg(s)) {
                variant_unknown.insert(key,
                    "descendant selector variant targets descendants, \
                     not this node (resolved_tree applies it where it \
                     lands)".into());
                continue;
            }
            let mut class = 0u8;
            let mut verdict = Ok(());
            for seg in vsegs {
                match segment(seg, node, env, st) {
                    Seg::Match(c) => class = class.max(c),
                    Seg::NoMatch => { verdict = Err(None); break; }
                    Seg::Unknown(r) => { verdict = Err(Some(r)); break; }
                }
            }
            match verdict {
                Ok(()) => renames.push((class, key, prop)),
                Err(None) => { extra.remove(&key); inactive.push(key); }
                Err(Some(reason)) => {
                    variant_unknown.insert(key, reason);
                }
            }
        }
        // Cascade order: higher class applied later, wins the property.
        renames.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
        for (_, key, prop) in renames {
            if let Some(v) = extra.remove(&key) {
                extra.insert(prop.clone(), v);
                variant_labels.insert(prop, key);
            }
        }
    }
    // No-effect declarations: scrollbar styling only renders on a
    // scroll container, border-color only where a border renders.
    // The app CSS sets both on every node (`*` / @layer base rules);
    // on nodes where they cannot render, applying them is correctly
    // a no-op in this state (resolution re-runs per state, so a
    // hover/scroll state re-evaluates). Where they would render and
    // cannot be mapped, they drop by name below.
    let scroll_container =
        matches!(style.overflow.as_deref(), Some("auto" | "scroll"))
        || ["overflow", "overflow-x", "overflow-y"].iter().any(|k|
            matches!(extra.get(*k).map(|s| s.trim()),
                     Some("auto" | "scroll")));
    let has_border = style.border_width.map(|w| w > 0.0).unwrap_or(false)
        || matches!(style.border_style.as_deref(),
                    Some(s) if s != "none" && s != "hidden")
        || extra.keys().any(|k| matches!(k.as_str(),
            "border" | "border-top" | "border-bottom" | "border-left"
            | "border-right" | "border-inline" | "border-block"
            | "border-width" | "border-top-width" | "border-bottom-width"
            | "border-left-width" | "border-right-width"
            | "border-inline-width" | "border-block-width"
            | "border-inline-start-width" | "border-inline-end-width"))
        || matches!(extra.get("border-style").map(|s| s.trim()),
                    Some(s) if s != "none" && s != "hidden");
    // Custom properties: inherited, overridden by this node's own.
    // Normalise keys to --name (theme tables emit bare names).
    let mut customs: BTreeMap<String, String> = inherited.iter()
        .map(|(k, v)| (if k.starts_with("--") { k.clone() }
            else { format!("--{k}") }, v.clone())).collect();
    for (k, v) in &extra {
        if k.starts_with("--") { customs.insert(k.clone(), v.clone()); }
    }
    // Resolve var()/light-dark() in every non-custom value up front, so
    // motion folding and typed mapping see concrete values. Unresolvable
    // values keep their original text and drop by name below.
    let mut unresolved: std::collections::BTreeSet<String> = Default::default();
    for (k, v) in extra.iter_mut() {
        if k.starts_with("--") { continue; }
        match resolve_css_vars(v, &|name| customs.get(name).cloned()) {
            Some(r) => *v = resolve_light_dark(&r, env.dark),
            None => { unresolved.insert(k.clone()); }
        }
    }
    // Typed string fields that may also arrive via extra (dynamic class
    // table / inline style objects / carried declarations).
    if let Some(t) = style.transform.clone() {
        if let Some(r) = resolve_css_vars(&t, &|n| customs.get(n).cloned()) {
            style.transform = Some(resolve_light_dark(&r, env.dark));
        }
    }
    // Motion longhands/shorthand fold into the typed transition/animation
    // spec strings (canonical motion data, motion.rs); surfaces animate
    // from those. Unparseable motion stays dropped by name below.
    fold_motion(&mut extra, style, &mut applied, &mut dropped);
    let font_px = style.font_size.unwrap_or(env.rem_px);
    let containing = env.container_width_px;
    // Helper closures cannot borrow style mutably across arms; the match
    // below uses these pure parsers and assigns inline.
    let px = |v: &str| css_px(v, env, font_px, containing);
    let px_strict = |v: &str| css_px(v, env, font_px, None);
    for (prop, val) in &extra {
        let v = val.trim();
        if let Some(reason) = variant_unknown.get(prop) {
            dropped.push((prop.clone(), format!(
                "variant declaration '{prop}: {v}' not applied: {reason}")));
            continue;
        }
        if unresolved.contains(prop) {
            dropped.push((prop.clone(), format!(
                "unresolved var() in '{prop}: {v}' (custom property not \
                 defined on this node or an ancestor)")));
            continue;
        }
        macro_rules! set_px {
            ($field:ident, $parse:expr) => {
                match $parse {
                    Some(x) => { style.$field = Some(x);
                                 applied.push(prop.clone()); }
                    None => dropped.push((prop.clone(), format!(
                        "unparseable {prop} '{v}'"))),
                }
            };
        }
        macro_rules! set_color {
            ($field:ident) => {
                match css_color(v, env.dark) {
                    Some(c) => { style.$field = Some(c);
                                 applied.push(prop.clone()); }
                    None => dropped.push((prop.clone(), format!(
                        "unparseable {prop} color '{v}'"))),
                }
            };
        }
        macro_rules! set_len {
            ($field:ident) => {
                match css_length(v, env, font_px) {
                    Some(l) => { style.$field = Some(l);
                                 applied.push(prop.clone()); }
                    None => dropped.push((prop.clone(), format!(
                        "unparseable {prop} length '{v}'"))),
                }
            };
        }
        macro_rules! set_str {
            ($field:ident) => {{
                style.$field = Some(v.to_string());
                applied.push(prop.clone());
            }};
        }
        match prop.as_str() {
            // space-x/space-y: margin on every child but the first is
            // layout-equivalent to gap between children.
            "child-margin-inline-start" | "child-margin-block-start" => {
                match px(v) {
                    Some(x) => {
                        if style.gap.is_none() { style.gap = Some(x); }
                        applied.push(prop.clone());
                    }
                    None => dropped.push((prop.clone(),
                        format!("unparseable child margin '{v}'"))),
                }
            }
            "child-border-inline-start-width"
            | "child-border-block-start-width" => {
                // divide-x/y border on children: no per-child border
                // field; the node's border_width is the closest typed
                // carrier surfaces already use for divide.
                set_px!(border_width, px(v));
            }
            // sr-only clip: visually hidden, keep for a11y tree.
            // clip:auto (not-sr-only) restores visibility.
            "clip" | "clip-path" => {
                if v.contains("rect(0") || v.contains("inset(50%") {
                    style.visibility = Some("hidden".into());
                    applied.push(prop.clone());
                } else if v == "auto" || v == "none" {
                    style.visibility = Some("visible".into());
                    applied.push(prop.clone());
                } else {
                    dropped.push((prop.clone(),
                        format!("clip '{v}' not mapped to a surface clip")));
                }
            }
            "color" => set_color!(color),
            "background-color" => {
                if v.contains("gradient(") {
                    style.background_image = Some(v.to_string());
                    applied.push(prop.clone());
                } else { set_color!(background); }
            }
            "background" => {
                match css_color(v, env.dark) {
                    Some(c) => { style.background = Some(c);
                                 applied.push(prop.clone()); }
                    None => { style.background_image = Some(v.to_string());
                              applied.push(prop.clone()); }
                }
            }
            "background-image" => set_str!(background_image),
            "border-color" => {
                match css_color(v, env.dark) {
                    Some(c) => { style.border_color = Some(c);
                                 applied.push(prop.clone()); }
                    // No border renders on this node in this state:
                    // the @layer base universal border-color has no
                    // visual effect here, applied as a no-op. With a
                    // border present an unparseable colour is a
                    // genuine named drop.
                    None if !has_border => applied.push(prop.clone()),
                    None => dropped.push((prop.clone(), format!(
                        "unparseable {prop} color '{v}'"))),
                }
            }
            "scrollbar-width" | "scrollbar-color" | "scrollbar-gutter" => {
                if scroll_container {
                    dropped.push((prop.clone(), format!(
                        "scrollbar declaration '{prop}: {v}' on a scroll \
                         container has no surface scrollbar styling yet")));
                } else {
                    // Not a scroll container: no scrollbar renders,
                    // the universal scrollbar rule is a no-op here.
                    applied.push(prop.clone());
                }
            }
            "border" | "border-top" | "border-bottom" | "border-left"
            | "border-right" | "border-inline" | "border-block" => {
                // Shorthand: <width> <style> <color> in any order.
                let mut rest: Vec<String> = Vec::new();
                for part in split_ws_top(v) {
                    if matches!(part.as_str(), "solid" | "dashed" | "dotted"
                        | "double" | "none" | "hidden" | "groove" | "ridge"
                        | "inset" | "outset") {
                        style.border_style = Some(part);
                    } else if let Some(w) = px(&part) {
                        style.border_width = Some(w);
                    } else if matches!(part.as_str(),
                        "thin" | "medium" | "thick") {
                        style.border_width = Some(match part.as_str() {
                            "thin" => 1.0, "thick" => 5.0, _ => 3.0 });
                    } else {
                        rest.push(part);
                    }
                }
                if rest.is_empty() {
                    applied.push(prop.clone());
                } else {
                    match css_color(&rest.join(" "), env.dark) {
                        Some(c) => { style.border_color = Some(c);
                                     applied.push(prop.clone()); }
                        None => dropped.push((prop.clone(), format!(
                            "unparseable {prop} color '{}'",
                            rest.join(" ")))),
                    }
                }
            }
            "fill" => {
                if v == "none" {
                    style.fill = Some(Color { r: 0, g: 0, b: 0, a: 0,
                                              current: false });
                    applied.push(prop.clone());
                } else { set_color!(fill); }
            }
            "stroke" => {
                if v == "none" {
                    style.stroke = Some(Color { r: 0, g: 0, b: 0, a: 0,
                                                current: false });
                    applied.push(prop.clone());
                } else { set_color!(stroke); }
            }
            "stroke-width" => set_px!(stroke_width, px(v)),
            "width" => set_len!(width),
            "height" => set_len!(height),
            "min-width" => set_len!(min_width),
            "min-height" => set_len!(min_height),
            "max-width" => {
                if v == "none" { style.max_width = None;
                                 applied.push(prop.clone()); }
                else { set_len!(max_width); }
            }
            "max-height" => {
                if v == "none" { style.max_height = None;
                                 applied.push(prop.clone()); }
                else { set_len!(max_height); }
            }
            "flex-basis" => set_len!(flex_basis),
            "font-size" => set_px!(font_size, px_strict(v)),
            "letter-spacing" => {
                if v == "normal" { applied.push(prop.clone()); }
                else { set_px!(letter_spacing, px_strict(v)); }
            }
            "line-height" => {
                if v == "normal" { applied.push(prop.clone()); }
                else if let Ok(n) = v.parse::<f32>() {
                    // Unitless line-height is a factor, never px.
                    style.line_height_ratio = Some(n);
                    style.line_height = None;
                    applied.push(prop.clone());
                } else if let Some(n) = v.strip_suffix('%')
                    .and_then(|x| x.trim().parse::<f32>().ok()) {
                    style.line_height_ratio = Some(n / 100.0);
                    style.line_height = None;
                    applied.push(prop.clone());
                } else { set_px!(line_height, px_strict(v)); }
            }
            "gap" | "row-gap" | "column-gap" => {
                let parts = split_ws_top(v);
                if parts.len() == 2 && parts[0] != parts[1] {
                    // Style.gap is one value; unequal row/column gaps
                    // have no typed carrier yet.
                    dropped.push((prop.clone(), format!(
                        "unequal row/column gap '{v}' has no typed carrier")));
                } else {
                    set_px!(gap, px(parts.last().map(|s| s.as_str())
                                      .unwrap_or(v)));
                }
            }
            "padding" | "margin" => {
                let parts = split_ws_top(v);
                let vals: Option<Vec<f32>> =
                    parts.iter().map(|p| px(p)).collect();
                match vals {
                    Some(vals) if !vals.is_empty() && vals.len() <= 4 => {
                        let t = vals[0];
                        let r = *vals.get(1).unwrap_or(&t);
                        let b = *vals.get(2).unwrap_or(&t);
                        let l = *vals.get(3).unwrap_or(&r);
                        let edges = Edges { top: t, right: r,
                                            bottom: b, left: l };
                        if prop == "padding" { style.padding = Some(edges); }
                        else { style.margin = Some(edges); }
                        applied.push(prop.clone());
                    }
                    _ => dropped.push((prop.clone(),
                        format!("unparseable {prop} '{v}'"))),
                }
            }
            // Logical shorthands: padding-inline/-block,
            // margin-inline/-block, inset-inline/-block (1-2 values).
            "padding-inline" | "padding-block" | "margin-inline"
            | "margin-block" | "inset-inline" | "inset-block" => {
                let parts = split_ws_top(v);
                let first = parts.first().map(|s| s.as_str()).unwrap_or(v);
                let second = parts.get(1).map(|s| s.as_str())
                    .unwrap_or(first);
                let ok = match prop.as_str() {
                    "inset-inline" | "inset-block" => {
                        let sides = if prop == "inset-inline" {
                            ["left", "right"] } else { ["top", "bottom"] };
                        let mut ok = true;
                        for (side, part) in sides.iter()
                            .zip([first, second].iter()) {
                            if *part == "auto" { continue; }
                            match css_length(part, env, font_px) {
                                Some(l) => {
                                    let inset = style.inset
                                        .get_or_insert_with(Default::default);
                                    match *side {
                                        "top" => inset.top = Some(l),
                                        "right" => inset.right = Some(l),
                                        "bottom" => inset.bottom = Some(l),
                                        _ => inset.left = Some(l),
                                    }
                                }
                                None => { ok = false; break; }
                            }
                        }
                        ok
                    }
                    _ if prop.starts_with("margin")
                        && (first == "auto" || second == "auto") => {
                        // margin-inline/block: auto centres the box
                        // on that axis; px side still applies.
                        if prop.ends_with("inline") {
                            style.margin_inline_auto = true;
                        } else { style.margin_block_auto = true; }
                        true
                    }
                    _ => {
                        match (px(first), px(second)) {
                            (Some(a), Some(b)) => {
                                let edges = if prop.starts_with("padding") {
                                    style.padding
                                        .get_or_insert_with(Default::default)
                                } else {
                                    style.margin
                                        .get_or_insert_with(Default::default)
                                };
                                if prop.ends_with("inline") {
                                    edges.left = a; edges.right = b;
                                } else {
                                    edges.top = a; edges.bottom = b;
                                }
                                true
                            }
                            _ => false,
                        }
                    }
                };
                if ok { applied.push(prop.clone()); }
                else { dropped.push((prop.clone(),
                    format!("unparseable {prop} '{v}'"))); }
            }
            "margin-inline-start" | "margin-left" | "margin-inline-end"
            | "margin-right" | "margin-top" | "margin-bottom"
            | "margin-block-start" | "margin-block-end" => {
                if v == "auto" {
                    // Single-side auto: pair auto (mx-auto emits
                    // left+right) centres; lone side pushes, which
                    // surfaces approximate as centring on the axis.
                    if prop.contains("top") || prop.contains("bottom")
                        || prop.contains("block") {
                        style.margin_block_auto = true;
                    } else { style.margin_inline_auto = true; }
                    applied.push(prop.clone());
                } else { match px(v) {
                    Some(x) => {
                        let m = style.margin.get_or_insert_with(Default::default);
                        match prop.as_str() {
                            "margin-top" | "margin-block-start" => m.top = x,
                            "margin-bottom" | "margin-block-end" => m.bottom = x,
                            "margin-inline-end" | "margin-right" => m.right = x,
                            _ => m.left = x,
                        }
                        applied.push(prop.clone());
                    }
                    None => dropped.push((prop.clone(),
                        format!("unparseable margin '{v}'"))),
                } } }
            "padding-left" | "padding-right" | "padding-top"
            | "padding-bottom" | "padding-inline-start"
            | "padding-inline-end" | "padding-block-start"
            | "padding-block-end" => {
                match px(v) {
                    Some(x) => {
                        let pad = style.padding.get_or_insert_with(Default::default);
                        match prop.as_str() {
                            "padding-top" | "padding-block-start" => pad.top = x,
                            "padding-bottom" | "padding-block-end" => pad.bottom = x,
                            "padding-right" | "padding-inline-end" => pad.right = x,
                            _ => pad.left = x,
                        }
                        applied.push(prop.clone());
                    }
                    None => dropped.push((prop.clone(),
                        format!("unparseable padding '{v}'"))),
                }
            }
            "top" | "right" | "bottom" | "left"
            | "inset-inline-start" | "inset-inline-end"
            | "inset-block-start" | "inset-block-end" => {
                let side = match prop.as_str() {
                    "inset-inline-start" => "left",
                    "inset-inline-end" => "right",
                    "inset-block-start" => "top",
                    "inset-block-end" => "bottom",
                    other => other,
                };
                if v == "auto" { applied.push(prop.clone()); }
                else {
                    match css_length(v, env, font_px) {
                        Some(l) => {
                            let inset = style.inset
                                .get_or_insert_with(Default::default);
                            match side {
                                "top" => inset.top = Some(l),
                                "right" => inset.right = Some(l),
                                "bottom" => inset.bottom = Some(l),
                                _ => inset.left = Some(l),
                            }
                            applied.push(prop.clone());
                        }
                        None => dropped.push((prop.clone(),
                            format!("unparseable {prop} length '{v}'"))),
                    }
                }
            }
            "inset" => {
                let parts = split_ws_top(v);
                let sides = ["top", "right", "bottom", "left"];
                let vals = [parts.first(), parts.get(1).or(parts.first()),
                            parts.get(2).or(parts.first()),
                            parts.get(3).or(parts.get(1)).or(parts.first())];
                let mut ok = !parts.is_empty();
                for (side, part) in sides.iter().zip(vals.iter()) {
                    let Some(part) = part else { ok = false; break };
                    if *part == "auto" { continue; }
                    match css_length(part, env, font_px) {
                        Some(l) => {
                            let inset = style.inset
                                .get_or_insert_with(Default::default);
                            match *side {
                                "top" => inset.top = Some(l),
                                "right" => inset.right = Some(l),
                                "bottom" => inset.bottom = Some(l),
                                _ => inset.left = Some(l),
                            }
                        }
                        None => { ok = false; break; }
                    }
                }
                if ok { applied.push(prop.clone()); }
                else { dropped.push((prop.clone(),
                    format!("unparseable inset '{v}'"))); }
            }
            "border-width" | "border-top-width" | "border-bottom-width"
            | "border-left-width" | "border-right-width"
            | "border-inline-width" | "border-block-width"
            | "border-inline-start-width" | "border-inline-end-width" => {
                let first = split_ws_top(v).into_iter().next()
                    .unwrap_or_default();
                set_px!(border_width, px(&first));
            }
            "border-radius" | "border-top-left-radius"
            | "border-top-right-radius" | "border-bottom-left-radius"
            | "border-bottom-right-radius" => {
                if v == "inherit" { applied.push(prop.clone()); }
                else {
                    let first = split_ws_top(v).into_iter().next()
                        .unwrap_or_default();
                    // Percent radius resolves against containing width.
                    set_px!(border_radius, px(&first));
                }
            }
            "opacity" => {
                let n = v.strip_suffix('%')
                    .and_then(|x| x.parse::<f32>().ok()).map(|x| x / 100.0)
                    .or_else(|| v.parse::<f32>().ok());
                set_px!(opacity, n);
            }
            "flex-grow" => set_px!(flex_grow, v.parse::<f32>().ok()),
            "flex-shrink" => set_px!(flex_shrink, v.parse::<f32>().ok()),
            "flex" => {
                let parts = split_ws_top(v);
                match v {
                    "none" => { style.flex_grow = Some(0.0);
                                style.flex_shrink = Some(0.0);
                                applied.push(prop.clone()); }
                    "auto" => { style.flex_grow = Some(1.0);
                                style.flex_shrink = Some(1.0);
                                style.flex_basis = Some(Length::Auto);
                                applied.push(prop.clone()); }
                    "initial" => { style.flex_grow = Some(0.0);
                                   style.flex_shrink = Some(1.0);
                                   applied.push(prop.clone()); }
                    _ if !parts.is_empty()
                        && parts[0].parse::<f32>().is_ok() => {
                        style.flex_grow = parts[0].parse().ok();
                        if let Some(s) = parts.get(1) {
                            if let Ok(n) = s.parse::<f32>() {
                                style.flex_shrink = Some(n);
                            } else {
                                style.flex_basis =
                                    css_length(s, env, font_px);
                            }
                        }
                        if let Some(b) = parts.get(2) {
                            style.flex_basis = css_length(b, env, font_px);
                        }
                        applied.push(prop.clone());
                    }
                    _ => dropped.push((prop.clone(),
                        format!("unparseable flex '{v}'"))),
                }
            }
            "order" => {
                match v.parse::<i32>() {
                    Ok(n) => { style.order = Some(n);
                               applied.push(prop.clone()); }
                    Err(_) => dropped.push((prop.clone(),
                        format!("unparseable order '{v}'"))),
                }
            }
            "z-index" => {
                if v == "auto" { applied.push(prop.clone()); }
                else {
                    match v.parse::<i32>() {
                        Ok(n) => { style.z_index = Some(n);
                                   applied.push(prop.clone()); }
                        Err(_) => dropped.push((prop.clone(),
                            format!("unparseable z-index '{v}'"))),
                    }
                }
            }
            "font-weight" => {
                let w = match v {
                    "normal" => Some(400), "bold" => Some(700),
                    "lighter" => Some(300), "bolder" => Some(700),
                    _ => v.parse::<f32>().ok().map(|n| n as u16),
                };
                match w {
                    Some(n) => { style.font_weight = Some(n);
                                 applied.push(prop.clone()); }
                    None => dropped.push((prop.clone(),
                        format!("unparseable font-weight '{v}'"))),
                }
            }
            "aspect-ratio" => {
                let n = if let Some((a, b)) = v.split_once('/') {
                    match (a.trim().parse::<f32>(), b.trim().parse::<f32>()) {
                        (Ok(a), Ok(b)) if b != 0.0 => Some(a / b),
                        _ => None,
                    }
                } else { v.parse::<f32>().ok() };
                set_px!(aspect_ratio, n);
            }
            "display" => set_str!(display),
            "flex-direction" => set_str!(flex_direction),
            "flex-wrap" => set_str!(flex_wrap),
            "align-items" => set_str!(align_items),
            "align-self" => set_str!(align_self),
            "align-content" => set_str!(align_content),
            "justify-content" => set_str!(justify_content),
            "justify-items" => set_str!(justify_items),
            "overflow" | "overflow-x" | "overflow-y" => set_str!(overflow),
            "position" => set_str!(position),
            "visibility" => set_str!(visibility),
            "cursor" => set_str!(cursor),
            "transform" => set_str!(transform),
            "font-family" => set_str!(font_family),
            "font-style" => set_str!(font_style),
            "font-variant-numeric" => set_str!(font_variant_numeric),
            "white-space" => set_str!(white_space),
            "text-overflow" => set_str!(text_overflow),
            "text-align" => set_str!(text_align),
            "text-transform" => set_str!(text_transform),
            "text-decoration" | "text-decoration-line" =>
                set_str!(text_decoration),
            "word-break" => set_str!(word_break),
            "overflow-wrap" | "word-wrap" => set_str!(overflow_wrap),
            "list-style-type" | "list-style" => set_str!(list_style),
            "vertical-align" => set_str!(vertical_align),
            "object-fit" => set_str!(object_fit),
            "pointer-events" => set_str!(pointer_events),
            "user-select" => set_str!(user_select),
            "container-type" => set_str!(container_type),
            "line-clamp" | "-webkit-line-clamp" => {
                if v == "none" {
                    style.line_clamp = None;
                    applied.push(prop.clone());
                } else {
                    match v.parse::<u32>() {
                        Ok(n) if n > 0 => {
                            style.line_clamp = Some(n);
                            applied.push(prop.clone());
                        }
                        _ => dropped.push((prop.clone(),
                            format!("unparseable line-clamp '{v}'"))),
                    }
                }
            }
            "border-style" => set_str!(border_style),
            "box-shadow" => set_str!(shadow),
            "grid-template-columns" => set_str!(grid_template_columns),
            "grid-template-rows" => set_str!(grid_template_rows),
            "grid-column" | "grid-column-start" | "grid-column-end" =>
                set_str!(grid_column),
            "grid-row" | "grid-row-start" | "grid-row-end" =>
                set_str!(grid_row),
            "isolation" | "backface-visibility" => {
                applied.push(prop.clone());
            }
            "outline" => set_str!(outline),
            "outline-offset" => set_px!(outline_offset, px(v)),
            "outline-color" | "outline-width" | "outline-style" => {
                // Compose into the typed outline string surfaces carry.
                let cur = style.outline.take().unwrap_or_default();
                style.outline = Some(format!("{cur} {v}").trim().to_string());
                applied.push(prop.clone());
            }
            "scale" | "rotate" | "translate" => {
                let args = v.replace(' ', ", ");
                let cur = style.transform.take().unwrap_or_default();
                style.transform = Some(
                    format!("{cur} {prop}({args})").trim().to_string());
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
            | "overscroll-behavior" | "overscroll-behavior-x"
            | "overscroll-behavior-y" | "scroll-behavior"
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
            p if p.starts_with("class:") => {
                dropped.push((prop.clone(), format!(
                    "dynamic class '{}' not in the runtime class table \
                     (constructed at runtime or outside the resolved \
                     Tailwind subset)", &p[6..])));
            }
            p if p.starts_with("--") => {
                // Defining a custom property is the semantics: it feeds
                // var() on this node (resolved above) and inherits to
                // descendants (resolved_tree passes it down).
                applied.push(prop.clone());
            }
            _ => dropped.push((prop.clone(),
                format!("declaration {prop}: {v} has no typed Style field or surface mapping yet"))),
        }
    }
    // Dropped declarations stay visible in extra (never silent), with
    // their original (pre-var-resolution) text where resolution failed.
    // A dropped matching-variant declaration keeps its variant key.
    for (prop, _) in &dropped {
        if let Some(v) = extra.get(prop) {
            let key = variant_labels.get(prop).unwrap_or(prop);
            style.extra.insert(key.clone(), v.clone());
        }
    }
    // Report matching variant declarations under their variant key,
    // so accounting shows which layer applied/dropped.
    for name in applied.iter_mut() {
        if let Some(label) = variant_labels.get(name) {
            *name = label.clone();
        }
    }
    for (name, _) in dropped.iter_mut() {
        if let Some(label) = variant_labels.get(name) {
            *name = label.clone();
        }
    }
    (applied, dropped, inactive)
}

/// Resolve one node's effective style for a surface environment + state.
pub fn resolve_style(node: &Node, env: &SurfaceEnv, st: &NodeState) -> ResolvedStyle {
    resolve_style_inherited(node, node.style.clone(), env, st, &env.customs)
}

/// `style` is the node's effective base style: resolved_tree merges
/// landed descendant-selector layers into it before resolution, so
/// their declarations apply typed like the node's own.
fn resolve_style_inherited(node: &Node, mut style: Style,
                           env: &SurfaceEnv, st: &NodeState,
                           inherited: &BTreeMap<String, String>)
    -> ResolvedStyle {
    let variants = std::mem::take(&mut style.variants);
    let mut layers: Vec<(u8, String, Style)> = Vec::new();
    let mut dropped: Vec<(String, String)> = Vec::new();
    let mut inactive: Vec<String> = Vec::new();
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
            Err(None) => inactive.push(key.clone()),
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
    let (extra_applied, extra_dropped, extra_inactive) =
        apply_extra(&mut style, env, inherited, node, st);
    applied.extend(extra_applied);
    dropped.extend(extra_dropped);
    inactive.extend(extra_inactive);
    // Tailwind preflight: border-color defaults to the theme
    // --border custom property, not currentColor (white bars).
    if style.border_width.is_some() && style.border_color.is_none() {
        if let Some(v) = inherited.get("border")
            .or_else(|| inherited.get("--border"))
        {
            let resolved = resolve_css_vars(v, &|name| {
                inherited.get(name.trim_start_matches("--")).cloned()
                    .or_else(|| inherited.get(name).cloned())
            }).unwrap_or_else(|| v.clone());
            style.border_color = css_color(&resolved, env.dark);
        }
    }
    ResolvedStyle { style, applied, inactive, dropped }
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
    // Descendant declarations also arrive encoded as extra keys
    // (`[&_svg]:height`, `[&_svg:not([class*='size-'])]:width`).
    // Group them into the same DescLayer shape so they land on
    // matching descendants and apply typed there, instead of
    // dropping on the carrying node.
    fn desc_extra_layers(n: &Node) -> Vec<DescLayer> {
        let mut layers: Vec<DescLayer> = Vec::new();
        for (key, val) in &n.style.extra {
            let segs = segments(key);
            if segs.len() != 2 || !is_descendant_seg(&segs[0]) { continue; }
            let prop = segs[1].clone();
            if prop.is_empty() { continue; }
            match layers.iter_mut().find(|l| l.key == segs[0]) {
                Some(layer) => {
                    layer.style.extra.insert(prop, val.clone());
                }
                None => {
                    let mut style = Style::default();
                    style.extra.insert(prop, val.clone());
                    if let Some(mut layer) = desc_layer(&segs[0], &style) {
                        layer.style = style;
                        layers.push(layer);
                    }
                }
            }
        }
        layers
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
        inherited_customs: &BTreeMap<String, String>,
    ) -> Node {
        let mut st = state_for(path, n);
        if st.sibling_index.is_none() { st.sibling_index = sibling.0; }
        if st.sibling_count.is_none() { st.sibling_count = sibling.1; }
        if st.ancestor_data.is_empty() {
            st.ancestor_data = ancestor_data.clone();
        }
        // Descendant layers carried by this node (variant layers and
        // descendant-encoded extra keys): not dropped here, they apply
        // (or not) on descendants below.
        let mut own_desc: Vec<DescLayer> = n.style.variants.iter()
            .filter_map(|(k, v)| desc_layer(k, v)).collect();
        own_desc.extend(desc_extra_layers(n));
        // Effective base style: own style minus the descendant extra
        // keys it carries, plus inherited descendant layers landing
        // on this node merged in BEFORE resolution — their extra
        // declarations then apply typed through apply_extra like the
        // node's own, and the node's own variant layers still win
        // over them (higher specificity), matching CSS.
        let mut eff_style = n.style.clone();
        eff_style.extra.retain(|k, _| {
            let segs = segments(k);
            !(segs.len() == 2 && is_descendant_seg(&segs[0]))
        });
        let mut landed: Vec<String> = Vec::new();
        for layer in inherited_desc {
            let icon_ok = !layer.icon_only || n.kind == crate::Kind::Icon;
            let size_ok = !layer.not_size_class || !n
                .attr_str("class_name").map(|c| c.contains("size-"))
                .unwrap_or(false);
            if icon_ok && size_ok {
                let mut flat = layer.style.clone();
                flat.variants.clear();
                overlay(&mut eff_style, &flat);
                landed.push(format!("descendant:{}", layer.key));
            }
        }
        let mut r = resolve_style_inherited(n, eff_style, env, &st,
            inherited_customs);
        if !own_desc.is_empty() {
            r.dropped.retain(|(k, _)| !own_desc.iter().any(|d| &d.key == k));
        }
        r.applied.extend(landed);
        if !r.applied.is_empty() || !r.dropped.is_empty() {
            accounting.push((path.clone(), r.applied, r.dropped));
        }
        // Shallow copy only: n.clone() deep-clones the subtree at
        // every level (exponential, stack overflow on the shell).
        let mut out = Node {
            kind: n.kind, key: n.key.clone(), style: r.style,
            attrs: n.attrs.clone(), handlers: n.handlers.clone(),
            text: n.text.clone(), children: Vec::new(),
        };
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
            // Custom properties inherit: this node's own definitions
            // (base extra; variant-layer definitions are consumed on
            // this node only) override ancestors' for descendants.
            let mut child_customs = inherited_customs.clone();
            for (k, v) in &n.style.extra {
                if k.starts_with("--") {
                    child_customs.insert(k.clone(), v.clone());
                }
            }
            let child = walk(c, env, path, (Some(i), Some(count)),
                state_for, accounting, &child_desc, &child_data,
                &child_customs);
            path.pop();
            child
        }).collect();
        out
    }
    let mut accounting = Vec::new();
    let mut tree = walk(root, env, &mut Vec::new(), (None, None),
        state_for, &mut accounting, &[],
        &std::collections::BTreeMap::new(), &env.customs);
    compound_tree(&mut tree);
    (tree, accounting)
}

/// Report variant-extra losses by class: the same declaration
/// dropped on many nodes (a universal `*` rule, a component class
/// repeated across the tree) is one named loss with its node count,
/// not one loss per node inflating the total. First occurrence keeps
/// its node attribution; other loss classes pass through untouched.
pub fn dedupe_variant_extra_losses(losses: Vec<Loss>) -> Vec<Loss> {
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for l in &losses {
        if l.construct == "style/variant-extra" {
            *counts.entry(l.message.clone()).or_default() += 1;
        }
    }
    let mut seen: std::collections::BTreeSet<String> = Default::default();
    let mut out = Vec::new();
    for mut l in losses {
        if l.construct == "style/variant-extra" {
            if !seen.insert(l.message.clone()) { continue; }
            let n = counts[&l.message];
            if n > 1 {
                l.message = format!(
                    "{} (same declaration dropped on {n} nodes)",
                    l.message);
            }
        }
        out.push(l);
    }
    out
}

/// Whole-tree accounting: (applied variant layers, dropped variant layers,
/// applied extra, dropped extra) under one env, default node state with
/// sibling positions filled. This is the variant/extra applied count.
pub fn resolve_tree_counts(root: &Node, env: &SurfaceEnv)
    -> (usize, usize, usize, usize) {
    fn walk(n: &Node, env: &SurfaceEnv, st: NodeState,
            acc: &mut (usize, usize, usize, usize),
            inherited: &BTreeMap<String, String>) {
        let r = resolve_style_inherited(n, n.style.clone(), env, &st,
            inherited);
        for a in &r.applied {
            if n.style.variants.contains_key(a) { acc.0 += 1; } else { acc.2 += 1; }
        }
        for (d, _) in &r.dropped {
            if n.style.variants.contains_key(d) { acc.1 += 1; } else { acc.3 += 1; }
        }
        let count = n.children.len();
        let mut child_customs = inherited.clone();
        for (k, v) in &n.style.extra {
            if k.starts_with("--") {
                child_customs.insert(k.clone(), v.clone());
            }
        }
        for (i, c) in n.children.iter().enumerate() {
            walk(c, env, NodeState {
                sibling_index: Some(i), sibling_count: Some(count),
                ..NodeState::default()
            }, acc, &child_customs);
        }
    }
    let mut acc = (0, 0, 0, 0);
    walk(root, env, NodeState::default(), &mut acc, &env.customs);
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
    fn app_defined_breakpoints_from_customs() {
        // @theme --breakpoint-status-shed-lg: 980px etc. travel in
        // env.customs; at an 800px viewport max-* sheds, min-* does not.
        let n = node(r#"{"kind":"box","style":{"display":"flex","variants":{
            "max-status-shed-lg":{"display":"none"},
            "min-shell":{"gap":4},
            "max-standard":{"opacity":0.5}}}}"#);
        let mut env = SurfaceEnv { viewport_width_px: 800.0,
            ..Default::default() };
        env.customs.insert("breakpoint-status-shed-lg".into(), "980px".into());
        env.customs.insert("breakpoint-shell".into(), "720px".into());
        env.customs.insert("breakpoint-standard".into(), "960px".into());
        let r = resolve_style(&n, &env, &NodeState::default());
        assert_eq!(r.style.display.as_deref(), Some("none"));
        assert_eq!(r.style.gap, Some(4.0));
        assert_eq!(r.style.opacity, Some(0.5));
        assert!(r.dropped.is_empty(), "{:?}", r.dropped);
        // Wide viewport: max-* layers inactive, not dropped.
        let r2 = resolve_style(&n, &SurfaceEnv {
            viewport_width_px: 1280.0, ..env }, &NodeState::default());
        assert_eq!(r2.style.display.as_deref(), Some("flex"));
        assert!(r2.dropped.is_empty(), "{:?}", r2.dropped);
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

    #[test]
    fn inherited_custom_props_and_css_values() {
        // Ancestor defines --ink/--gap in extra (runtime style object);
        // descendant consumes var()/calc()/color-mix()/clamp()/light-dark.
        let n = node(r##"{"kind":"box","style":{"extra":{
                "--ink":"#112233","--gap":"6px","--tint":"#ff0000"}},
            "children":[{"kind":"text","style":{"extra":{
                "color":"var(--ink)",
                "background-color":"color-mix(in srgb, var(--tint), #0000ff 25%)",
                "width":"calc(100% - 2px)",
                "font-size":"clamp(12px, 9cqw, 36px)",
                "gap":"calc(var(--gap) * 2)",
                "border-color":"light-dark(#ffffff, #131315)",
                "height":"calc(100svh - 40px)",
                "class:mystery-xyz":"mystery-xyz",
                "opacity":"var(--missing)"}}}]}"##);
        let env = SurfaceEnv { container_width_px: Some(200.0),
            viewport_height_px: 800.0, ..SurfaceEnv::default() };
        let (tree, accounting) = resolved_tree(&n, &env,
            &|_, _| NodeState::default());
        let child = &tree.children[0].style;
        assert_eq!(child.color.map(|c| (c.r, c.g, c.b)), Some((0x11, 0x22, 0x33)));
        // 75% red + 25% blue
        assert_eq!(child.background.map(|c| (c.r, c.g, c.b)), Some((191, 0, 64)));
        assert_eq!(child.width, Some(crate::Length::PercentPx(100.0, -2.0)));
        assert_eq!(child.font_size, Some(18.0)); // 9cqw of 200, clamped
        assert_eq!(child.gap, Some(12.0));
        assert_eq!(child.border_color.map(|c| (c.r, c.g, c.b)),
            Some((0x13, 0x13, 0x15))); // dark pick
        assert_eq!(child.height, Some(crate::Length::Px(760.0)));
        let dropped: Vec<_> = accounting.iter()
            .flat_map(|(_, _, d)| d.iter().map(|x| x.0.clone())).collect();
        assert!(dropped.contains(&"class:mystery-xyz".to_string()),
            "{dropped:?}");
        assert!(dropped.contains(&"opacity".to_string()), "{dropped:?}");
        // Dropped stay visible in extra; applied are consumed.
        assert!(child.extra.contains_key("class:mystery-xyz"));
        assert!(!child.extra.contains_key("color"));
    }

    #[test]
    fn css_value_parsers() {
        let env = SurfaceEnv::default();
        // calc without spaces around the operator (DockFlow arbitrary
        // values strip them): 100% - 2px, not 100% + (-2px) term soup.
        // A colour function in a length slot (theme var resolving
        // to color-mix) must drop, not recurse forever.
        assert_eq!(eval_css_length(
            "color-mix(in oklch, oklch(0.985 0 0) 12%, transparent)",
            &env, 16.0), None);
        assert_eq!(eval_css_length("calc(100%-2px)", &env, 16.0),
            Some(CssVal { px: -2.0, pct: 100.0 }));
        assert_eq!(eval_css_length("calc(14px-2*8px)", &env, 16.0),
            Some(CssVal { px: -2.0, pct: 0.0 }));
        assert_eq!(css_px("0.75rem", &SurfaceEnv { rem_px: 14.0, ..env },
            14.0, None), Some(10.5));
        let c = css_color("hsl(120 100% 50% / 0.5)", true).unwrap();
        assert_eq!((c.r, c.g, c.b, c.a), (0, 255, 0, 128));
        let c = css_color("color-mix(in oklab, #000 40%, transparent)",
            true).unwrap();
        assert_eq!(c.a, 102);
        assert!(css_color("oklch(0.7 0.15 240)", true).is_some());
        assert_eq!(resolve_css_vars("var(--x, var(--y, 3px))",
            &|_| None).as_deref(), Some("3px"));
    }
    #[test]
    fn env_customs_seed_var_resolution() {
        let n = node(r#"{"kind":"box","style":{"extra":{
            "height":"var(--row-height)",
            "width":"calc(var(--gap) / 2)"}}}"#);
        let mut env = SurfaceEnv::default();
        env.customs.insert("row-height".into(), "2rem".into());
        env.customs.insert("gap".into(), "4px".into());
        let r = resolve_style(&n, &env, &NodeState::default());
        assert_eq!(r.style.height, Some(Length::Px(32.0)));
        assert_eq!(r.style.width, Some(Length::Px(2.0)));
        assert!(r.dropped.is_empty(), "{:?}", r.dropped);
        assert_eq!(grid_tracks("repeat(3, minmax(0, 1fr))").len(), 3);
        assert_eq!(grid_tracks("minmax(0, 1fr)"), vec![(1.0, None)]);
    }

    #[test]
    fn grid_track_specs_keep_minmax_minimum() {
        // minmax(0, 1fr) shrinks below content; plain 1fr does not.
        let t = grid_track_specs("repeat(3, minmax(0, 1fr))");
        assert_eq!(t.len(), 3);
        assert_eq!(t[0], GridTrackSpec {
            min: TrackBound::Px(0.0), max: TrackBound::Fr(1.0) });
        assert_eq!(grid_track_specs("auto auto"), vec![
            GridTrackSpec { min: TrackBound::Auto,
                            max: TrackBound::Auto }; 2]);
        assert_eq!(grid_track_specs("[full] 200px 1fr 25%"), vec![
            GridTrackSpec { min: TrackBound::Px(200.0),
                            max: TrackBound::Px(200.0) },
            GridTrackSpec { min: TrackBound::Auto,
                            max: TrackBound::Fr(1.0) },
            GridTrackSpec { min: TrackBound::Percent(0.25),
                            max: TrackBound::Percent(0.25) }]);
        // line-clamp folds from extra into the typed field.
        let n = node(r#"{"kind":"box","style":{"extra":{
            "-webkit-line-clamp":"2"}}}"#);
        let r = resolve_style(&n, &SurfaceEnv::default(),
            &NodeState::default());
        assert_eq!(r.style.line_clamp, Some(2));
        assert!(r.dropped.is_empty(), "{:?}", r.dropped);
    }

    #[test]
    fn app_css_layer_media_and_logical_shorthands() {
        // .skip-link shape: @layer base decls apply, focus-visible
        // layer removes the off-canvas transform only when focused.
        let n = node(r#"{"kind":"box","style":{
            "position":"fixed",
            "variants":{
              "@layer base":{"transform":"translateY(-200%)","gap":4},
              "@layer base:focus-visible":{"transform":"none"},
              "@media (min-width: 700px)":{"opacity":0.5},
              "@media (prefers-color-scheme: light)":{"opacity":0.1}},
            "extra":{"padding-inline":"0.5rem",
                     "inset-block":"2px 4px",
                     "line-height":"140%",
                     "clip":"rect(0, 0, 0, 0)"}}}"#);
        let env = SurfaceEnv { viewport_width_px: 800.0,
            ..Default::default() };
        let r = resolve_style(&n, &env, &NodeState::default());
        assert_eq!(r.style.transform.as_deref(),
            Some("translateY(-200%)"));
        assert_eq!(r.style.gap, Some(4.0));
        assert_eq!(r.style.opacity, Some(0.5));
        assert_eq!(r.style.padding.unwrap().left, 8.0);
        assert_eq!(r.style.padding.unwrap().right, 8.0);
        let inset = r.style.inset.unwrap();
        assert_eq!(inset.top, Some(Length::Px(2.0)));
        assert_eq!(inset.bottom, Some(Length::Px(4.0)));
        assert_eq!(r.style.line_height_ratio, Some(1.4));
        assert_eq!(r.style.line_height, None);
        assert_eq!(r.style.visibility.as_deref(), Some("hidden"));
        let rf = resolve_style(&n, &env, &NodeState {
            focus_visible: true, ..Default::default() });
        assert_eq!(rf.style.transform.as_deref(), Some("none"));
        // not-sr-only clip:auto restores visibility.
        let n2 = node(r#"{"kind":"box","style":{"visibility":"hidden",
            "extra":{"clip":"auto"}}}"#);
        let r2 = resolve_style(&n2, &env, &NodeState::default());
        assert_eq!(r2.style.visibility.as_deref(), Some("visible"));
        // max() with a runtime-only custom property keeps the
        // resolvable argument (titlebar height chain).
        let v = eval_css_length(
            "max(var(--min-target-size), round(1.75rem, 1px))",
            &env, 14.0).unwrap();
        assert_eq!(v.px, 28.0);
        // Full titlebar chain after var substitution.
        let v = eval_css_length(
            "calc(max(var(--min-target-size), \
             round(1.75rem, 1px)) + max(round(calc(4px * 1), 2px), 4px))",
            &env, 14.0).unwrap();
        assert_eq!(v.px, 32.0);
    }

    #[test]
    fn variant_prefixed_extra_evaluated_like_variant_layers() {
        // Dynamic-class-table encoding: aria-invalid:/disabled:/
        // focus-visible:/data-* declarations as extra keys. At rest
        // they are inactive, not dropped losses; in the matching
        // state/attrs they apply typed and win over the base.
        let n = node(r##"{"kind":"button","style":{"extra":{
            "border-color":"#111111",
            "aria-invalid:border-color":"#ff0000",
            "disabled:cursor":"not-allowed",
            "disabled:opacity":"0.5",
            "focus-visible:--ring-width":"3px",
            "outline-width":"var(--ring-width, 1px)",
            "data-horizontal:width":"100%"}}}"##);
        let r = resolve_style(&n, &SurfaceEnv::default(),
            &NodeState::default());
        assert!(r.dropped.is_empty(), "{:?}", r.dropped);
        assert_eq!(r.style.border_color.map(|c| c.r), Some(0x11));
        assert_eq!(r.style.opacity, None);
        assert_eq!(r.style.outline.as_deref(), Some("1px"));
        for k in ["aria-invalid:border-color", "disabled:cursor",
                  "disabled:opacity", "focus-visible:--ring-width",
                  "data-horizontal:width"] {
            assert!(r.inactive.contains(&k.to_string()),
                "{k} not inactive: {:?}", r.inactive);
            assert!(!r.style.extra.contains_key(k));
        }
        // Matching attrs/state: the same declarations apply.
        let n2 = node(r##"{"kind":"button",
            "attrs":{"aria-invalid":"true","disabled":true,
                     "data-horizontal":""},
            "style":{"extra":{
            "border-color":"#111111",
            "aria-invalid:border-color":"#ff0000",
            "disabled:opacity":"0.5",
            "focus-visible:--ring-width":"3px",
            "outline-width":"var(--ring-width, 1px)",
            "data-horizontal:width":"100%"}}}"##);
        let r2 = resolve_style(&n2, &SurfaceEnv::default(),
            &NodeState { focus_visible: true, ..Default::default() });
        assert!(r2.dropped.is_empty(), "{:?}", r2.dropped);
        assert_eq!(r2.style.border_color.map(|c| c.r), Some(0xff));
        assert_eq!(r2.style.opacity, Some(0.5));
        assert_eq!(r2.style.outline.as_deref(), Some("3px"));
        assert_eq!(r2.style.width, Some(Length::Percent(100.0)));
        assert!(r2.applied.contains(
            &"aria-invalid:border-color".to_string()));
    }

    #[test]
    fn universal_no_effect_declarations() {
        // `*` scrollbar rule + @layer base border-color on a plain
        // node: nothing renders, applied as no-ops even when the
        // theme var is undefined. On a scroll container / bordered
        // node the same declarations are genuine named drops.
        let n = node(r#"{"kind":"box","style":{"extra":{
            "scrollbar-width":"thin",
            "scrollbar-color":"var(--scrollbar-thumb) var(--scrollbar-track)",
            "border-color":"var(--border)"}}}"#);
        let r = resolve_style(&n, &SurfaceEnv::default(),
            &NodeState::default());
        assert!(r.dropped.is_empty(), "{:?}", r.dropped);
        let n2 = node(r#"{"kind":"box","style":{"overflow":"auto",
            "border_width":1,"extra":{
            "scrollbar-width":"thin","border-color":"var(--border)"}}}"#);
        let r2 = resolve_style(&n2, &SurfaceEnv::default(),
            &NodeState::default());
        assert_eq!(r2.dropped.len(), 2, "{:?}", r2.dropped);
    }

    #[test]
    fn in_data_ancestor_and_media_features() {
        // in-data-[slot=...] matches an ancestor's data attr;
        // forced-colors / viewport-segments / max-height media are
        // evaluated (inactive), not dropped as unknown.
        let n = node(r#"{"kind":"box","attrs":{"data-slot":"tooltip-content"},
            "children":[{"kind":"text","style":{"variants":{
                "in-data-[slot=tooltip-content]":{"opacity":0.5},
                "dark:in-data-[slot=tooltip-content]":{"gap":4},
                "@media (forced-colors: active)":{"opacity":0.1},
                "[@media(max-height:900px)]":{"font_weight":700}}}}]}"#);
        let (tree, accounting) = resolved_tree(&n, &SurfaceEnv::default(),
            &|_, _| NodeState::default());
        // in-data layers apply (ancestor carries the slot); the
        // forced-colors layer is inactive; default env height
        // 800 <= 900 so the max-height media layer applies.
        assert_eq!(tree.children[0].style.opacity, Some(0.5));
        assert_eq!(tree.children[0].style.gap, Some(4.0));
        assert_eq!(tree.children[0].style.font_weight, Some(700));
        let dropped: Vec<_> = accounting.iter()
            .flat_map(|(_, _, d)| d.iter().map(|x| x.0.clone())).collect();
        assert!(dropped.is_empty(), "{dropped:?}");
    }

    #[test]
    fn descendant_extra_lands_typed_on_icon() {
        // [&_svg]:height encoded as an extra key lands on the icon
        // descendant and applies typed; it is not dropped on the
        // carrying button.
        let n = node(r#"{"kind":"button","style":{"extra":{
            "[&_svg]:height":"100% !important",
            "[&_svg:not([class*='size-'])]:width":"1rem"}},
            "children":[{"kind":"icon"},{"kind":"text","text":"x"}]}"#);
        let (tree, accounting) = resolved_tree(&n, &SurfaceEnv::default(),
            &|_, _| NodeState::default());
        assert_eq!(tree.children[0].style.height,
            Some(Length::Percent(100.0)));
        assert_eq!(tree.children[0].style.width, Some(Length::Px(16.0)));
        assert_eq!(tree.children[1].style.height, None);
        let dropped: Vec<_> = accounting.iter()
            .flat_map(|(_, _, d)| d.iter().map(|x| x.0.clone())).collect();
        assert!(dropped.is_empty(), "{dropped:?}");
    }

    #[test]
    fn variant_extra_losses_dedupe_by_class() {
        let mk = |construct: &str, message: &str| Loss {
            surface: "tui".into(), construct: construct.into(),
            node_key: None, message: message.into(),
        };
        let out = dedupe_variant_extra_losses(vec![
            mk("style/variant-extra", "'x' not applied: r"),
            mk("style/truecolor", "truecolor"),
            mk("style/variant-extra", "'x' not applied: r"),
            mk("style/variant-extra", "'y' not applied: r"),
            mk("style/truecolor", "truecolor"),
        ]);
        assert_eq!(out.len(), 4);
        assert!(out[0].message.contains("dropped on 2 nodes"));
        assert_eq!(out[2].message, "'y' not applied: r");
    }
}

/// Compound-primitive interpreter (Base UI / cmdk / radix shape): one
/// generic state machine over the package/member spec attrs the
/// converter emits, shared by both surfaces. Root state (open/value/
/// checked) persists across renders keyed by package + tree path;
/// activation members register press handlers whose dispatch toggles
/// the root and chains the root's onOpenChange/onValueChange/
/// onCheckedChange handlers plus the member's own click handler.
/// Visibility members gate on root state; Portal children hoist to
/// the tree root; cmdk Input filters Items, Empty gates on matches.
///
/// Beyond open/value, the interpreter owns the interaction semantics
/// the primitives carry in the browser, as tree data + dispatch
/// actions (surfaces render/dispatch, they never re-decide):
/// - anchor placement: side/align/offset spec resolved to
///   data-side/data-align/placement + transform-origin; collision
///   flip/shift is `resolve_placement` at layout time.
/// - roving highlight + typeahead over Items (data-highlighted,
///   roving tab_index), keyboard actions registered as
///   `keydown:<key>` handlers on the popup/list container.
/// - focus trap (modal roots): data-focus-trap on the popup,
///   autofocus + Tab cycling state; Escape/outside dismiss actions.
/// - slider/scroll thumb position + step/drag value changes,
///   resizable panel layout + handle resize, dnd keyboard sensor +
///   DragOverlay gating, toast timer/swipe/stacking, form constraint
///   validation + submit, toolbar/navigation roving focus, panel
///   height-animation spec for the motion layer.
#[derive(Clone, Default)]
struct CompoundItem {
    value: Option<serde_json::Value>,
    text: String,
    disabled: bool,
    member: String,
    chain: Vec<String>,
}
#[derive(Clone, Default)]
struct FormField {
    name: String,
    value: String,
    required: bool,
    kind: String,
    min: Option<f64>,
    max: Option<f64>,
    min_length: Option<usize>,
    max_length: Option<usize>,
    pattern: Option<String>,
    checked: bool,
}
#[derive(Clone, Default)]
struct CompoundState {
    open: Option<bool>,
    value: Option<serde_json::Value>,
    checked: Option<bool>,
    filter: String,
    handlers: Vec<(String, String)>, // (event, handler id) from Root
    highlight: Option<usize>,
    items: Vec<CompoundItem>,
    typeahead: String,
    focus_index: Option<usize>,
    focusables: usize,
    orientation: String,
    loop_focus: bool,
    modal: bool,
    slider: Option<(f64, f64, f64)>, // (min, max, step)
    layout: Vec<f64>,                // resizable panel percents
    panel_constraints: Vec<(f64, f64, bool)>, // (min, max, collapsible)
    scroll_fraction: Option<f64>,
    toast_created_ms: Option<u128>,
    toast_timeout_ms: f64,
    dnd_active: Option<usize>,
    dnd_over: Option<usize>,
    form_fields: Vec<FormField>,
    form_invalid: Vec<String>,
}
#[derive(Clone)]
struct CompoundAction {
    root: String,
    kind: &'static str,
    value: Option<serde_json::Value>,
    chain: Vec<String>,
}
static COMPOUND_STATES: std::sync::LazyLock<
    std::sync::Mutex<BTreeMap<String, CompoundState>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(BTreeMap::new()));
static COMPOUND_ACTIONS: std::sync::LazyLock<
    std::sync::Mutex<BTreeMap<u64, CompoundAction>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(BTreeMap::new()));
static COMPOUND_SEQ: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);
static COMPOUND_EPOCH: std::sync::LazyLock<std::time::Instant> =
    std::sync::LazyLock::new(std::time::Instant::now);
static COMPOUND_EXPIRED: std::sync::LazyLock<
    std::sync::Mutex<Vec<(String, serde_json::Value)>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(Vec::new()));

fn compound_now_ms() -> u128 {
    COMPOUND_EPOCH.elapsed().as_millis()
}

/// Drain handler chains queued by toast timer expiry (the tree pass
/// closes expired toasts; surfaces dispatch these like any chain).
pub fn compound_expired() -> Vec<(String, serde_json::Value)> {
    std::mem::take(&mut *COMPOUND_EXPIRED.lock().unwrap())
}

/// Anchor placement with collision handling (floating-ui semantics):
/// place `size` on `side` of `anchor` (x, y, w, h), aligned per
/// `align`, offset by side/align offsets; flip to the opposite side
/// when the preferred side overflows the viewport and the opposite
/// fits better; shift along the alignment axis to stay inside
/// `collision_padding`. Returns (x, y, resolved side, align).
pub fn resolve_placement(
    anchor: (f32, f32, f32, f32), size: (f32, f32),
    viewport: (f32, f32), side: &str, align: &str,
    side_offset: f32, align_offset: f32, collision_padding: f32,
) -> (f32, f32, String, String) {
    let (ax, ay, aw, ah) = anchor;
    let (w, h) = size;
    let place = |side: &str| -> (f32, f32) {
        let (mut x, mut y) = match side {
            "top" => (ax + aw / 2.0 - w / 2.0, ay - h - side_offset),
            "left" => (ax - w - side_offset, ay + ah / 2.0 - h / 2.0),
            "right" => (ax + aw + side_offset, ay + ah / 2.0 - h / 2.0),
            _ => (ax + aw / 2.0 - w / 2.0, ay + ah + side_offset),
        };
        match (side, align) {
            ("top" | "bottom", "start") => x = ax + align_offset,
            ("top" | "bottom", "end") => x = ax + aw - w - align_offset,
            ("left" | "right", "start") => y = ay + align_offset,
            ("left" | "right", "end") => y = ay + ah - h - align_offset,
            ("top" | "bottom", _) => x += align_offset,
            _ => y += align_offset,
        }
        (x, y)
    };
    let overflow = |side: &str| -> f32 {
        let (x, y) = place(side);
        let p = collision_padding;
        (p - x).max(0.0) + (x + w - (viewport.0 - p)).max(0.0)
            + (p - y).max(0.0) + (y + h - (viewport.1 - p)).max(0.0)
    };
    let opposite = match side {
        "top" => "bottom", "bottom" => "top",
        "left" => "right", _ => "left",
    };
    let resolved = if overflow(side) > 0.0
        && overflow(opposite) < overflow(side) { opposite } else { side };
    let (mut x, mut y) = place(resolved);
    let p = collision_padding;
    x = x.clamp(p, (viewport.0 - p - w).max(p));
    y = y.clamp(p, (viewport.1 - p - h).max(p));
    (x, y, resolved.to_string(), align.to_string())
}

/// Slider value at a track fraction, snapped to step and clamped.
pub fn slider_value_at(fraction: f64, min: f64, max: f64, step: f64) -> f64 {
    let raw = min + fraction.clamp(0.0, 1.0) * (max - min);
    let snapped = if step > 0.0 {
        min + ((raw - min) / step).round() * step
    } else { raw };
    snapped.clamp(min.min(max), min.max(max))
}

fn fire_handlers(st: &CompoundState, event: &str,
                 payload: serde_json::Value,
                 out: &mut Vec<(String, serde_json::Value)>) {
    for (e, h) in &st.handlers {
        if e == event { out.push((h.clone(), payload.clone())); }
    }
}

fn move_highlight(st: &mut CompoundState, delta: i64) {
    let n = st.items.len();
    if n == 0 { return; }
    let enabled = |i: usize| !st.items[i].disabled;
    if !st.items.iter().any(|it| !it.disabled) { return; }
    let mut i = match st.highlight {
        Some(h) => h as i64,
        None => if delta >= 0 { -1 } else { n as i64 },
    };
    for _ in 0..n {
        i += if delta >= 0 { 1 } else { -1 };
        if st.loop_focus {
            i = i.rem_euclid(n as i64);
        } else if i < 0 || i >= n as i64 {
            return; // clamped at the edge, highlight stays
        }
        if enabled(i as usize) {
            st.highlight = Some(i as usize);
            return;
        }
    }
}

fn typeahead(st: &mut CompoundState, ch: &str) {
    st.typeahead.push_str(&ch.to_lowercase());
    let buf = st.typeahead.clone();
    // Repeated same char cycles through items starting with it.
    let query = if buf.len() > 1
        && buf.chars().all(|c| c == buf.chars().next().unwrap()) {
        buf[..1].to_string()
    } else { buf };
    let n = st.items.len();
    if n == 0 { return; }
    let start = st.highlight.map(|h| h + 1).unwrap_or(0);
    for k in 0..n {
        let i = (start + k) % n;
        let it = &st.items[i];
        if !it.disabled
            && it.text.trim().to_lowercase().starts_with(&query) {
            st.highlight = Some(i);
            return;
        }
    }
}

fn validate_field(f: &FormField) -> Option<&'static str> {
    if f.required {
        if f.kind == "checkbox" && !f.checked {
            return Some("valueMissing");
        }
        if f.kind != "checkbox" && f.value.is_empty() {
            return Some("valueMissing");
        }
    }
    if f.value.is_empty() { return None; }
    match f.kind.as_str() {
        "email" => {
            let mut parts = f.value.split('@');
            let ok = matches!((parts.next(), parts.next(), parts.next()),
                (Some(a), Some(b), None) if !a.is_empty()
                    && b.contains('.') && !b.starts_with('.')
                    && !b.ends_with('.'));
            if !ok { return Some("typeMismatch"); }
        }
        "url" => {
            if !f.value.contains("://") { return Some("typeMismatch"); }
        }
        "number" | "range" => {
            let Ok(v) = f.value.parse::<f64>() else {
                return Some("typeMismatch");
            };
            if f.min.is_some_and(|m| v < m) { return Some("rangeUnderflow"); }
            if f.max.is_some_and(|m| v > m) { return Some("rangeOverflow"); }
        }
        _ => {}
    }
    if f.min_length.is_some_and(|m| f.value.chars().count() < m) {
        return Some("tooShort");
    }
    if f.max_length.is_some_and(|m| f.value.chars().count() > m) {
        return Some("tooLong");
    }
    if let Some(p) = &f.pattern {
        if !pattern_matches(p, &f.value) {
            return Some("patternMismatch");
        }
    }
    None
}

/// HTML pattern attribute (implicitly anchored): literals, `.`,
/// classes with ranges/negation, escapes \d\w\s, quantifiers
/// * + ? {n} {n,} {n,m}, groups and alternation, matched by a
/// small backtracking engine over the pattern AST.
fn pattern_matches(pattern: &str, value: &str) -> bool {
    #[derive(Clone)]
    enum Atom {
        Char(char), Any, Class(Vec<(char, char)>, bool),
        Digit, Word, Space, Group(Vec<Vec<(Atom, usize, usize)>>),
    }
    fn parse_alt(p: &[char], i: &mut usize)
        -> Option<Vec<Vec<(Atom, usize, usize)>>> {
        let mut alts = vec![parse_seq(p, i)?];
        while p.get(*i) == Some(&'|') {
            *i += 1;
            alts.push(parse_seq(p, i)?);
        }
        Some(alts)
    }
    fn parse_seq(p: &[char], i: &mut usize)
        -> Option<Vec<(Atom, usize, usize)>> {
        let mut out = Vec::new();
        while *i < p.len() && p[*i] != '|' && p[*i] != ')' {
            let atom = match p[*i] {
                '.' => { *i += 1; Atom::Any }
                '^' | '$' => { *i += 1; continue; }
                '(' => {
                    *i += 1;
                    // Non-capturing / lookahead prefixes: (?: (?= (?!
                    // Lookahead is approximated as a plain group;
                    // form patterns using it for password rules
                    // still validate the consuming part.
                    if p.get(*i) == Some(&'?') {
                        *i += 1;
                        if matches!(p.get(*i), Some(':') | Some('=')
                            | Some('!')) {
                            *i += 1;
                        }
                    }
                    let alts = parse_alt(p, i)?;
                    if p.get(*i) != Some(&')') { return None; }
                    *i += 1;
                    Atom::Group(alts)
                }
                '\\' => {
                    *i += 1;
                    let c = *p.get(*i)?; *i += 1;
                    match c {
                        'd' => Atom::Digit, 'w' => Atom::Word,
                        's' => Atom::Space, other => Atom::Char(other),
                    }
                }
                '[' => {
                    *i += 1;
                    let neg = p.get(*i) == Some(&'^');
                    if neg { *i += 1; }
                    let mut ranges = Vec::new();
                    while *i < p.len() && p[*i] != ']' {
                        let lo = if p[*i] == '\\' {
                            *i += 1;
                            let c = *p.get(*i)?; *i += 1; c
                        } else {
                            let c = p[*i]; *i += 1; c
                        };
                        if p.get(*i) == Some(&'-')
                            && p.get(*i + 1).is_some_and(|c| *c != ']') {
                            *i += 1;
                            ranges.push((lo, p[*i])); *i += 1;
                        } else {
                            ranges.push((lo, lo));
                        }
                    }
                    if p.get(*i) != Some(&']') { return None; }
                    *i += 1;
                    Atom::Class(ranges, neg)
                }
                c => { *i += 1; Atom::Char(c) }
            };
            let (mut lo, mut hi) = (1usize, 1usize);
            match p.get(*i) {
                Some('*') => { *i += 1; lo = 0; hi = usize::MAX; }
                Some('+') => { *i += 1; hi = usize::MAX; }
                Some('?') => { *i += 1; lo = 0; }
                Some('{') => {
                    let start = *i;
                    while *i < p.len() && p[*i] != '}' { *i += 1; }
                    if *i >= p.len() { return None; }
                    let inner: String = p[start + 1..*i].iter().collect();
                    *i += 1;
                    let mut it = inner.split(',');
                    lo = it.next()?.trim().parse().ok()?;
                    hi = match it.next() {
                        None => lo,
                        Some("") => usize::MAX,
                        Some(s) => s.trim().parse().ok()?,
                    };
                }
                _ => {}
            }
            if p.get(*i) == Some(&'?') { *i += 1; } // lazy marker
            out.push((atom, lo, hi));
        }
        Some(out)
    }
    fn atom_ends(a: &Atom, v: &[char], pos: usize,
                 out: &mut Vec<usize>) {
        match a {
            Atom::Group(alts) => {
                for alt in alts {
                    seq_ends(alt, v, pos, out);
                }
            }
            _ => {
                if pos < v.len() && atom_ok(a, v[pos]) {
                    out.push(pos + 1);
                }
            }
        }
    }
    fn atom_ok(a: &Atom, c: char) -> bool {
        match a {
            Atom::Char(x) => *x == c,
            Atom::Any => true,
            Atom::Digit => c.is_ascii_digit(),
            Atom::Word => c.is_alphanumeric() || c == '_',
            Atom::Space => c.is_whitespace(),
            Atom::Class(ranges, neg) => {
                ranges.iter().any(|(lo, hi)| *lo <= c && c <= *hi) != *neg
            }
            Atom::Group(_) => false,
        }
    }
    fn seq_ends(atoms: &[(Atom, usize, usize)], v: &[char],
                pos: usize, out: &mut Vec<usize>) {
        if atoms.is_empty() {
            out.push(pos);
            return;
        }
        let (atom, lo, hi) = &atoms[0];
        // Positions reachable after k repetitions, k in [lo, hi].
        let mut frontier = vec![pos];
        let mut k = 0;
        loop {
            if k >= *lo {
                for &p in &frontier {
                    seq_ends(&atoms[1..], v, p, out);
                }
            }
            if k >= *hi || frontier.is_empty() { break; }
            let mut next = Vec::new();
            for &p in &frontier {
                atom_ends(atom, v, p, &mut next);
            }
            next.sort_unstable();
            next.dedup();
            // Zero-width repetition cannot progress; stop expanding.
            if next == frontier { break; }
            frontier = next;
            k += 1;
            if k > v.len() + 1 { break; }
        }
    }
    let p: Vec<char> = pattern.chars().collect();
    let mut i = 0;
    let Some(alts) = parse_alt(&p, &mut i) else {
        return true; // unparseable pattern: do not falsely invalidate
    };
    if i != p.len() { return true; }
    let v: Vec<char> = value.chars().collect();
    let mut ends = Vec::new();
    for alt in &alts {
        seq_ends(alt, &v, 0, &mut ends);
    }
    ends.contains(&v.len())
}

/// Apply a compound dispatch id; returns handler ids + payloads the
/// component dispatch must chain (change handlers, member click).
pub fn compound_apply(id: &str) -> Vec<(String, serde_json::Value)> {
    let Some(seq) = id.strip_prefix("__compound_act:")
        .and_then(|s| s.parse::<u64>().ok()) else { return Vec::new() };
    let Some(act) = COMPOUND_ACTIONS.lock().unwrap().get(&seq).cloned()
        else { return Vec::new() };
    let mut states = COMPOUND_STATES.lock().unwrap();
    let st = states.entry(act.root.clone()).or_default();
    let mut out: Vec<(String, serde_json::Value)> = Vec::new();
    let fire = fire_handlers;
    match act.kind {
        "toggle" => {
            st.open = Some(!st.open.unwrap_or(false));
            if st.open == Some(true) {
                st.highlight = st.items.iter().position(|it|
                    !it.disabled && st.value.is_some()
                        && it.value == st.value)
                    .or_else(|| st.items.iter()
                        .position(|it| !it.disabled));
                st.focus_index = Some(0);
            } else {
                st.highlight = None;
                st.typeahead.clear();
            }
            fire(st, "openchange", serde_json::json!(st.open.unwrap()), &mut out);
        }
        "close" | "dismiss" => {
            st.open = Some(false);
            st.highlight = None;
            st.typeahead.clear();
            fire(st, "openchange", serde_json::json!(false), &mut out);
        }
        "open-highlight" => {
            // Trigger ArrowDown/ArrowUp: open with first/last item.
            st.open = Some(true);
            let last = act.value.as_ref()
                .and_then(|v| v.as_str()) == Some("last");
            st.highlight = if last {
                st.items.iter().rposition(|it| !it.disabled)
            } else {
                st.items.iter().position(|it| !it.disabled)
            };
            fire(st, "openchange", serde_json::json!(true), &mut out);
        }
        "highlight" => {
            match act.value.as_ref().and_then(|v| v.as_str()) {
                Some("first") => {
                    st.highlight = st.items.iter()
                        .position(|it| !it.disabled);
                }
                Some("last") => {
                    st.highlight = st.items.iter()
                        .rposition(|it| !it.disabled);
                }
                _ => {
                    let d = act.value.as_ref()
                        .and_then(|v| v.as_i64()).unwrap_or(1);
                    move_highlight(st, d);
                }
            }
            st.typeahead.clear();
        }
        "typeahead" => {
            if let Some(c) = act.value.as_ref().and_then(|v| v.as_str()) {
                typeahead(st, c);
            }
        }
        "activate" => {
            if let Some(it) = st.highlight
                .and_then(|h| st.items.get(h).cloned()) {
                if !it.disabled {
                    match it.member.as_str() {
                        "CheckboxItem" => {
                            st.checked = Some(!st.checked.unwrap_or(false));
                            fire(st, "checkedchange",
                                serde_json::json!(st.checked.unwrap()),
                                &mut out);
                        }
                        "Tab" => {
                            st.value = it.value.clone();
                            fire(st, "valuechange",
                                it.value.clone()
                                    .unwrap_or(serde_json::Value::Null),
                                &mut out);
                        }
                        _ => {
                            st.value = it.value.clone();
                            fire(st, "valuechange",
                                it.value.clone()
                                    .unwrap_or(serde_json::Value::Null),
                                &mut out);
                            st.open = Some(false);
                            st.highlight = None;
                            st.typeahead.clear();
                            fire(st, "openchange",
                                serde_json::json!(false), &mut out);
                        }
                    }
                    for h in &it.chain {
                        out.push((h.clone(), serde_json::Value::Null));
                    }
                }
            }
        }
        "select" | "tab" => {
            st.value = act.value.clone();
            fire(st, "valuechange",
                act.value.clone().unwrap_or(serde_json::Value::Null), &mut out);
            if act.kind == "select" {
                st.open = Some(false);
                st.highlight = None;
                st.typeahead.clear();
                fire(st, "openchange", serde_json::json!(false), &mut out);
            }
        }
        "check" => {
            st.checked = Some(act.value.as_ref()
                .and_then(|v| v.as_bool())
                .unwrap_or(!st.checked.unwrap_or(false)));
            fire(st, "checkedchange",
                serde_json::json!(st.checked.unwrap()), &mut out);
        }
        "trap" | "roving" => {
            if st.focusables > 0 {
                st.focus_index = Some(
                    match act.value.as_ref().and_then(|v| v.as_str()) {
                        Some("first") => 0,
                        Some("last") => st.focusables - 1,
                        _ => {
                            let d = act.value.as_ref()
                                .and_then(|v| v.as_i64()).unwrap_or(1);
                            let cur = st.focus_index.unwrap_or(0) as i64;
                            (cur + d).rem_euclid(st.focusables as i64)
                                as usize
                        }
                    });
            }
        }
        "slider" => {
            if let Some((min, max, step)) = st.slider {
                let cur = st.value.as_ref()
                    .and_then(|v| v.as_f64())
                    .or_else(|| st.value.as_ref()
                        .and_then(|v| v.as_array())
                        .and_then(|a| a.first())
                        .and_then(|v| v.as_f64()))
                    .unwrap_or(min);
                let next = match act.value.as_ref()
                    .and_then(|v| v.as_str()) {
                    Some("home") => min,
                    Some("end") => max,
                    _ => {
                        let steps = act.value.as_ref()
                            .and_then(|v| v.as_f64()).unwrap_or(1.0);
                        slider_value_at(
                            (cur + steps * step - min) / (max - min),
                            min, max, step)
                    }
                };
                if let Some(arr) = st.value.as_ref()
                    .and_then(|v| v.as_array()).cloned() {
                    let mut arr = arr;
                    if !arr.is_empty() { arr[0] = serde_json::json!(next); }
                    st.value = Some(serde_json::Value::Array(arr));
                } else {
                    st.value = Some(serde_json::json!(next));
                }
                fire(st, "valuechange",
                    st.value.clone().unwrap_or(serde_json::Value::Null),
                    &mut out);
            }
        }
        "resize" => {
            let boundary = act.value.as_ref()
                .and_then(|v| v.get("boundary"))
                .and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            let delta = act.value.as_ref()
                .and_then(|v| v.get("delta"))
                .and_then(|v| v.as_f64()).unwrap_or(0.0);
            resize_layout(st, boundary, delta);
            fire(st, "layout",
                serde_json::json!(st.layout), &mut out);
        }
        "submit" => {
            let invalid: Vec<String> = st.form_fields.iter()
                .filter(|f| validate_field(f).is_some())
                .map(|f| f.name.clone()).collect();
            st.form_invalid = invalid.clone();
            if invalid.is_empty() {
                let values: serde_json::Map<String, serde_json::Value> =
                    st.form_fields.iter().map(|f| (f.name.clone(),
                        serde_json::json!(f.value))).collect();
                fire(st, "submit",
                    serde_json::Value::Object(values), &mut out);
            } else {
                fire(st, "invalid",
                    serde_json::json!(invalid), &mut out);
            }
        }
        "dnd" => {
            // Keyboard sensor: pickup/drop toggle on the highlighted
            // item, move shifts the over target, cancel aborts.
            match act.value.as_ref().and_then(|v| v.as_str()) {
                Some("pickup") => {
                    if st.dnd_active.is_none() {
                        st.dnd_active = st.highlight;
                        st.dnd_over = st.highlight;
                        if let Some(a) = st.dnd_active {
                            let id = st.items.get(a)
                                .and_then(|it| it.value.clone())
                                .unwrap_or(serde_json::Value::Null);
                            fire(st, "dragstart",
                                serde_json::json!({ "active": id }),
                                &mut out);
                        }
                    } else {
                        let (a, o) = (st.dnd_active, st.dnd_over);
                        st.dnd_active = None;
                        st.dnd_over = None;
                        let id_of = |i: Option<usize>| i
                            .and_then(|i| st.items.get(i))
                            .and_then(|it| it.value.clone())
                            .unwrap_or(serde_json::Value::Null);
                        fire(st, "dragend",
                            serde_json::json!({
                                "active": id_of(a), "over": id_of(o) }),
                            &mut out);
                    }
                }
                Some("cancel") => {
                    st.dnd_active = None;
                    st.dnd_over = None;
                    fire(st, "dragcancel",
                        serde_json::Value::Null, &mut out);
                }
                _ => {
                    let d = act.value.as_ref()
                        .and_then(|v| v.as_i64()).unwrap_or(1);
                    move_highlight(st, d);
                    if st.dnd_active.is_some() {
                        st.dnd_over = st.highlight;
                    }
                }
            }
        }
        _ => {}
    }
    for h in &act.chain {
        out.push((h.clone(), serde_json::Value::Null));
    }
    out
}

fn resize_layout(st: &mut CompoundState, boundary: usize, delta: f64) {
    if boundary + 1 >= st.layout.len() { return; }
    let (min_a, max_a, coll_a) = st.panel_constraints
        .get(boundary).copied().unwrap_or((0.0, 100.0, false));
    let (min_b, max_b, coll_b) = st.panel_constraints
        .get(boundary + 1).copied().unwrap_or((0.0, 100.0, false));
    let total = st.layout[boundary] + st.layout[boundary + 1];
    let mut a = st.layout[boundary] + delta;
    // Collapsible panels snap to 0 below their min size.
    if coll_a && a < min_a / 2.0 { a = 0.0; }
    if coll_b && total - a < min_b / 2.0 { a = total; }
    let lo = if coll_a { 0.0 } else { min_a }
        .max(total - max_b);
    let hi = max_a.min(total - if coll_b { 0.0 } else { min_b });
    a = a.clamp(lo.min(hi), hi.max(lo));
    st.layout[boundary] = a;
    st.layout[boundary + 1] = total - a;
}

/// Pointer-drag dispatch for compound members: surfaces call this
/// with the member's `data-drag-handler` id and the drag amount —
/// track fraction (0..1) for slider/scroll, container fraction for
/// a resizable boundary, px distance for toast swipe, item index
/// for dnd drag-over. Returns chains to dispatch like compound_apply.
pub fn compound_drag(id: &str, amount: f64)
    -> Vec<(String, serde_json::Value)> {
    let Some(seq) = id.strip_prefix("__compound_act:")
        .and_then(|s| s.parse::<u64>().ok()) else { return Vec::new() };
    let Some(act) = COMPOUND_ACTIONS.lock().unwrap().get(&seq).cloned()
        else { return Vec::new() };
    let mut states = COMPOUND_STATES.lock().unwrap();
    let st = states.entry(act.root.clone()).or_default();
    let mut out = Vec::new();
    match act.kind {
        "slider-drag" => {
            if let Some((min, max, step)) = st.slider {
                let next = slider_value_at(amount, min, max, step);
                st.value = Some(serde_json::json!(next));
                fire_handlers(st, "valuechange",
                    serde_json::json!(next), &mut out);
            }
        }
        "scroll-drag" => {
            st.scroll_fraction = Some(amount.clamp(0.0, 1.0));
        }
        "resize-drag" => {
            let boundary = act.value.as_ref()
                .and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            if boundary + 1 < st.layout.len() {
                let before: f64 = st.layout[..=boundary].iter().sum();
                resize_layout(st, boundary,
                    amount.clamp(0.0, 1.0) * 100.0 - before);
                fire_handlers(st, "layout",
                    serde_json::json!(st.layout), &mut out);
            }
        }
        "toast-swipe" => {
            // 50px swipe threshold (Base UI default).
            if amount.abs() >= 50.0 {
                st.open = Some(false);
                fire_handlers(st, "openchange",
                    serde_json::json!(false), &mut out);
            }
        }
        "dnd-over" => {
            let idx = amount.round() as usize;
            if idx < st.items.len() {
                st.dnd_over = Some(idx);
                st.highlight = Some(idx);
            }
        }
        _ => {}
    }
    out
}

fn compound_register(act: CompoundAction) -> String {
    let seq = COMPOUND_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    COMPOUND_ACTIONS.lock().unwrap().insert(seq, act);
    format!("__compound_act:{}", seq)
}

pub fn compound_tree(root: &mut Node) {
    fn pkg_member(n: &Node) -> Option<(String, String)> {
        let pkg = n.attr_str("package")?.to_string();
        let member = n.attr_str("member")?.to_string();
        Some((pkg, member))
    }
    fn is_root(pkg: &str, member: &str) -> bool {
        member == "Root" || member.ends_with("Root") || member == "Provider" || member == "Context"
            || member.ends_with("Provider") || member.ends_with("Context")
            || (pkg == "cmdk" && member == "Command")
            || member == "PanelGroup"
            || member.to_lowercase() == pkg.rsplit('/').next()
                .unwrap_or(pkg).replace('-', "")
    }
    fn attr_bool(n: &Node, k: &str) -> Option<bool> {
        n.attrs.get(k).and_then(|v| v.as_bool())
    }
    fn attr_num(n: &Node, k: &str) -> Option<f64> {
        n.attrs.get(k).and_then(|v| v.as_f64())
    }
    fn text_of(n: &Node) -> String {
        let mut s = n.text.clone().unwrap_or_default();
        for c in &n.children { s.push_str(&text_of(c)); }
        s
    }
    struct RootCtx {
        key: String,
        pkg: String,
        items: usize,
        focusables: usize,
        panels: usize,
    }
    fn key_handler(n: &mut Node, root: &str, key: &str,
                   kind: &'static str,
                   value: Option<serde_json::Value>) {
        let id = compound_register(CompoundAction {
            root: root.to_string(), kind, value, chain: Vec::new(),
        });
        n.handlers.push(crate::Handler {
            event: format!("keydown:{}", key), name: id,
        });
    }
    /// Container keyboard map: roving highlight, typeahead, activate,
    /// dismiss. Surfaces dispatch `keydown:<key>` on the focused
    /// node's ancestors (TUI does; Rune is the same obligation).
    fn container_keys(n: &mut Node, root: &str, horizontal: bool) {
        let (next, prev) = if horizontal {
            ("ArrowRight", "ArrowLeft")
        } else {
            ("ArrowDown", "ArrowUp")
        };
        key_handler(n, root, next, "highlight", Some(serde_json::json!(1)));
        key_handler(n, root, prev, "highlight", Some(serde_json::json!(-1)));
        key_handler(n, root, "Home", "highlight",
            Some(serde_json::json!("first")));
        key_handler(n, root, "End", "highlight",
            Some(serde_json::json!("last")));
        key_handler(n, root, "Enter", "activate", None);
        key_handler(n, root, "Escape", "dismiss", None);
        key_handler(n, root, "Tab", "trap", Some(serde_json::json!(1)));
        key_handler(n, root, "Shift+Tab", "trap",
            Some(serde_json::json!(-1)));
        for c in "abcdefghijklmnopqrstuvwxyz0123456789".chars() {
            key_handler(n, root, &c.to_string(), "typeahead",
                Some(serde_json::json!(c.to_string())));
        }
    }
    fn placement_attrs(n: &mut Node) {
        let spec = n.attrs.get("positioning").cloned()
            .unwrap_or(serde_json::Value::Null);
        let get = |k: &str| spec.get(k).cloned()
            .or_else(|| n.attrs.get(k).cloned());
        let side = get("side").and_then(|v| v.as_str().map(String::from))
            .unwrap_or_else(|| "bottom".into());
        let align = get("align").and_then(|v| v.as_str().map(String::from))
            .unwrap_or_else(|| "center".into());
        let num = |k: &str, d: f64| get(k)
            .and_then(|v| v.as_f64()).unwrap_or(d);
        let side_offset = num("sideOffset", 0.0);
        let align_offset = num("alignOffset", 0.0);
        let collision = num("collisionPadding", 0.0);
        let strategy = get("positionMethod")
            .and_then(|v| v.as_str().map(String::from))
            .unwrap_or_else(|| "absolute".into());
        n.attrs.insert("data-side".into(), serde_json::json!(side));
        n.attrs.insert("data-align".into(), serde_json::json!(align));
        n.attrs.insert("placement".into(), serde_json::json!({
            "side": side, "align": align,
            "sideOffset": side_offset, "alignOffset": align_offset,
            "collisionPadding": collision,
            "collision": { "flip": true, "shift": true },
            "strategy": strategy,
        }));
        // Transform origin at the anchor-facing edge (enter/exit
        // scale animations pivot there, as Base UI sets).
        let origin = match (side.as_str(), align.as_str()) {
            ("bottom", "start") => "top left",
            ("bottom", "end") => "top right",
            ("bottom", _) => "top center",
            ("top", "start") => "bottom left",
            ("top", "end") => "bottom right",
            ("top", _) => "bottom center",
            ("right", "start") => "left top",
            ("right", "end") => "left bottom",
            ("right", _) => "left center",
            ("left", "start") => "right top",
            ("left", "end") => "right bottom",
            _ => "right center",
        };
        n.style.extra.entry("transform-origin".into())
            .or_insert_with(|| origin.to_string());
        if n.style.position.is_none() {
            n.style.position = Some("absolute".into());
        }
    }
    #[allow(clippy::too_many_arguments)]
    fn walk(n: &mut Node, path: &mut Vec<usize>,
            stack: &mut Vec<RootCtx>,
            portals: &mut Vec<Node>,
            parent: Option<(&str, &str)>, sibling_index: usize) {
        let pm = pkg_member(n);
        let mut pushed = false;
        if let Some((pkg, member)) = &pm {
            let key = format!("{}@{}", pkg,
                path.iter().map(|i| i.to_string()).collect::<Vec<_>>().join("."));
            if is_root(pkg, member) {
                let mut states = COMPOUND_STATES.lock().unwrap();
                let st = states.entry(key.clone()).or_default();
                if let Some(o) = attr_bool(n, "open") { st.open = Some(o); }
                else if st.open.is_none() {
                    st.open = attr_bool(n, "defaultOpen");
                }
                if let Some(v) = n.attrs.get("value") { st.value = Some(v.clone()); }
                else if st.value.is_none() {
                    st.value = n.attrs.get("defaultValue").cloned();
                }
                if let Some(c) = attr_bool(n, "checked") { st.checked = Some(c); }
                else if st.checked.is_none() {
                    st.checked = attr_bool(n, "defaultChecked");
                }
                st.handlers = n.handlers.iter()
                    .map(|h| (h.event.clone(), h.name.clone())).collect();
                st.items.clear();
                st.focusables = 0;
                st.orientation = n.attr_str("orientation")
                    .or_else(|| n.attr_str("direction"))
                    .map(String::from)
                    .unwrap_or_else(|| {
                        if ["toolbar", "menubar", "navigation-menu"]
                            .iter().any(|p| pkg.ends_with(p))
                            || pkg.contains("resizable") {
                            "horizontal".into()
                        } else { "vertical".into() }
                    });
                st.loop_focus = attr_bool(n, "loopFocus")
                    .or_else(|| attr_bool(n, "loop"))
                    .unwrap_or(true);
                st.modal = attr_bool(n, "modal").unwrap_or_else(||
                    ["dialog", "alert-dialog"].iter()
                        .any(|p| pkg.ends_with(p)));
                if pkg.ends_with("slider") {
                    st.slider = Some((
                        attr_num(n, "min").unwrap_or(0.0),
                        attr_num(n, "max").unwrap_or(100.0),
                        attr_num(n, "step").unwrap_or(1.0),
                    ));
                    if st.value.is_none() {
                        st.value = Some(serde_json::json!(st.slider.unwrap().0));
                    }
                }
                if pkg.ends_with("toast") && member == "Root" {
                    st.toast_timeout_ms = attr_num(n, "timeout")
                        .unwrap_or(5000.0);
                    if st.open != Some(false)
                        && st.toast_created_ms.is_none() {
                        st.toast_created_ms = Some(compound_now_ms());
                        st.open = Some(true);
                    }
                    if st.toast_timeout_ms > 0.0
                        && st.open == Some(true)
                        && st.toast_created_ms.is_some_and(|c|
                            compound_now_ms() - c
                                >= st.toast_timeout_ms as u128) {
                        st.open = Some(false);
                        let mut expired = Vec::new();
                        fire_handlers(st, "openchange",
                            serde_json::json!(false), &mut expired);
                        COMPOUND_EXPIRED.lock().unwrap().extend(expired);
                    }
                    n.attrs.insert("data-timeout".into(),
                        serde_json::json!(st.toast_timeout_ms));
                    // Stacking position among Viewport siblings.
                    if parent.is_some_and(|(_, m)| m == "Viewport") {
                        n.attrs.insert("data-index".into(),
                            serde_json::json!(sibling_index));
                        if n.style.z_index.is_none() {
                            n.style.z_index = Some(100 - sibling_index as i32);
                        }
                    }
                }
                if pkg.ends_with("form") {
                    st.form_fields.clear();
                }
                let open = st.open.unwrap_or(false);
                n.attrs.insert("data-state".into(),
                    serde_json::json!(if open { "open" } else { "closed" }));
                n.attrs.insert("data-orientation".into(),
                    serde_json::json!(st.orientation));
                if let Some(v) = &st.value {
                    n.attrs.insert("data-value".into(), v.clone());
                }
                let horizontal = st.orientation == "horizontal";
                let roving_root = ["toolbar", "menubar",
                    "navigation-menu"].iter().any(|p| pkg.ends_with(p));
                drop(states);
                if roving_root {
                    let (next, prev) = if horizontal {
                        ("ArrowRight", "ArrowLeft")
                    } else {
                        ("ArrowDown", "ArrowUp")
                    };
                    key_handler(n, &key, next, "roving",
                        Some(serde_json::json!(1)));
                    key_handler(n, &key, prev, "roving",
                        Some(serde_json::json!(-1)));
                    key_handler(n, &key, "Home", "roving",
                        Some(serde_json::json!("first")));
                    key_handler(n, &key, "End", "roving",
                        Some(serde_json::json!("last")));
                }
                if pkg.ends_with("slider") {
                    key_handler(n, &key, "ArrowRight", "slider",
                        Some(serde_json::json!(1)));
                    key_handler(n, &key, "ArrowUp", "slider",
                        Some(serde_json::json!(1)));
                    key_handler(n, &key, "ArrowLeft", "slider",
                        Some(serde_json::json!(-1)));
                    key_handler(n, &key, "ArrowDown", "slider",
                        Some(serde_json::json!(-1)));
                    key_handler(n, &key, "PageUp", "slider",
                        Some(serde_json::json!(10)));
                    key_handler(n, &key, "PageDown", "slider",
                        Some(serde_json::json!(-10)));
                    key_handler(n, &key, "Home", "slider",
                        Some(serde_json::json!("home")));
                    key_handler(n, &key, "End", "slider",
                        Some(serde_json::json!("end")));
                }
                stack.push(RootCtx { key: key.clone(), pkg: pkg.clone(),
                    items: 0, focusables: 0, panels: 0 });
                pushed = true;
            } else if let Some(root_ctx) = stack.last().map(|c|
                (c.key.clone(), c.pkg.clone())) {
                let (root_key, _root_pkg) = root_ctx;
                let state = COMPOUND_STATES.lock().unwrap()
                    .get(&root_key).cloned().unwrap_or_default();
                let open = state.open.unwrap_or(false);
                let chain: Vec<String> = n.handlers.iter()
                    .filter(|h| h.event == "click" || h.event == "press")
                    .map(|h| h.name.clone()).collect();
                let mut press = |n: &mut Node, kind: &'static str,
                                 value: Option<serde_json::Value>| {
                    let id = compound_register(CompoundAction {
                        root: root_key.clone(), kind, value, chain: chain.clone(),
                    });
                    n.handlers.retain(|h| h.event != "click" && h.event != "press");
                    n.handlers.insert(0, crate::Handler {
                        event: "press".into(), name: id,
                    });
                };
                match member.as_str() {
                    "Trigger" | "SubmenuTrigger" | "Toggle" => {
                        n.attrs.insert("aria-expanded".into(), serde_json::json!(open));
                        n.attrs.insert("aria-haspopup".into(),
                            serde_json::json!("true"));
                        n.attrs.insert("data-state".into(),
                            serde_json::json!(if open { "open" } else { "closed" }));
                        press(n, "toggle", None);
                        key_handler(n, &root_key, "Escape", "dismiss", None);
                        key_handler(n, &root_key, "ArrowDown",
                            "open-highlight", Some(serde_json::json!("first")));
                        key_handler(n, &root_key, "ArrowUp",
                            "open-highlight", Some(serde_json::json!("last")));
                    }
                    "Close" | "Action" => press(n, "close", None),
                    "Backdrop" => {
                        if !open { n.children.clear(); }
                        press(n, "close", None);
                    }
                    "Popup" | "Positioner" | "Overlay" | "Content"
                    | "Viewport" if !matches!(pkg.as_str(),
                        "toast" | "scroll-area")
                        && !pkg.ends_with("toast")
                        && !pkg.ends_with("scroll-area") => {
                        n.attrs.insert("data-state".into(),
                            serde_json::json!(if open { "open" } else { "closed" }));
                        placement_attrs(n);
                        if state.modal && open {
                            n.attrs.insert("data-focus-trap".into(),
                                serde_json::json!(true));
                            n.attrs.insert("role".into(),
                                serde_json::json!("dialog"));
                            n.attrs.insert("aria-modal".into(),
                                serde_json::json!(true));
                        }
                        // Outside-press dismiss obligation: surfaces
                        // dispatch this handler id on a press outside
                        // the popup (Backdrop covers the modal case).
                        let dismiss_id = compound_register(CompoundAction {
                            root: root_key.clone(), kind: "dismiss",
                            value: None, chain: Vec::new(),
                        });
                        n.attrs.insert("data-dismiss-outside".into(),
                            serde_json::json!(dismiss_id));
                        container_keys(n, &root_key,
                            state.orientation == "horizontal");
                        if !open { n.children.clear(); }
                    }
                    "Portal" => {
                        if open {
                            portals.extend(n.children.drain(..));
                        } else {
                            n.children.clear();
                        }
                    }
                    "Tab" => {
                        let v = n.attrs.get("value").cloned();
                        let selected = state.value.is_some() && state.value == v;
                        n.attrs.insert("aria-selected".into(),
                            serde_json::json!(selected));
                        n.attrs.insert("data-state".into(),
                            serde_json::json!(if selected { "active" } else { "inactive" }));
                        press(n, "tab", v);
                    }
                    "Panel" => {
                        if pkg.contains("resizable") {
                            // Layout percent assigned after the walk
                            // knows every panel (see below); record
                            // constraints + default size now.
                            let idx = stack.last().map(|c| c.panels)
                                .unwrap_or(0);
                            if let Some(c) = stack.last_mut() {
                                c.panels += 1;
                            }
                            let mut states = COMPOUND_STATES.lock().unwrap();
                            let st = states.entry(root_key.clone())
                                .or_default();
                            while st.layout.len() <= idx {
                                st.layout.push(0.0);
                                st.panel_constraints.push((0.0, 100.0, false));
                            }
                            if st.layout[idx] == 0.0 {
                                st.layout[idx] = attr_num(n, "defaultSize")
                                    .unwrap_or(0.0);
                            }
                            st.panel_constraints[idx] = (
                                attr_num(n, "minSize").unwrap_or(0.0),
                                attr_num(n, "maxSize").unwrap_or(100.0),
                                attr_bool(n, "collapsible")
                                    .unwrap_or(false),
                            );
                            n.attrs.insert("data-panel-index".into(),
                                serde_json::json!(idx));
                        } else {
                            let v = n.attrs.get("value").cloned();
                            let show = if v.is_some() {
                                state.value == v
                            } else { open };
                            n.attrs.insert("data-state".into(),
                                serde_json::json!(if show { "open" } else { "closed" }));
                            // Height animation spec for the motion
                            // layer: 0 <-> measured content height
                            // (--collapsible-panel-height), duration/
                            // easing from the node's transition style
                            // or the primitive default.
                            let transition = n.style.transition.clone()
                                .unwrap_or_else(||
                                    "height 200ms ease".to_string());
                            if n.style.transition.is_none() {
                                n.style.transition = Some(transition.clone());
                            }
                            if n.style.overflow.is_none() {
                                n.style.overflow = Some("hidden".into());
                            }
                            n.attrs.insert("height-animation".into(),
                                serde_json::json!({
                                    "property": "height",
                                    "from": 0,
                                    "to": "var(--collapsible-panel-height)",
                                    "transition": transition,
                                    "state": if show { "open" } else { "closed" },
                                }));
                            if !show { n.children.clear(); }
                        }
                    }
                    "Item" | "CheckboxItem" | "RadioItem" => {
                        if pkg == "cmdk" {
                            let hay = n.attrs.get("value")
                                .and_then(|v| v.as_str()).map(|s| s.to_string())
                                .unwrap_or_else(|| text_of(n));
                            if !state.filter.is_empty()
                                && !hay.to_lowercase()
                                    .contains(&state.filter.to_lowercase()) {
                                n.children.clear();
                                n.attrs.insert("data-hidden".into(),
                                    serde_json::json!(true));
                            }
                        }
                        let v = n.attrs.get("value").cloned();
                        if state.value.is_some() && state.value == v {
                            n.attrs.insert("data-selected".into(),
                                serde_json::json!(true));
                            n.attrs.insert("aria-selected".into(),
                                serde_json::json!(true));
                        }
                        let disabled = attr_bool(n, "disabled")
                            .unwrap_or(false);
                        if disabled {
                            n.attrs.insert("aria-disabled".into(),
                                serde_json::json!(true));
                        }
                        // Roving highlight registration.
                        let idx = stack.last().map(|c| c.items).unwrap_or(0);
                        if let Some(c) = stack.last_mut() { c.items += 1; }
                        {
                            let mut states = COMPOUND_STATES.lock().unwrap();
                            let st = states.entry(root_key.clone())
                                .or_default();
                            while st.items.len() <= idx {
                                st.items.push(CompoundItem::default());
                            }
                            st.items[idx] = CompoundItem {
                                value: v.clone(),
                                text: n.attrs.get("textValue")
                                    .and_then(|t| t.as_str())
                                    .map(String::from)
                                    .unwrap_or_else(|| text_of(n)),
                                disabled,
                                member: member.clone(),
                                chain: chain.clone(),
                            };
                            if st.highlight.is_none() && open {
                                st.highlight = st.items.iter()
                                    .position(|it| !it.disabled
                                        && st.value.is_some()
                                        && it.value == st.value)
                                    .or_else(|| st.items.iter()
                                        .position(|it| !it.disabled));
                            }
                        }
                        let highlighted = COMPOUND_STATES.lock().unwrap()
                            .get(&root_key)
                            .and_then(|st| st.highlight) == Some(idx);
                        n.attrs.insert("data-highlighted".into(),
                            serde_json::json!(highlighted));
                        n.attrs.insert("tab_index".into(),
                            serde_json::json!(if highlighted { 0 } else { -1 }));
                        if member == "CheckboxItem" {
                            press(n, "check", None);
                        } else {
                            press(n, "select", v);
                        }
                    }
                    "List" | "Group" if pkg == "cmdk"
                        || pkg.ends_with("menu")
                        || pkg.ends_with("select")
                        || pkg.ends_with("combobox")
                        || pkg.ends_with("autocomplete") => {
                        n.attrs.insert("role".into(),
                            serde_json::json!("listbox"));
                        container_keys(n, &root_key,
                            state.orientation == "horizontal");
                    }
                    "Input" if pkg == "cmdk" => {
                        n.attrs.insert("data-filter".into(),
                            serde_json::json!(state.filter));
                    }
                    "Empty" if pkg == "cmdk" => {
                        if state.filter.is_empty() { n.children.clear(); }
                    }
                    "Thumb" => {
                        if pkg.ends_with("slider") {
                            if let Some((min, max, _)) = state.slider {
                                let cur = state.value.as_ref()
                                    .and_then(|v| v.as_f64())
                                    .unwrap_or(min);
                                let pct = if max > min {
                                    (cur - min) / (max - min) * 100.0
                                } else { 0.0 };
                                n.attrs.insert("data-value".into(),
                                    serde_json::json!(cur));
                                n.attrs.insert("aria-valuenow".into(),
                                    serde_json::json!(cur));
                                n.attrs.insert("aria-valuemin".into(),
                                    serde_json::json!(min));
                                n.attrs.insert("aria-valuemax".into(),
                                    serde_json::json!(max));
                                n.style.extra.insert(
                                    "left".into(), format!("{}%", pct));
                                let id = compound_register(CompoundAction {
                                    root: root_key.clone(),
                                    kind: "slider-drag", value: None,
                                    chain: Vec::new(),
                                });
                                n.attrs.insert("data-drag-handler".into(),
                                    serde_json::json!(id));
                            }
                        } else if pkg.ends_with("scroll-area") {
                            let frac = state.scroll_fraction
                                .unwrap_or_else(|| {
                                    let top = attr_num(n, "scrollTop")
                                        .unwrap_or(0.0);
                                    let max = attr_num(n, "scrollHeight")
                                        .unwrap_or(0.0)
                                        - attr_num(n, "clientHeight")
                                            .unwrap_or(0.0);
                                    if max > 0.0 { top / max } else { 0.0 }
                                });
                            let size_pct = {
                                let sh = attr_num(n, "scrollHeight")
                                    .unwrap_or(0.0);
                                let ch = attr_num(n, "clientHeight")
                                    .unwrap_or(0.0);
                                if sh > 0.0 { ch / sh * 100.0 }
                                else { 100.0 }
                            };
                            n.attrs.insert("data-scroll-fraction".into(),
                                serde_json::json!(frac));
                            n.style.extra.insert("height".into(),
                                format!("{}%", size_pct));
                            n.style.extra.insert("top".into(),
                                format!("{}%", frac * (100.0 - size_pct)));
                            let id = compound_register(CompoundAction {
                                root: root_key.clone(),
                                kind: "scroll-drag", value: None,
                                chain: Vec::new(),
                            });
                            n.attrs.insert("data-drag-handler".into(),
                                serde_json::json!(id));
                        }
                    }
                    "Track" if pkg.ends_with("slider") => {
                        if let Some((min, max, _)) = state.slider {
                            let cur = state.value.as_ref()
                                .and_then(|v| v.as_f64()).unwrap_or(min);
                            let pct = if max > min {
                                (cur - min) / (max - min) * 100.0
                            } else { 0.0 };
                            n.attrs.insert("data-fill".into(),
                                serde_json::json!(pct));
                            for c in n.children.iter_mut() {
                                c.style.extra.insert("width".into(),
                                    format!("{}%", pct));
                            }
                        }
                        let id = compound_register(CompoundAction {
                            root: root_key.clone(), kind: "slider-drag",
                            value: None, chain: Vec::new(),
                        });
                        n.attrs.insert("data-drag-handler".into(),
                            serde_json::json!(id));
                    }
                    "Scrollbar" => {
                        let frac = state.scroll_fraction.unwrap_or(0.0);
                        n.attrs.insert("data-scroll-fraction".into(),
                            serde_json::json!(frac));
                        n.attrs.insert("data-orientation".into(),
                            serde_json::json!(n.attr_str("orientation")
                                .unwrap_or("vertical")));
                        let id = compound_register(CompoundAction {
                            root: root_key.clone(), kind: "scroll-drag",
                            value: None, chain: Vec::new(),
                        });
                        n.attrs.insert("data-drag-handler".into(),
                            serde_json::json!(id));
                    }
                    "Handle" | "PanelResizeHandle" => {
                        if pkg.contains("resizable") {
                            let boundary = stack.last()
                                .map(|c| c.panels.saturating_sub(1))
                                .unwrap_or(0);
                            n.attrs.insert("role".into(),
                                serde_json::json!("separator"));
                            let now: f64 = state.layout[..=boundary
                                .min(state.layout.len().saturating_sub(1))]
                                .iter().sum();
                            n.attrs.insert("aria-valuenow".into(),
                                serde_json::json!(now));
                            let id = compound_register(CompoundAction {
                                root: root_key.clone(),
                                kind: "resize-drag",
                                value: Some(serde_json::json!(boundary)),
                                chain: Vec::new(),
                            });
                            n.attrs.insert("data-drag-handler".into(),
                                serde_json::json!(id));
                            let horizontal = state.orientation
                                != "vertical";
                            let (next, prev) = if horizontal {
                                ("ArrowRight", "ArrowLeft")
                            } else {
                                ("ArrowDown", "ArrowUp")
                            };
                            for (k, d) in [(next, 1.0), (prev, -1.0),
                                           ("PageUp", 10.0),
                                           ("PageDown", -10.0)] {
                                key_handler(n, &root_key, k, "resize",
                                    Some(serde_json::json!({
                                        "boundary": boundary,
                                        "delta": d })));
                            }
                            key_handler(n, &root_key, "Home", "resize",
                                Some(serde_json::json!({
                                    "boundary": boundary,
                                    "delta": -100.0 })));
                            key_handler(n, &root_key, "End", "resize",
                                Some(serde_json::json!({
                                    "boundary": boundary,
                                    "delta": 100.0 })));
                        } else {
                            // xyflow connection handle: position/type
                            // spec is the whole node semantics; the
                            // drag connection itself is the embed
                            // surface's (named in host-embed).
                            n.attrs.insert("data-handle".into(),
                                serde_json::json!({
                                    "position": n.attr_str("position")
                                        .unwrap_or("bottom"),
                                    "type": n.attr_str("type")
                                        .unwrap_or("source"),
                                    "id": n.attr_str("id"),
                                }));
                        }
                    }
                    "DragOverlay" => {
                        let active = state.dnd_active.is_some();
                        n.attrs.insert("data-dragging".into(),
                            serde_json::json!(active));
                        if !active { n.children.clear(); }
                    }
                    "Content" if pkg.ends_with("toast") => {
                        let id = compound_register(CompoundAction {
                            root: root_key.clone(), kind: "toast-swipe",
                            value: None, chain: Vec::new(),
                        });
                        n.attrs.insert("data-swipe-handler".into(),
                            serde_json::json!(id));
                        n.attrs.insert("data-swipe-direction".into(),
                            serde_json::json!(n.attr_str("swipeDirection")
                                .unwrap_or("right")));
                        if !open { n.children.clear(); }
                    }
                    "Viewport" if pkg.ends_with("scroll-area") => {
                        let frac = state.scroll_fraction.unwrap_or(0.0);
                        n.attrs.insert("data-scroll-fraction".into(),
                            serde_json::json!(frac));
                        if n.style.overflow.is_none() {
                            n.style.overflow = Some("auto".into());
                        }
                    }
                    "Error" => {
                        // Form field error: visible when the field
                        // name is in the ancestor form's invalid set.
                        let name = n.attr_str("name")
                            .map(String::from)
                            .unwrap_or_default();
                        let invalid = stack.iter().any(|c| {
                            COMPOUND_STATES.lock().unwrap().get(&c.key)
                                .is_some_and(|st| st.form_invalid
                                    .contains(&name))
                        });
                        n.attrs.insert("data-invalid".into(),
                            serde_json::json!(invalid));
                        if !invalid { n.children.clear(); }
                    }
                    _ if member.ends_with("Item") => {
                        let v = n.attrs.get("value").cloned();
                        press(n, "select", v);
                    }
                    _ => {}
                }
            }
            // Checked roots (checkbox/switch/radio): press toggles.
            if is_root(pkg, member)
                && ["checkbox", "switch", "radio"].iter()
                    .any(|p| pkg.ends_with(p)) {
                let chain: Vec<String> = n.handlers.iter()
                    .filter(|h| h.event == "click" || h.event == "press")
                    .map(|h| h.name.clone()).collect();
                let id = compound_register(CompoundAction {
                    root: key.clone(), kind: "check", value: None, chain,
                });
                n.handlers.retain(|h| h.event != "click" && h.event != "press");
                n.handlers.insert(0, crate::Handler {
                    event: "press".into(), name: id,
                });
            }
        }
        // Form field collection + submit wiring, and toolbar roving
        // tab_index: plain descendants of the relevant root.
        if let Some(ctx) = stack.last() {
            let (root_key, root_pkg) = (ctx.key.clone(), ctx.pkg.clone());
            let is_form = root_pkg.ends_with("form");
            let roving_root = ["toolbar", "menubar", "navigation-menu"]
                .iter().any(|p| root_pkg.ends_with(p));
            if is_form && n.kind == crate::Kind::Input {
                let field = FormField {
                    name: n.attr_str("name").map(String::from)
                        .unwrap_or_default(),
                    value: n.attrs.get("value")
                        .and_then(|v| v.as_str()).map(String::from)
                        .unwrap_or_default(),
                    required: attr_bool(n, "required").unwrap_or(false),
                    kind: n.attr_str("type").unwrap_or("text").into(),
                    min: attr_num(n, "min"),
                    max: attr_num(n, "max"),
                    min_length: attr_num(n, "minLength")
                        .map(|v| v as usize),
                    max_length: attr_num(n, "maxLength")
                        .map(|v| v as usize),
                    pattern: n.attr_str("pattern").map(String::from),
                    checked: attr_bool(n, "checked").unwrap_or(false),
                };
                let invalid = COMPOUND_STATES.lock().unwrap()
                    .get(&root_key)
                    .is_some_and(|st| st.form_invalid
                        .contains(&field.name));
                if invalid {
                    n.attrs.insert("aria-invalid".into(),
                        serde_json::json!(true));
                    n.attrs.insert("data-invalid".into(),
                        serde_json::json!(true));
                }
                let mut states = COMPOUND_STATES.lock().unwrap();
                let st = states.entry(root_key.clone()).or_default();
                if !field.name.is_empty()
                    && !st.form_fields.iter().any(|f| f.name == field.name) {
                    st.form_fields.push(field);
                }
            }
            if is_form && n.kind == crate::Kind::Button
                && n.attr_str("type") == Some("submit") {
                let chain: Vec<String> = n.handlers.iter()
                    .filter(|h| h.event == "click" || h.event == "press")
                    .map(|h| h.name.clone()).collect();
                let id = compound_register(CompoundAction {
                    root: root_key.clone(), kind: "submit",
                    value: None, chain,
                });
                n.handlers.retain(|h|
                    h.event != "click" && h.event != "press");
                n.handlers.insert(0, crate::Handler {
                    event: "press".into(), name: id,
                });
            }
            if roving_root && n.is_focusable()
                && pm.as_ref().is_none_or(|(_, m)| m != "Root") {
                let idx = stack.last().map(|c| c.focusables).unwrap_or(0);
                if let Some(c) = stack.last_mut() { c.focusables += 1; }
                let focus = COMPOUND_STATES.lock().unwrap()
                    .get(&root_key)
                    .and_then(|st| st.focus_index).unwrap_or(0);
                n.attrs.insert("tab_index".into(),
                    serde_json::json!(if idx == focus { 0 } else { -1 }));
                n.attrs.insert("data-focused".into(),
                    serde_json::json!(idx == focus));
                let mut states = COMPOUND_STATES.lock().unwrap();
                let st = states.entry(root_key.clone()).or_default();
                st.focusables = idx + 1;
            }
        }
        // Focus-trap focusable counting inside an open modal popup:
        // autofocus the first, data-focused marks the trap position.
        let parent_pm = pm.clone();
        for (i, c) in n.children.iter_mut().enumerate() {
            path.push(i);
            walk(c, path, stack, portals,
                parent_pm.as_ref().map(|(p, m)| (p.as_str(), m.as_str())),
                i);
            path.pop();
        }
        if pushed {
            // Resizable layout normalization: unspecified panels
            // split the remainder equally; percents sum to 100.
            if let Some(ctx) = stack.last() {
                if ctx.pkg.contains("resizable") {
                    let mut states = COMPOUND_STATES.lock().unwrap();
                    if let Some(st) = states.get_mut(&ctx.key) {
                        let specified: f64 = st.layout.iter().sum();
                        let zeros = st.layout.iter()
                            .filter(|v| **v == 0.0).count();
                        if zeros > 0 {
                            let each = (100.0 - specified)
                                / zeros as f64;
                            for v in st.layout.iter_mut() {
                                if *v == 0.0 { *v = each; }
                            }
                        }
                        let total: f64 = st.layout.iter().sum();
                        if total > 0.0 && (total - 100.0).abs() > 0.01 {
                            for v in st.layout.iter_mut() {
                                *v = *v / total * 100.0;
                            }
                        }
                    }
                    let layout = states.get(&ctx.key)
                        .map(|st| st.layout.clone()).unwrap_or_default();
                    drop(states);
                    fn assign(n: &mut Node, layout: &[f64]) {
                        if let Some(idx) = n.attrs.get("data-panel-index")
                            .and_then(|v| v.as_u64()) {
                            if let Some(pct) = layout.get(idx as usize) {
                                n.attrs.insert("data-size".into(),
                                    serde_json::json!(pct));
                                n.style.extra.insert("flex-basis".into(),
                                    format!("{}%", pct));
                                n.style.flex_grow = Some(0.0);
                                n.style.flex_shrink = Some(0.0);
                            }
                        }
                        for c in n.children.iter_mut() {
                            assign(c, layout);
                        }
                    }
                    assign(n, &layout);
                }
            }
            stack.pop();
        }
    }
    // Second pass: modal autofocus (first focusable in the trap).
    fn finish(n: &mut Node, in_trap: bool, autofocused: &mut bool) {
        let trap = in_trap || n.attrs.get("data-focus-trap")
            .and_then(|v| v.as_bool()).unwrap_or(false);
        if trap && n.is_focusable() && !*autofocused {
            n.attrs.insert("data-autofocus".into(),
                serde_json::json!(true));
            *autofocused = true;
        }
        for c in n.children.iter_mut() {
            finish(c, trap, autofocused);
        }
    }
    let mut portals = Vec::new();
    walk(root, &mut Vec::new(), &mut Vec::new(), &mut portals, None, 0);
    root.children.extend(portals);
    finish(root, false, &mut false);
}

#[cfg(test)]
mod compound_tests {
    use super::*;
    use crate::{Handler, Kind};
    fn node(pkg: &str, member: &str, kind: Kind) -> Node {
        let mut n = Node::new(kind);
        n.attrs.insert("package".into(), serde_json::json!(pkg));
        n.attrs.insert("member".into(), serde_json::json!(member));
        n
    }
    #[test]
    fn dialog_toggle_gates_popup_and_chains_openchange() {
        let mut root = node("@base-ui/react/dialog", "Root", Kind::Fragment);
        root.handlers.push(Handler { event: "openchange".into(),
            name: "on_open".into() });
        let trigger = node("@base-ui/react/dialog", "Trigger", Kind::Button);
        let mut popup = node("@base-ui/react/dialog", "Popup", Kind::Overlay);
        popup.children.push(Node::text("hi"));
        root.children = vec![trigger, popup];
        let mut tree = root.clone();
        compound_tree(&mut tree);
        assert!(tree.children[1].children.is_empty(), "closed popup gated");
        let press = tree.children[0].handlers[0].name.clone();
        let chained = compound_apply(&press);
        assert_eq!(chained, vec![("on_open".to_string(), serde_json::json!(true))]);
        let mut tree2 = root;
        compound_tree(&mut tree2);
        assert_eq!(tree2.children[1].children.len(), 1, "open popup shows");
    }
    #[test]
    fn select_item_sets_value_and_closes() {
        let mut root = node("@base-ui/react/select", "Root", Kind::Fragment);
        root.attrs.insert("defaultOpen".into(), serde_json::json!(true));
        root.handlers.push(Handler { event: "valuechange".into(),
            name: "on_val".into() });
        let mut item = node("@base-ui/react/select", "Item", Kind::Button);
        item.attrs.insert("value".into(), serde_json::json!("b"));
        root.children = vec![item];
        compound_tree(&mut root);
        let press = root.children[0].handlers[0].name.clone();
        let chained = compound_apply(&press);
        assert!(chained.contains(&("on_val".to_string(), serde_json::json!("b"))));
    }
    fn key_id(n: &Node, key: &str) -> String {
        n.handlers.iter()
            .find(|h| h.event == format!("keydown:{}", key))
            .unwrap_or_else(|| panic!("no keydown:{} handler", key))
            .name.clone()
    }
    fn item(pkg: &str, value: &str, text: &str) -> Node {
        let mut it = node(pkg, "Item", Kind::Button);
        it.attrs.insert("value".into(), serde_json::json!(value));
        it.children.push(Node::text(text));
        it
    }
    #[test]
    fn menu_roving_typeahead_activate_dismiss() {
        let pkg = "@t1/menu";
        let build = || {
            let mut root = node(pkg, "Root", Kind::Fragment);
            root.attrs.insert("defaultOpen".into(), serde_json::json!(true));
            root.handlers.push(Handler { event: "valuechange".into(),
                name: "on_val".into() });
            root.handlers.push(Handler { event: "openchange".into(),
                name: "on_open".into() });
            let mut popup = node(pkg, "Popup", Kind::Overlay);
            popup.attrs.insert("positioning".into(), serde_json::json!({
                "side": "bottom", "align": "start", "sideOffset": 4 }));
            popup.children = vec![item(pkg, "apple", "Apple"),
                item(pkg, "banana", "Banana"), item(pkg, "berry", "Berry")];
            root.children = vec![popup];
            root
        };
        let mut tree = build();
        compound_tree(&mut tree);
        let popup = &tree.children[0];
        assert_eq!(popup.attr_str("data-side"), Some("bottom"));
        assert_eq!(popup.attr_str("data-align"), Some("start"));
        assert_eq!(popup.attrs["placement"]["sideOffset"]
            .as_f64(), Some(4.0));
        assert_eq!(popup.style.extra["transform-origin"], "top left");
        // First item highlighted, roving tab_index.
        assert_eq!(popup.children[0].attrs["data-highlighted"],
            serde_json::json!(true));
        assert_eq!(popup.children[1].attrs["tab_index"],
            serde_json::json!(-1));
        // ArrowDown moves highlight; typeahead "b" then "e" -> Berry.
        compound_apply(&key_id(popup, "ArrowDown"));
        compound_apply(&key_id(popup, "b"));
        compound_apply(&key_id(popup, "e"));
        let mut tree2 = build();
        compound_tree(&mut tree2);
        let popup2 = &tree2.children[0];
        assert_eq!(popup2.children[2].attrs["data-highlighted"],
            serde_json::json!(true), "typeahead be -> Berry");
        // Enter activates highlighted: value + close chains.
        let chained = compound_apply(&key_id(popup2, "Enter"));
        assert!(chained.contains(
            &("on_val".to_string(), serde_json::json!("berry"))));
        assert!(chained.contains(
            &("on_open".to_string(), serde_json::json!(false))));
        // Escape dismisses.
        let mut tree3 = build();
        compound_tree(&mut tree3);
        compound_apply(&key_id(&tree3.children[0], "Escape"));
        let mut tree4 = build();
        compound_tree(&mut tree4);
        assert!(tree4.children[0].children.is_empty(),
            "dismissed popup gated");
    }
    #[test]
    fn placement_flip_and_shift() {
        // Anchor near viewport bottom: bottom placement flips to top.
        let (x, y, side, _) = resolve_placement(
            (100.0, 760.0, 80.0, 24.0), (200.0, 150.0),
            (1280.0, 800.0), "bottom", "center", 4.0, 0.0, 8.0);
        assert_eq!(side, "top");
        assert_eq!(y, 760.0 - 150.0 - 4.0);
        assert_eq!(x, 100.0 + 40.0 - 100.0);
        // Anchor at left edge: shift clamps into padding.
        let (x, _, side, _) = resolve_placement(
            (0.0, 100.0, 40.0, 24.0), (200.0, 100.0),
            (1280.0, 800.0), "bottom", "center", 4.0, 0.0, 8.0);
        assert_eq!(side, "bottom");
        assert_eq!(x, 8.0);
    }
    #[test]
    fn dialog_focus_trap_and_autofocus() {
        let pkg = "@t2/dialog";
        let mut root = node(pkg, "Root", Kind::Fragment);
        root.attrs.insert("defaultOpen".into(), serde_json::json!(true));
        let mut popup = node(pkg, "Popup", Kind::Overlay);
        let mut ok = Node::new(Kind::Button);
        ok.children.push(Node::text("OK"));
        popup.children = vec![ok];
        root.children = vec![popup];
        compound_tree(&mut root);
        let popup = &root.children[0];
        assert_eq!(popup.attrs["data-focus-trap"], serde_json::json!(true));
        assert_eq!(popup.attrs["aria-modal"], serde_json::json!(true));
        assert_eq!(popup.children[0].attrs["data-autofocus"],
            serde_json::json!(true));
        assert!(popup.attrs.contains_key("data-dismiss-outside"));
    }
    #[test]
    fn slider_thumb_track_step_and_drag() {
        let pkg = "@t3/slider";
        let build = || {
            let mut root = node(pkg, "Root", Kind::Box);
            root.attrs.insert("min".into(), serde_json::json!(0));
            root.attrs.insert("max".into(), serde_json::json!(10));
            root.attrs.insert("step".into(), serde_json::json!(2));
            root.attrs.insert("defaultValue".into(), serde_json::json!(4));
            root.handlers.push(Handler { event: "valuechange".into(),
                name: "on_val".into() });
            let mut track = node(pkg, "Track", Kind::Box);
            track.children = vec![node(pkg, "Indicator", Kind::Box)];
            let thumb = node(pkg, "Thumb", Kind::Box);
            root.children = vec![track, thumb];
            root
        };
        let mut tree = build();
        compound_tree(&mut tree);
        assert_eq!(tree.children[0].attrs["data-fill"],
            serde_json::json!(40.0));
        assert_eq!(tree.children[0].children[0].style.extra["width"],
            "40%");
        assert_eq!(tree.children[1].style.extra["left"], "40%");
        assert_eq!(tree.children[1].attrs["aria-valuenow"],
            serde_json::json!(4.0));
        // ArrowRight steps by 2; drag to 90% snaps to 10 (step 2).
        let chained = compound_apply(&key_id(&tree, "ArrowRight"));
        assert!(chained.contains(
            &("on_val".to_string(), serde_json::json!(6.0))));
        let drag = tree.children[1].attr_str("data-drag-handler")
            .unwrap().to_string();
        let chained = compound_drag(&drag, 0.9);
        assert!(chained.contains(
            &("on_val".to_string(), serde_json::json!(10.0))));
        assert_eq!(slider_value_at(0.35, 0.0, 10.0, 2.0), 4.0);
    }
    #[test]
    fn resizable_layout_handle_resize_constraints() {
        let pkg = "react-resizable-panels";
        let build = || {
            let mut root = node(pkg, "PanelGroup", Kind::Box);
            root.handlers.push(Handler { event: "layout".into(),
                name: "on_layout".into() });
            let mut a = node(pkg, "Panel", Kind::Box);
            a.attrs.insert("defaultSize".into(), serde_json::json!(30));
            a.attrs.insert("minSize".into(), serde_json::json!(20));
            let handle = node(pkg, "PanelResizeHandle", Kind::Box);
            let b = node(pkg, "Panel", Kind::Box);
            root.children = vec![a, handle, b];
            root
        };
        let mut tree = build();
        compound_tree(&mut tree);
        assert_eq!(tree.children[0].attrs["data-size"],
            serde_json::json!(30.0));
        assert_eq!(tree.children[2].attrs["data-size"],
            serde_json::json!(70.0));
        assert_eq!(tree.children[0].style.extra["flex-basis"], "30%");
        assert_eq!(tree.children[1].attrs["aria-valuenow"],
            serde_json::json!(30.0));
        // ArrowRight +1, then drag boundary to 10% clamps at min 20.
        let chained = compound_apply(
            &key_id(&tree.children[1], "ArrowRight"));
        assert!(chained.iter().any(|(h, _)| h == "on_layout"));
        let drag = tree.children[1].attr_str("data-drag-handler")
            .unwrap().to_string();
        compound_drag(&drag, 0.10);
        let mut tree2 = build();
        compound_tree(&mut tree2);
        assert_eq!(tree2.children[0].attrs["data-size"],
            serde_json::json!(20.0), "minSize constraint");
        assert_eq!(tree2.children[2].attrs["data-size"],
            serde_json::json!(80.0));
    }
    #[test]
    fn toast_timer_swipe_stacking() {
        let pkg = "@t4/toast";
        let build = |timeout: f64| {
            let mut viewport = node(pkg, "Viewport", Kind::Box);
            let mut root = node(pkg, "Root", Kind::Box);
            root.attrs.insert("timeout".into(),
                serde_json::json!(timeout));
            root.handlers.push(Handler { event: "openchange".into(),
                name: "toast_open".into() });
            let mut content = node(pkg, "Content", Kind::Box);
            content.children.push(Node::text("saved"));
            root.children = vec![content];
            viewport.children = vec![root];
            viewport
        };
        let mut tree = build(60000.0);
        compound_tree(&mut tree);
        let root = &tree.children[0];
        assert_eq!(root.attrs["data-index"], serde_json::json!(0));
        let content = &root.children[0];
        assert_eq!(content.children.len(), 1);
        let swipe = content.attr_str("data-swipe-handler")
            .unwrap().to_string();
        // Below threshold: stays. Above: dismisses.
        assert!(compound_drag(&swipe, 20.0).is_empty());
        let chained = compound_drag(&swipe, 80.0);
        assert!(chained.contains(
            &("toast_open".to_string(), serde_json::json!(false))));
        // Timer expiry on a fresh toast root (different path).
        let mut wrap = Node::new(Kind::Box);
        wrap.children = vec![Node::new(Kind::Box), build(1.0)];
        compound_tree(&mut wrap);
        std::thread::sleep(std::time::Duration::from_millis(10));
        let mut wrap2 = Node::new(Kind::Box);
        wrap2.children = vec![Node::new(Kind::Box), build(1.0)];
        compound_tree(&mut wrap2);
        assert!(wrap2.children[1].children[0].children[0]
            .children.is_empty(), "expired toast content gated");
        assert!(compound_expired().iter()
            .any(|(h, _)| h == "toast_open"));
    }
    #[test]
    fn form_validation_and_submit() {
        let pkg = "@t5/form";
        let build = |email: &str| {
            let mut root = node(pkg, "Root", Kind::Box);
            root.handlers.push(Handler { event: "submit".into(),
                name: "on_submit".into() });
            let mut input = Node::new(Kind::Input);
            input.attrs.insert("name".into(), serde_json::json!("email"));
            input.attrs.insert("type".into(), serde_json::json!("email"));
            input.attrs.insert("required".into(), serde_json::json!(true));
            input.attrs.insert("value".into(), serde_json::json!(email));
            let mut code = Node::new(Kind::Input);
            code.attrs.insert("name".into(), serde_json::json!("code"));
            code.attrs.insert("pattern".into(),
                serde_json::json!("[0-9]{3}"));
            code.attrs.insert("value".into(), serde_json::json!("12a"));
            let mut submit = Node::new(Kind::Button);
            submit.attrs.insert("type".into(),
                serde_json::json!("submit"));
            root.children = vec![input, code, submit];
            root
        };
        let mut tree = build("not-an-email");
        compound_tree(&mut tree);
        let press = tree.children[2].handlers[0].name.clone();
        let chained = compound_apply(&press);
        assert!(!chained.iter().any(|(h, _)| h == "on_submit"),
            "invalid form does not submit");
        let mut tree2 = build("a@b.co");
        compound_tree(&mut tree2);
        assert_eq!(tree2.children[1].attrs["aria-invalid"],
            serde_json::json!(true), "pattern mismatch marked");
        // Fix the pattern field value in state via a valid rebuild at
        // a different path.
        let mut wrap = Node::new(Kind::Box);
        let mut form = build("a@b.co");
        form.children[1].attrs.insert("value".into(),
            serde_json::json!("123"));
        wrap.children = vec![Node::new(Kind::Box), form];
        compound_tree(&mut wrap);
        let press = wrap.children[1].children[2].handlers[0]
            .name.clone();
        let chained = compound_apply(&press);
        assert!(chained.iter().any(|(h, v)| h == "on_submit"
            && v["email"] == serde_json::json!("a@b.co")));
    }
    #[test]
    fn pattern_groups_alternation_quantifiers() {
        assert!(pattern_matches("(ab|cd)+", "abcdab"));
        assert!(!pattern_matches("(ab|cd)+", "abx"));
        assert!(pattern_matches("[A-Z][a-z]{2,}", "Hello"));
        assert!(!pattern_matches("[A-Z][a-z]{2,}", "Hi"));
        assert!(pattern_matches("\\d{3}-\\d{4}", "555-1234"));
        assert!(!pattern_matches("\\d{3}-\\d{4}", "55-1234"));
    }
    #[test]
    fn panel_height_animation_spec() {
        let pkg = "@t6/collapsible";
        let mut root = node(pkg, "Root", Kind::Fragment);
        root.attrs.insert("defaultOpen".into(), serde_json::json!(true));
        let mut panel = node(pkg, "Panel", Kind::Box);
        panel.children.push(Node::text("body"));
        root.children = vec![panel];
        compound_tree(&mut root);
        let panel = &root.children[0];
        assert_eq!(panel.attrs["height-animation"]["property"],
            serde_json::json!("height"));
        assert_eq!(panel.style.overflow.as_deref(), Some("hidden"));
        assert!(panel.style.transition.as_deref()
            .unwrap().contains("height"));
    }
    #[test]
    fn toolbar_roving_focus() {
        let pkg = "@t7/toolbar";
        let build = || {
            let mut root = node(pkg, "Root", Kind::Box);
            root.children = (0..3).map(|_| {
                let mut b = Node::new(Kind::Button);
                b.children.push(Node::text("x"));
                b
            }).collect();
            root
        };
        let mut tree = build();
        compound_tree(&mut tree);
        assert_eq!(tree.children[0].attrs["tab_index"],
            serde_json::json!(0));
        assert_eq!(tree.children[1].attrs["tab_index"],
            serde_json::json!(-1));
        compound_apply(&key_id(&tree, "ArrowRight"));
        let mut tree2 = build();
        compound_tree(&mut tree2);
        assert_eq!(tree2.children[1].attrs["data-focused"],
            serde_json::json!(true));
        assert_eq!(tree2.children[1].attrs["tab_index"],
            serde_json::json!(0));
    }
}

/// Embed surface content: the real content an Embed node carries in
/// its props (monaco value, tiptap doc, xterm buffer, xyflow
/// nodes/edges), expanded to a plain node tree both surfaces render
/// instead of a placeholder badge. None = no content props carried;
/// the surface placeholder + named loss stays. Editor interaction
/// chrome (cursor, selection, syntax services, canvas pan/zoom
/// gestures) is the remaining surface obligation, named in the
/// conversion loss; content rendering is not.
pub fn embed_content(n: &Node) -> Option<Node> {
    if n.kind != crate::Kind::Embed {
        return None;
    }
    let kind = n.embed_kind().to_string();
    let member = n.attr_str("member").unwrap_or("").to_string();
    let mut root = Node::new(crate::Kind::Box);
    root.key = n.key.clone();
    root.style = n.style.clone();
    root.attrs = n.attrs.clone();
    root.handlers = n.handlers.clone();
    root.attrs.insert("data-embed-content".into(),
        serde_json::json!(kind));
    let lines_box = |lines: &[String]| -> Vec<Node> {
        lines.iter().map(|l| Node::text(l.clone())).collect()
    };
    let text_lines = |v: &serde_json::Value| -> Option<Vec<String>> {
        v.as_str().map(|s| s.lines().map(String::from).collect())
    };
    match (kind.as_str(), member.as_str()) {
        (_, "Background") => {
            root.attrs.insert("data-embed-background".into(),
                serde_json::json!({
                    "variant": n.attr_str("variant").unwrap_or("dots"),
                    "gap": n.attrs.get("gap").cloned()
                        .unwrap_or(serde_json::json!(20)),
                    "color": n.attr_str("color"),
                }));
            Some(root)
        }
        (_, "Controls") => {
            root.kind = crate::Kind::Row;
            for (label, event) in [("zoom-in", "zoomin"),
                ("zoom-out", "zoomout"), ("fit-view", "fitview"),
                ("lock", "interactivechange")] {
                let mut b = Node::new(crate::Kind::Button);
                b.attrs.insert("aria-label".into(),
                    serde_json::json!(label));
                b.children.push(Node::text(label));
                if let Some(h) = n.handlers.iter()
                    .find(|h| h.event == event) {
                    b.handlers.push(crate::Handler {
                        event: "press".into(), name: h.name.clone(),
                    });
                }
                root.children.push(b);
            }
            Some(root)
        }
        (_, "MiniMap") => {
            let nodes = n.attrs.get("nodes")
                .and_then(|v| v.as_array()).cloned()
                .unwrap_or_default();
            root.attrs.insert("data-minimap".into(),
                serde_json::json!({ "nodes": nodes.len() }));
            for nd in &nodes {
                let mut b = Node::new(crate::Kind::Box);
                if let Some(pos) = nd.get("position") {
                    b.style.extra.insert("left".into(), format!("{}px",
                        pos.get("x").and_then(|v| v.as_f64())
                            .unwrap_or(0.0)));
                    b.style.extra.insert("top".into(), format!("{}px",
                        pos.get("y").and_then(|v| v.as_f64())
                            .unwrap_or(0.0)));
                }
                root.children.push(b);
            }
            Some(root)
        }
        (_, "Panel") | (_, "NodeToolbar") | (_, "BubbleMenu")
        | (_, "FloatingMenu") => {
            root.children = n.children.clone();
            Some(root)
        }
        (_, "Handle") => {
            root.attrs.insert("data-handle".into(), serde_json::json!({
                "position": n.attr_str("position").unwrap_or("bottom"),
                "type": n.attr_str("type").unwrap_or("source"),
                "id": n.attr_str("id"),
            }));
            Some(root)
        }
        (_, "NodeResizer") | (_, "NodeResizeControl") => {
            root.attrs.insert("data-resizer".into(), serde_json::json!({
                "minWidth": n.attrs.get("minWidth").cloned(),
                "minHeight": n.attrs.get("minHeight").cloned(),
                "keepAspectRatio": n.attrs.get("keepAspectRatio")
                    .cloned().unwrap_or(serde_json::json!(false)),
            }));
            root.children = n.children.clone();
            Some(root)
        }
        ("xyflow", _) => {
            let nodes = n.attrs.get("nodes")
                .and_then(|v| v.as_array()).cloned();
            let edges = n.attrs.get("edges")
                .and_then(|v| v.as_array()).cloned();
            if nodes.is_none() && edges.is_none()
                && n.children.is_empty() {
                return None;
            }
            if let Some(nodes) = nodes {
                for nd in &nodes {
                    let mut b = Node::new(crate::Kind::Box);
                    if let Some(id) = nd.get("id") {
                        b.attrs.insert("data-node-id".into(), id.clone());
                    }
                    if let Some(pos) = nd.get("position") {
                        b.style.position = Some("absolute".into());
                        b.style.extra.insert("left".into(),
                            format!("{}px", pos.get("x")
                                .and_then(|v| v.as_f64()).unwrap_or(0.0)));
                        b.style.extra.insert("top".into(),
                            format!("{}px", pos.get("y")
                                .and_then(|v| v.as_f64()).unwrap_or(0.0)));
                    }
                    let label = nd.get("data")
                        .and_then(|d| d.get("label"))
                        .and_then(|v| v.as_str())
                        .or_else(|| nd.get("id")
                            .and_then(|v| v.as_str()))
                        .unwrap_or("");
                    b.children.push(Node::text(label));
                    root.children.push(b);
                }
            }
            if let Some(edges) = edges {
                for e in &edges {
                    let src = e.get("source").and_then(|v| v.as_str())
                        .unwrap_or("");
                    let dst = e.get("target").and_then(|v| v.as_str())
                        .unwrap_or("");
                    let label = e.get("label")
                        .and_then(|v| v.as_str()).unwrap_or("");
                    root.children.push(Node::text(if label.is_empty() {
                        format!("{} -> {}", src, dst)
                    } else {
                        format!("{} -> {} ({})", src, dst, label)
                    }));
                }
            }
            root.children.extend(n.children.clone());
            Some(root)
        }
        ("monaco", _) => {
            root.attrs.insert("data-language".into(),
                serde_json::json!(n.attr_str("language")
                    .or_else(|| n.attr_str("defaultLanguage"))
                    .unwrap_or("plaintext")));
            root.attrs.insert("data-editable".into(),
                serde_json::json!(!n.attrs.get("readOnly")
                    .and_then(|v| v.as_bool()).unwrap_or(false)));
            if member == "DiffEditor" {
                root.kind = crate::Kind::Row;
                for side in ["original", "modified"] {
                    let mut col = Node::new(crate::Kind::Col);
                    col.attrs.insert("data-diff-side".into(),
                        serde_json::json!(side));
                    if let Some(lines) = n.attrs.get(side)
                        .and_then(text_lines) {
                        col.children = lines_box(&lines);
                    }
                    root.children.push(col);
                }
                return Some(root);
            }
            let value = n.attrs.get("value")
                .or_else(|| n.attrs.get("defaultValue"))
                .and_then(text_lines)?;
            root.kind = crate::Kind::Col;
            root.children = lines_box(&value);
            Some(root)
        }
        ("tiptap", _) => {
            let content = n.attrs.get("content").cloned()
                .or_else(|| n.attrs.get("editor")
                    .and_then(|e| e.get("content").cloned()))
                .or_else(|| n.attrs.get("editor")
                    .and_then(|e| e.get("doc").cloned()));
            let lines = match &content {
                Some(serde_json::Value::String(html)) =>
                    Some(html_lines(html)),
                Some(doc @ serde_json::Value::Object(_)) =>
                    Some(doc_lines(doc)),
                _ => None,
            };
            match lines {
                Some(lines) => {
                    root.kind = crate::Kind::Col;
                    root.attrs.insert("data-editable".into(),
                        serde_json::json!(n.attrs.get("editable")
                            .and_then(|v| v.as_bool()).unwrap_or(true)));
                    root.children = lines_box(&lines);
                    Some(root)
                }
                None if !n.children.is_empty() => {
                    root.children = n.children.clone();
                    Some(root)
                }
                None => None,
            }
        }
        ("xterm", _) => {
            let buffer = n.attrs.get("buffer")
                .or_else(|| n.attrs.get("text"))
                .or_else(|| n.attrs.get("value"))
                .and_then(text_lines)?;
            root.kind = crate::Kind::Col;
            root.attrs.insert("data-editable".into(),
                serde_json::json!(true));
            root.children = lines_box(&buffer);
            Some(root)
        }
        _ => None,
    }
}

/// Plain-text lines of an embed's content, for text surfaces.
pub fn embed_text(n: &Node) -> Option<Vec<String>> {
    let content = embed_content(n)?;
    fn collect(n: &Node, out: &mut Vec<String>) {
        if let Some(t) = &n.text {
            out.push(t.clone());
        }
        for c in &n.children {
            collect(c, out);
        }
    }
    let mut out = Vec::new();
    collect(&content, &mut out);
    if out.is_empty() { None } else { Some(out) }
}

fn html_lines(html: &str) -> Vec<String> {
    let mut s = html.to_string();
    for tag in ["</p>", "</div>", "</li>", "</h1>", "</h2>", "</h3>",
                "</h4>", "</h5>", "</h6>", "</blockquote>", "</pre>",
                "<br>", "<br/>", "<br />"] {
        s = s.replace(tag, "\n");
    }
    s = s.replace("<li>", "- ");
    let mut out = String::new();
    let mut in_tag = false;
    for c in s.chars() {
        match c {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    let out = out.replace("&amp;", "&").replace("&lt;", "<")
        .replace("&gt;", ">").replace("&quot;", "\"")
        .replace("&#39;", "'").replace("&nbsp;", " ");
    out.lines().map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty()).collect()
}

fn doc_lines(doc: &serde_json::Value) -> Vec<String> {
    fn text_of(n: &serde_json::Value) -> String {
        let mut s = n.get("text").and_then(|v| v.as_str())
            .unwrap_or("").to_string();
        if let Some(content) = n.get("content")
            .and_then(|v| v.as_array()) {
            for c in content {
                s.push_str(&text_of(c));
            }
        }
        s
    }
    fn walk(n: &serde_json::Value, out: &mut Vec<String>) {
        let ty = n.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match ty {
            "heading" => {
                let level = n.get("attrs")
                    .and_then(|a| a.get("level"))
                    .and_then(|v| v.as_u64()).unwrap_or(1) as usize;
                out.push(format!("{} {}",
                    "#".repeat(level.clamp(1, 6)), text_of(n)));
            }
            "paragraph" | "codeBlock" | "blockquote" => {
                let t = text_of(n);
                if !t.is_empty() { out.push(t); }
            }
            "listItem" => {
                let t = text_of(n);
                if !t.is_empty() { out.push(format!("- {}", t)); }
            }
            "hardBreak" => out.push(String::new()),
            _ => {
                if let Some(content) = n.get("content")
                    .and_then(|v| v.as_array()) {
                    for c in content {
                        walk(c, out);
                    }
                }
            }
        }
    }
    let mut out = Vec::new();
    walk(doc, &mut out);
    out
}

#[cfg(test)]
mod embed_tests {
    use super::*;
    use crate::Kind;
    fn embed(kind: &str, member: &str) -> Node {
        let mut n = Node::new(Kind::Embed);
        n.attrs.insert("embed".into(), serde_json::json!(kind));
        n.attrs.insert("member".into(), serde_json::json!(member));
        n
    }
    #[test]
    fn monaco_value_lines_and_language() {
        let mut n = embed("monaco", "default");
        n.attrs.insert("value".into(),
            serde_json::json!("fn main() {\n  hi();\n}"));
        n.attrs.insert("language".into(), serde_json::json!("rust"));
        let content = embed_content(&n).expect("content");
        assert_eq!(content.attrs["data-language"],
            serde_json::json!("rust"));
        assert_eq!(content.children.len(), 3);
        assert_eq!(content.children[1].text.as_deref(), Some("  hi();"));
        assert_eq!(embed_text(&n).unwrap()[0], "fn main() {");
    }
    #[test]
    fn tiptap_doc_and_html() {
        let mut n = embed("tiptap", "EditorContent");
        n.attrs.insert("content".into(), serde_json::json!({
            "type": "doc", "content": [
                { "type": "heading", "attrs": { "level": 2 },
                  "content": [{ "type": "text", "text": "Title" }] },
                { "type": "paragraph",
                  "content": [{ "type": "text", "text": "Body" }] },
                { "type": "bulletList", "content": [
                    { "type": "listItem", "content": [
                        { "type": "paragraph", "content": [
                            { "type": "text", "text": "one" }] }] }] },
            ] }));
        assert_eq!(embed_text(&n).unwrap(),
            vec!["## Title", "Body", "- one"]);
        let mut h = embed("tiptap", "EditorContent");
        h.attrs.insert("content".into(),
            serde_json::json!("<p>a &amp; b</p><ul><li>x</li></ul>"));
        assert_eq!(embed_text(&h).unwrap(), vec!["a & b", "- x"]);
    }
    #[test]
    fn xyflow_nodes_edges_and_controls() {
        let mut n = embed("xyflow", "ReactFlow");
        n.attrs.insert("nodes".into(), serde_json::json!([
            { "id": "a", "position": { "x": 10, "y": 20 },
              "data": { "label": "Start" } },
            { "id": "b", "position": { "x": 200, "y": 20 },
              "data": { "label": "End" } } ]));
        n.attrs.insert("edges".into(), serde_json::json!([
            { "id": "e1", "source": "a", "target": "b",
              "label": "go" } ]));
        let content = embed_content(&n).expect("content");
        assert_eq!(content.children.len(), 3);
        assert_eq!(content.children[0].style.extra["left"], "10px");
        assert_eq!(embed_text(&n).unwrap(),
            vec!["Start", "End", "a -> b (go)"]);
        let controls = embed("xyflow", "Controls");
        let content = embed_content(&controls).expect("controls");
        assert_eq!(content.children.len(), 4);
        assert!(content.children.iter()
            .all(|c| c.kind == Kind::Button));
    }
    #[test]
    fn xterm_buffer_and_no_content_none() {
        let mut n = embed("xterm", "Terminal");
        n.attrs.insert("buffer".into(),
            serde_json::json!("$ ls\nfile.txt"));
        assert_eq!(embed_text(&n).unwrap(), vec!["$ ls", "file.txt"]);
        let bare = embed("monaco", "default");
        assert!(embed_content(&bare).is_none(),
            "no content props: placeholder + named loss stays");
    }
}
