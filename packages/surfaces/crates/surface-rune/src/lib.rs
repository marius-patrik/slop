//! Rune adapter: canonical node tree -> anomalyco/rune `El`.
//!
//! This is the ONLY crate that depends on Rune (.agents/PRD.md §8:
//! one pinned adapter, churn contained here). Pin: anomalyco/rune dev rev
//! ec612a2eae9ed1c13a577b1124bf7c8a426ab6bc (HEAD re-read 2027-01-01).
//! Never float on the branch; bump the rev deliberately and re-run the
//! headless snapshot gate.
//!
//! Layout corrections vs browser/CSS defaults: Rune defaults flex-shrink
//! to 0 and borders paint inside the box (border-box). No verified public
//! shrink builder exists at the pinned rev, so explicit flex-shrink is a
//! named loss (see `losses`), not silently assumed away.

use rune::tok::TextStyle;
use rune::{col, el, row, text, Color as RColor, El, ScrollSpec};
use surface_node::{
    animated_tree, resolved_tree, transition_tree, Color, DispatchEvent, Kind,
    Length, Loss, Node, NodeState, SurfaceEnv,
};

/// Forced interaction state for snapshot rendering: node keys rendered as
/// hovered/focused so their variant layers resolve into the snapshot.
/// Live rendering leaves both None and uses Rune's own hover/focus.
#[derive(Debug, Clone, Default)]
pub struct RuneState {
    pub env: SurfaceEnv,
    pub hovered_key: Option<String>,
    pub focused_key: Option<String>,
    /// Animation clock: ms since mount; keyframes applied at this time.
    pub time_ms: f32,
    /// When set, the forced hover/focus state is reached through each
    /// node's transition spec at this elapsed ms (frame-stepping proof);
    /// None = state applied instantly.
    pub transition_ms: Option<f32>,
}

/// Resolve + motion pipeline shared by rendering and loss accounting:
/// variant resolution, optional transition interpolation from rest,
/// then keyframe animations at the clock.
fn resolve_motion(n: &Node, state: &RuneState)
    -> (Node, Vec<(Vec<usize>, Vec<String>, Vec<(String, String)>)>) {
    let resolve = |hover: bool, focus: bool| {
        resolved_tree(n, &state.env, &|_, node| NodeState {
            hover: hover && matches_key(node, &state.hovered_key),
            focus: focus && matches_key(node, &state.focused_key),
            focus_visible: focus && matches_key(node, &state.focused_key),
            ..NodeState::default()
        })
    };
    let (resolved, mut accounting) = resolve(true, true);
    let resolved = match state.transition_ms {
        Some(elapsed) => {
            let (rest, _) = resolve(false, false);
            let (tree, losses) = transition_tree(
                &rest, &resolved, elapsed, state.env.reduced_motion);
            for (path, reason) in losses {
                accounting.push((path, Vec::new(),
                    vec![("transition".to_string(), reason)]));
            }
            tree
        }
        None => resolved,
    };
    let (animated, losses) = animated_tree(
        &resolved, state.time_ms, state.env.reduced_motion);
    for (path, reason) in losses {
        accounting.push((path, Vec::new(),
            vec![("animation".to_string(), reason)]));
    }
    (animated, accounting)
}

/// The runtime state implements this; press handlers dispatch into it.
pub trait Dispatch {
    fn dispatch(&mut self, ev: DispatchEvent);
}

/// Forced-state match: node key, or component/name attr (converted
/// components often carry no key but do carry their component name).
fn matches_key(node: &Node, want: &Option<String>) -> bool {
    match want {
        None => false,
        Some(w) => node.key.as_deref() == Some(w.as_str())
            || node.attr_str("component") == Some(w.as_str())
            || node.attr_str("name") == Some(w.as_str()),
    }
}

fn rcolor(c: Color) -> RColor {
    RColor::srgba_u8(c.r, c.g, c.b, c.a)
}

fn leaf_label(n: &Node) -> String {
    match n.kind {
        Kind::Toggle => {
            let on = n.attrs.get("checked").and_then(|v| v.as_bool()).unwrap_or(false);
            format!("[{}]", if on { "x" } else { " " })
        }
        Kind::Input => {
            let v = n.attr_str("value").unwrap_or("");
            if v.is_empty() {
                n.attr_str("placeholder").unwrap_or("").to_string()
            } else {
                v.to_string()
            }
        }
        Kind::Select => format!("{} v", n.attr_str("value").unwrap_or("")),
        Kind::Icon => format!("<{}>", n.attr_str("name").unwrap_or("icon")),
        Kind::Image => format!("[image: {}]", n.attr_str("alt").unwrap_or("")),
        Kind::Embed => format!(
            "[embed: {} — host surface not wired yet, named loss]",
            n.embed_kind()
        ),
        Kind::Custom => format!("[custom: {}]", n.attr_str("name").unwrap_or("")),
        _ => n.text.clone().unwrap_or_default(),
    }
}

fn is_row(n: &Node) -> bool {
    n.kind == Kind::Row || n.style.flex_direction.as_deref() == Some("row")
}

/// Inherited text properties (CSS inheritance): colour, font size/weight,
/// line height and letter spacing flow from ancestors to text leaves.
/// Without this, a coloured container rendered near-white text (DIFF.md
/// defect 2).
#[derive(Clone, Copy)]
struct Inherited {
    color: Color,
    font_size: f32,
    font_weight: u16,
    line_height: Option<f32>,
    letter_spacing: Option<f32>,
    italic: bool,
}

impl Inherited {
    fn root() -> Inherited {
        Inherited { color: Color::rgb(255, 255, 255), font_size: 13.0,
            font_weight: 400, line_height: None, letter_spacing: None,
            italic: false }
    }
    fn child(&self, n: &Node) -> Inherited {
        let s = &n.style;
        Inherited {
            color: s.color.map(|c| c.resolve(Some(self.color))).unwrap_or(self.color),
            font_size: s.font_size.unwrap_or(self.font_size),
            font_weight: s.font_weight.unwrap_or(self.font_weight),
            line_height: s.line_height
                .or_else(|| s.line_height_ratio.map(|r| r * s.font_size.unwrap_or(self.font_size)))
                .or(self.line_height),
            letter_spacing: s.letter_spacing.or(self.letter_spacing),
            italic: s.font_style.as_deref().map(|v| v == "italic" || v == "oblique")
                .unwrap_or(self.italic),
        }
    }
}

fn text_style(n: &Node, inh: &Inherited) -> TextStyle {
    let mut ts = TextStyle::new(inh.font_size, inh.font_weight as f32);
    if let Some(lh) = inh.line_height { ts.line_height = lh; }
    if let Some(ls) = inh.letter_spacing { ts.tracking = ls; }
    ts.italic = inh.italic;
    let _ = n;
    ts
}

/// DockFlow dark-theme root background (theme --background oklch(0 0 0)).
/// React inherits the shell background; a converted root with no explicit
/// background must still paint it instead of the canvas default.
pub const ROOT_BACKGROUND: Color = Color { r: 0, g: 0, b: 0, a: 255, current: false };

/// Convert the root node (recursively) to a Rune element. Root gets the
/// theme background when it declares none.
pub fn to_el<S: Dispatch + 'static>(n: &Node) -> El {
    to_el_with::<S>(n, &RuneState::default())
}

pub fn to_el_with<S: Dispatch + 'static>(n: &Node, state: &RuneState) -> El {
    let (resolved, _) = resolve_motion(n, state);
    // Live pointer hover: Rune applies .hover(bg) itself, so collect
    // hover-layer backgrounds by path from the unresolved tree and
    // re-attach them during the walk (forced-hover snapshots already
    // resolved the layer into the style; .hover with the same colour is
    // then a no-op visually).
    let mut hover_bgs = std::collections::HashMap::new();
    fn collect_hover(n: &Node, path: &mut Vec<usize>,
                     out: &mut std::collections::HashMap<Vec<usize>, Color>) {
        if let Some(bg) = n.style.variants.get("hover")
            .and_then(|h| h.background) {
            out.insert(path.clone(), bg);
        }
        for (i, c) in n.children.iter().enumerate() {
            path.push(i);
            collect_hover(c, path, out);
            path.pop();
        }
    }
    collect_hover(n, &mut Vec::new(), &mut hover_bgs);
    to_el_inh::<S>(&resolved, &Inherited::root(), true, false,
        &hover_bgs, &mut Vec::new())
}


/// CSS box generation: fragment / display:contents nodes with no box
/// style of their own generate no box — their children participate
/// directly in the parent's layout. Without splicing, a fragment
/// inside a row becomes a column and the row collapses. display:none
/// subtrees generate nothing at all.
fn flat_children<'a>(n: &'a Node, path: &mut Vec<usize>,
                     out: &mut Vec<(&'a Node, Vec<usize>)>) {
    for (i, c) in n.children.iter().enumerate() {
        if c.style.display.as_deref() == Some("none") { continue; }
        path.push(i);
        let s = &c.style;
        let transparent = (c.kind == Kind::Fragment
            || s.display.as_deref() == Some("contents"))
            && s.background.is_none() && s.width.is_none()
            && s.height.is_none() && s.padding.is_none()
            && s.margin.is_none() && s.gap.is_none()
            && s.flex_grow.is_none() && s.border_width.is_none()
            && s.position.is_none();
        if transparent {
            flat_children(c, path, out);
        } else {
            out.push((c, path.clone()));
        }
        path.pop();
    }
}

fn to_el_inh<S: Dispatch + 'static>(
    n: &Node, parent: &Inherited, is_root: bool, parent_row: bool,
    hover_bgs: &std::collections::HashMap<Vec<usize>, Color>,
    path: &mut Vec<usize>,
) -> El {
    let s = &n.style;
    // Transparent wrappers (fragment / display:contents with no
    // box style of their own) generate no box in CSS: the child
    // takes their place in layout, or percent/flex chains through
    // provider fragments collapse to content size.
    let transparent = (n.kind == Kind::Fragment
        || s.display.as_deref() == Some("contents"))
        && s.background.is_none() && s.width.is_none()
        && s.height.is_none() && s.padding.is_none()
        && s.margin.is_none() && s.gap.is_none()
        && s.flex_grow.is_none() && s.border_width.is_none();
    if transparent && n.children.len() == 1 {
        path.push(0);
        let e = to_el_inh::<S>(&n.children[0], parent, is_root,
            parent_row, hover_bgs, path);
        path.pop();
        return e;
    }
    let inh = parent.child(n);
    let container = matches!(
        n.kind,
        Kind::Fragment | Kind::Box | Kind::Row | Kind::Col | Kind::Grid
            | Kind::List | Kind::Table | Kind::Overlay
    );
    let mut e = if container || !n.children.is_empty() {
        if is_row(n) { row() } else { col() }
    } else if n.kind == Kind::Text {
        text(n.text.clone().unwrap_or_default())
    } else {
        // Interactive/leaf kinds render as a labelled box until their real
        // Rune controls are wired (named losses in `losses`).
        el().child(
            text(leaf_label(n))
                .font(text_style(n, &inh))
                .color(rcolor(inh.color)),
        )
    };

    if let Some(k) = &n.key {
        e = e.key(k.clone());
    }
    if let Some(g) = s.gap {
        e = e.gap(g);
    }
    if let Some(p) = s.padding {
        e = e.pl(p.left).pr(p.right).pt(p.top).pb(p.bottom);
    }
    if let Some(m) = s.margin {
        e = e.ml(m.left).mr(m.right).mt(m.top).mb(m.bottom);
    }
    match s.background {
        Some(bg) => e = e.fill(rcolor(bg.resolve(Some(inh.color)))),
        None if is_root => e = e.fill(rcolor(ROOT_BACKGROUND)),
        None => {}
    }
    if let Some(o) = s.opacity {
        if o < 1.0 { e = e.opacity(o); }
    }
    if s.visibility.as_deref() == Some("hidden") {
        e = e.opacity(0.0);
    }
    if matches!(s.overflow.as_deref(), Some("auto") | Some("scroll")) {
        e = e.scroll(ScrollSpec { stick_bottom: false });
        // max-height:100% + overflow:auto caps at the parent and
        // scrolls inside; without a cap the content height wins
        // and justify-center pushes it above the viewport.
        if matches!(s.max_height, Some(Length::Percent(p)) if p >= 100.0)
            && s.height.is_none() {
            e = e.h_full();
        }
        if matches!(s.max_width, Some(Length::Percent(p)) if p >= 100.0)
            && s.width.is_none() {
            e = e.w_full();
        }
    }
    // CSS flex-shrink floors at min-content (min-*: auto); Rune's
    // shrink() goes below content (wrapping text collapsed to 4px).
    // Only shrink when the author explicitly zeroed a min size.
    let min_zero = matches!(s.min_width, Some(Length::Px(v)) if v == 0.0)
        || matches!(s.min_height, Some(Length::Px(v)) if v == 0.0);
    if min_zero && s.flex_shrink.map(|v| v > 0.0).unwrap_or(false) {
        e = e.shrink();
    }
    // Absolute positioning from inset left/top (right/bottom-only is a
    // named loss in `losses`).
    if matches!(s.position.as_deref(), Some("absolute") | Some("fixed")) {
        if let Some(ins) = s.inset {
            let x = match ins.left { Some(Length::Px(px)) => Some(px), _ => None };
            let y = match ins.top { Some(Length::Px(px)) => Some(px), _ => None };
            if x.is_some() || y.is_some() {
                e = e.absolute(x.unwrap_or(0.0), y.unwrap_or(0.0));
            }
            // inset left+right / top+bottom stretch the box (CSS
            // absolute sizing); without this an inset-0 overlay
            // collapses to content size.
            if ins.left.is_some() && ins.right.is_some()
                && s.width.is_none() { e = e.w_full(); }
            if ins.top.is_some() && ins.bottom.is_some()
                && s.height.is_none() { e = e.h_full(); }
        }
    }
    if let Some(sh) = &s.shadow {
        if let Some((off, blur, col)) = parse_shadow(sh) {
            e = e.shadow(off, blur, col);
        }
    }
    if let Some(r) = s.border_radius {
        e = e.radius(r);
    }
    if let Some(bw) = s.border_width {
        if bw > 0.0 {
            e = e.border(bw, s.border_color.or(s.color).map(rcolor).unwrap_or(RColor::WHITE));
        }
    }
    if is_root {
        // The surface root fills the viewport (html/body/#root).
        e = e.w_full().h_full();
    }
    match s.width {
        Some(Length::Px(px)) => e = e.w(px),
        Some(Length::Percent(p)) if p >= 100.0 => e = e.w_full(),
        _ => {}
    }
    match s.height {
        Some(Length::Px(px)) => e = e.h(px),
        Some(Length::Percent(p)) if p >= 100.0 => e = e.h_full(),
        _ => {}
    }
    match s.min_height {
        Some(Length::Px(px)) => e = e.min_h(px),
        Some(Length::Percent(p)) if p >= 100.0 => e = e.h_full(),
        _ => {}
    }
    if let Some(Length::Percent(p)) = s.min_width {
        if p >= 100.0 { e = e.w_full(); }
    }
    if let Some(Length::Px(px)) = s.min_width {
        e = e.min_w(px);
    }
    if let Some(Length::Px(px)) = s.max_width {
        e = e.max_w(px);
    }
    // flex-basis is the main size in the PARENT's direction, not
    // this node's own: a row container with basis 0 in a column
    // parent is height 0 + grow, not width 0 (that collapsed the
    // whole shell centre column).
    if let Some(Length::Px(px)) = s.flex_basis {
        if parent_row && s.width.is_none() {
            e = e.w(px);
        } else if !parent_row && s.height.is_none() && !is_root {
            e = e.h(px);
        }
    }
    let grow = match s.width {
        Some(Length::Flex(f)) => Some(f),
        _ => s.flex_grow,
    };
    if let Some(g) = grow {
        if g > 0.0 {
            e = e.grow(g);
        }
    }
    match s.justify_content.as_deref() {
        Some("center") => e = e.justify_center(),
        Some("flex-end") | Some("end") => e = e.justify_end(),
        Some("space-between") => e = e.justify_between(),
        _ => {}
    }
    // Cross-axis alignment: items_* on the container, self_* on the
    // child (align-self). `.align()` is text alignment only at this pin.
    e = match s.align_items.as_deref() {
        Some("center") => e.items_center(),
        Some("flex-end") | Some("end") => e.items_end(),
        Some("flex-start") | Some("start") => e.items_start(),
        Some("stretch") => e.items_stretch(),
        Some("baseline") => e.items_baseline(),
        _ => e,
    };
    e = match s.align_self.as_deref() {
        Some("flex-start") | Some("start") => e.self_start(),
        Some("center") => e.self_center(),
        Some("flex-end") | Some("end") => e.self_end(),
        Some("stretch") => e.self_stretch(),
        Some("baseline") => e.self_baseline(),
        _ => e,
    };
    // Variant layers resolved canonically in surface-node (to_el_with).
    if let Some(bg) = hover_bgs.get(path.as_slice()) {
        e = e.hover(rcolor(*bg));
    }
    if n.kind == Kind::Text {
        e = e.font(text_style(n, &inh)).color(rcolor(inh.color));
        e = match s.white_space.as_deref() {
            Some("nowrap") | Some("pre") => e.nowrap(),
            _ => e.wrap(),
        };
        if s.text_overflow.as_deref() == Some("ellipsis") {
            e = e.truncate();
        }
    }
    if n.is_focusable() {
        e = e.focusable(true);
    }
    if let Some(label) = n.attr_str("aria_label").or(n.text.as_deref()) {
        e = e.label(label.to_string());
    }
    if n.kind == Kind::Toggle {
        let on = n.attrs.get("checked").and_then(|v| v.as_bool()).unwrap_or(false);
        e = e.role("switch").checked(on);
    }
    if let Some(handler) = n.handler_for(&["press", "click"]) {
        let handler = handler.to_string();
        let key = n.key.clone();
        e = e.on_press(move |state: &mut S| {
            state.dispatch(DispatchEvent::Press {
                key: key.clone(),
                handler: handler.clone(),
            });
        });
    }
    // Flatten transparent fragments / display:none first: children
    // participate in this node's layout directly.
    let mut flat: Vec<(&Node, Vec<usize>)> = Vec::new();
    flat_children(n, path, &mut flat);
    let child_row = n.kind == Kind::Row
        || s.flex_direction.as_deref() == Some("row");
    let is_grid = s.display.as_deref() == Some("grid")
        || n.kind == Kind::Grid;
    if is_grid {
        let tracks = s.grid_template_columns.as_deref()
            .map(surface_node::grid_tracks).unwrap_or_else(|| vec![(1.0, None)]);
        if tracks.len() <= 1 {
            // Single-cell grid (grid-template-areas stack): every
            // child occupies the same cell, overlaying in order.
            for (c, cp) in &flat {
                let mut p = cp.clone();
                let child = to_el_inh::<S>(c, &inh, false, child_row, hover_bgs, &mut p);
                e = e.child(child.absolute(0.0, 0.0).w_full().h_full());
            }
            return e;
        }
        // Multi-track grid: rows of columns, fr weights as grow,
        // fixed tracks as px width. As a flex col every cell stacked
        // full-width and overflowed the viewport.
        let gap = s.gap.unwrap_or(0.0);
        for chunk in flat.chunks(tracks.len()) {
            let mut r = row().gap(gap).w_full();
            for (j, (c, cp)) in chunk.iter().enumerate() {
                let mut p = cp.clone();
                let mut cell = to_el_inh::<S>(c, &inh, false, true, hover_bgs, &mut p);
                let (fr, px) = tracks[j];
                cell = match px {
                    Some(w) => cell.w(w),
                    None => cell.grow(fr.max(0.01)),
                };
                r = r.child(cell);
            }
            e = e.child(r);
        }
        return e;
    }
    for (c, cp) in &flat {
        let mut p = cp.clone();
        e = e.child(to_el_inh::<S>(c, &inh, false, child_row, hover_bgs, &mut p));
    }
    e
}

/// Parse the first CSS box-shadow layer "x y blur [spread] color" into
/// Rune shadow params (offset, blur, colour). None = named loss.
fn parse_shadow(sh: &str) -> Option<(f32, f32, RColor)> {
    if sh == "none" { return None; }
    let nums: Vec<f32> = sh.split_whitespace()
        .filter_map(|t| t.strip_suffix("px").and_then(|n| n.parse::<f32>().ok()))
        .collect();
    if nums.len() < 3 { return None; }
    let col = if sh.contains("rgb") {
        let inner = sh.split('(').nth(1)?.split(')').next()?;
        let parts: Vec<f32> = inner.split(|c| c == ',' || c == '/' || c == ' ')
            .filter_map(|t| t.trim().trim_end_matches('%').parse::<f32>().ok())
            .collect();
        if parts.len() < 3 { return None; }
        RColor::srgba_u8(parts[0] as u8, parts[1] as u8, parts[2] as u8,
            if parts.len() > 3 { (parts[3] * 255.0) as u8 } else { 255 })
    } else {
        RColor::srgba_u8(0, 0, 0, 64)
    };
    Some((nums[1], nums[2], col))
}

/// Named losses for rendering this tree on Rune.
pub fn losses(root: &Node) -> Vec<Loss> {
    losses_with(root, &RuneState::default())
}

pub fn losses_with(root: &Node, state: &RuneState) -> Vec<Loss> {
    let (resolved, accounting) = resolve_motion(root, state);
    fn node_at<'a>(root: &'a Node, path: &[usize]) -> &'a Node {
        let mut n = root;
        for &i in path { n = &n.children[i]; }
        n
    }
    let mut out = Vec::new();
    for (path, _, dropped) in &accounting {
        let n = node_at(root, path);
        for (what, reason) in dropped {
            out.push(Loss::new("rune", "style/variant-extra", n,
                format!("'{what}' not applied: {reason}")));
        }
    }
    collect(&resolved, &mut out);
    out
}

fn collect(n: &Node, out: &mut Vec<Loss>) {
    let s = &n.style;
    if s.shadow.as_deref().map(|sh| sh != "none" && parse_shadow(sh).is_none()).unwrap_or(false) {
        out.push(Loss::new("rune", "style/shadow", n,
            "box shadow not parseable into Rune shadow params".into()));
    }
    // extra/variants resolved canonically; dropped entries are reported
    // by losses_with accounting, remaining extra = dropped declarations.
    if matches!(s.max_height, Some(Length::Px(_))) {
        out.push(Loss::new("rune", "layout/max-height", n,
            "max-height px emitted; no verified max_h builder at pin".into()));
    }
    if s.flex_wrap.as_deref().map(|v| v != "nowrap").unwrap_or(false) {
        out.push(Loss::new("rune", "layout/flex-wrap", n,
            "flex-wrap emitted; Rune wrap mapping not verified at pin".into()));
    }
    if s.text_decoration.as_deref().map(|v| v.contains("underline")).unwrap_or(false) {
        out.push(Loss::new("rune", "style/text-decoration", n,
            "underline emitted; span-range underline wiring pending".into()));
    }
    if s.transform.is_some() {
        out.push(Loss::new("rune", "style/transform", n,
            "transform emitted; Rune transform mapping pending".into()));
    }
    if s.background_image.is_some() {
        out.push(Loss::new("rune", "style/background-image", n,
            "background-image/gradient emitted; Rune gradient mapping pending".into()));
    }
    if matches!(s.width, Some(Length::Percent(p)) if p < 100.0)
        || matches!(s.height, Some(Length::Percent(p)) if p < 100.0)
    {
        out.push(Loss::new("rune", "layout/percent-size", n,
            "percent size below 100% not mapped yet".into()));
    }
    match n.kind {
        Kind::Embed => out.push(Loss::new("rune", "embed", n, format!(
            "embed '{}' rendered as named placeholder; native/webview host surface not wired yet",
            n.embed_kind()))),
        Kind::Image => out.push(Loss::new("rune", "image", n,
            "image rendered as alt-text placeholder; Rune image loading not wired yet".into())),
        Kind::Icon => out.push(Loss::new("rune", "icon", n,
            "icon rendered as name placeholder; lucide -> Rune icon mapping not wired yet".into())),
        Kind::Input => out.push(Loss::new("rune", "control/input", n,
            "input rendered as labelled box; Rune text_input/TextEdit wiring pending".into())),
        Kind::Select | Kind::Slider => out.push(Loss::new("rune", "control", n,
            "select/slider rendered as labelled box; real Rune control wiring pending".into())),
        Kind::Grid => out.push(Loss::new("rune", "layout/grid", n,
            "grid rendered as flex col; Rune css-grid mapping pending".into())),
        Kind::Overlay => out.push(Loss::new("rune", "layout/overlay", n,
            "overlay rendered in flow; Rune popup/overlay layer pending".into())),
        _ => {}
    }
    for c in &n.children {
        collect(c, out);
    }
}
