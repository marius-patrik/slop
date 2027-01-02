//! Rune adapter: canonical node tree -> anomalyco/rune `El`.
//!
//! This is the ONLY crate that depends on Rune (.agents/PRD.md §8:
//! one pinned adapter, churn contained here). Pin: anomalyco/rune dev rev
//! ec612a2eae9ed1c13a577b1124bf7c8a426ab6bc (HEAD re-read 2027-01-01).
//! Never float on the branch; bump the rev deliberately and re-run the
//! headless snapshot gate.
//!
//! Layout corrections vs browser/CSS defaults: Rune defaults flex-shrink
//! to 0 (CSS: 1) and borders paint inside the box (border-box). Shrink
//! is applied where CSS automatic minimum size is 0 (zeroed min size or
//! non-visible overflow); elsewhere Rune's shrink() would lower
//! min-width below min-content and collapse wrapping text.

use rune::tok::TextStyle;
use rune::{
    col, el, row, text, AlignContent, Color as RColor, El, GridTrack,
    JustifyItems, LineCap, ScrollSpec, Shape,
};
use surface_node::{
    animated_tree, embed_content, grid_track_specs, resolved_tree,
    transition_tree, Color, DispatchEvent, GridTrackSpec, Kind, Length,
    Loss, Node, NodeState, SurfaceEnv, TrackBound,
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

/// Real icon geometry from node attrs (`paths`: lucide-style
/// [["path",{d}],["circle",{cx,cy,r}],...] plus `viewBox`), stroked
/// in the inherited colour. None = no path data (named loss).
fn icon_shape(n: &Node, color: Color) -> Option<Shape> {
    let paths = n.attrs.get("paths")?.as_array()?;
    let vb: Vec<f32> = n.attr_str("viewBox").unwrap_or("0 0 24 24")
        .split_whitespace().filter_map(|v| v.parse().ok()).collect();
    let (vw, vh) = if vb.len() == 4 { (vb[2], vb[3]) } else { (24.0, 24.0) };
    let size = match n.style.width {
        Some(Length::Px(px)) => px,
        _ => 16.0,
    };
    let stroke = n.style.stroke_width
        .unwrap_or(2.0 * size / vw.max(1.0));
    let num = |attrs: &serde_json::Map<String, serde_json::Value>,
               k: &str| -> f32 {
        attrs.get(k).and_then(|v| v.as_str()
            .and_then(|s| s.parse().ok())
            .or_else(|| v.as_f64().map(|f| f as f32)))
            .unwrap_or(0.0)
    };
    let mut shape = Shape::new().view_box(vw, vh);
    let mut any = false;
    for item in paths {
        let Some(pair) = item.as_array() else { continue };
        let (Some(tag), Some(attrs)) = (
            pair.first().and_then(|v| v.as_str()),
            pair.get(1).and_then(|v| v.as_object()),
        ) else { continue };
        let d = match tag {
            "path" => attrs.get("d").and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            "circle" => {
                let (cx, cy, r) = (num(attrs, "cx"), num(attrs, "cy"),
                    num(attrs, "r"));
                Some(format!(
                    "M {} {} a {r} {r} 0 1 0 {} 0 a {r} {r} 0 1 0 {} 0",
                    cx - r, cy, 2.0 * r, -2.0 * r))
            }
            "ellipse" => {
                let (cx, cy, rx, ry) = (num(attrs, "cx"), num(attrs, "cy"),
                    num(attrs, "rx"), num(attrs, "ry"));
                Some(format!(
                    "M {} {} a {rx} {ry} 0 1 0 {} 0 a {rx} {ry} 0 1 0 {} 0",
                    cx - rx, cy, 2.0 * rx, -2.0 * rx))
            }
            "rect" => {
                let (x, y, w, h) = (num(attrs, "x"), num(attrs, "y"),
                    num(attrs, "width"), num(attrs, "height"));
                Some(format!("M {x} {y} h {w} v {h} h {} Z", -w))
            }
            "line" => Some(format!("M {} {} L {} {}",
                num(attrs, "x1"), num(attrs, "y1"),
                num(attrs, "x2"), num(attrs, "y2"))),
            "polyline" | "polygon" => {
                let pts = attrs.get("points").and_then(|v| v.as_str())
                    .unwrap_or("");
                let nums: Vec<&str> = pts.split(|c: char| {
                    c == ',' || c.is_whitespace()
                }).filter(|s| !s.is_empty()).collect();
                if nums.len() < 4 { None } else {
                    let mut d = format!("M {} {}", nums[0], nums[1]);
                    for pair in nums[2..].chunks(2) {
                        if pair.len() == 2 {
                            d += &format!(" L {} {}", pair[0], pair[1]);
                        }
                    }
                    if tag == "polygon" { d += " Z"; }
                    Some(d)
                }
            }
            _ => None,
        };
        if let Some(d) = d {
            shape = shape.stroke_svg(&d, stroke, LineCap::Round,
                rcolor(color));
            any = true;
        }
    }
    any.then_some(shape)
}

fn is_row(n: &Node) -> bool {
    // CSS flex containers default to row: display:flex/inline-flex
    // with no flex-direction is a row, not a column (sidebar menu
    // rows and the titlebar stacked vertically without this).
    match n.style.flex_direction.as_deref() {
        Some("row") | Some("row-reverse") => true,
        Some("column") | Some("column-reverse") => false,
        _ => n.kind == Kind::Row
            || matches!(n.style.display.as_deref(),
                Some("flex") | Some("inline-flex")),
    }
}

/// Inherited text properties (CSS inheritance): colour, font size/weight,
/// line height and letter spacing flow from ancestors to text leaves.
/// Without this, a coloured container rendered near-white text (DIFF.md
/// defect 2).
#[derive(Clone)]
struct Inherited {
    color: Color,
    font_size: f32,
    font_weight: u16,
    /// Unitless line-height inherits as a factor of each element's
    /// own font size; a length inherits as computed px. Keep both
    /// apart or a 1.4 factor on a 13px box became 1.4px lines.
    line_height_px: Option<f32>,
    line_height_ratio: Option<f32>,
    letter_spacing: Option<f32>,
    italic: bool,
    text_align: Option<String>,
    /// line-clamp on this node or an ancestor block: the text leaf
    /// renders at most this many lines (profile-card descriptions
    /// wrapped to 4 lines where React clamps to 2).
    line_clamp: Option<u32>,
}

impl Inherited {
    fn root() -> Inherited {
        Inherited { color: Color::rgb(255, 255, 255), font_size: 13.0,
            font_weight: 400, line_height_px: None,
            line_height_ratio: None, letter_spacing: None,
            italic: false, text_align: None, line_clamp: None }
    }
    fn child(&self, n: &Node) -> Inherited {
        let s = &n.style;
        let (line_height_px, line_height_ratio) =
            if let Some(r) = s.line_height_ratio {
                (None, Some(r))
            } else if let Some(px) = s.line_height {
                (Some(px), None)
            } else {
                (self.line_height_px, self.line_height_ratio)
            };
        Inherited {
            color: s.color.map(|c| c.resolve(Some(self.color))).unwrap_or(self.color),
            font_size: s.font_size.unwrap_or(self.font_size),
            font_weight: s.font_weight.unwrap_or(self.font_weight),
            line_height_px,
            line_height_ratio,
            letter_spacing: s.letter_spacing.or(self.letter_spacing),
            italic: s.font_style.as_deref().map(|v| v == "italic" || v == "oblique")
                .unwrap_or(self.italic),
            text_align: s.text_align.clone().or_else(|| self.text_align.clone()),
            line_clamp: s.line_clamp.or(self.line_clamp),
        }
    }
    fn line_height(&self) -> Option<f32> {
        self.line_height_px
            .or_else(|| self.line_height_ratio.map(|r| r * self.font_size))
    }
}

fn text_style(n: &Node, inh: &Inherited) -> TextStyle {
    let mut ts = TextStyle::new(inh.font_size, inh.font_weight as f32);
    if let Some(lh) = inh.line_height() { ts.line_height = lh; }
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

/// Canonical track spec -> Rune GridTrack. Percent tracks have no
/// Rune constructor; they approximate as fr shares (named loss in
/// `losses` when a template uses them).
fn rune_track(t: &GridTrackSpec) -> GridTrack {
    fn bound(b: TrackBound) -> GridTrack {
        match b {
            TrackBound::Auto => GridTrack::auto(),
            TrackBound::Px(px) => GridTrack::fixed(px),
            TrackBound::Percent(p) => GridTrack::fr(p.max(0.01)),
            TrackBound::Fr(fr) => GridTrack::fr(fr),
            TrackBound::MinContent => GridTrack::min_content(),
            TrackBound::MaxContent => GridTrack::max_content(),
            TrackBound::FitContentPx(px) => GridTrack::fit_content(px),
            TrackBound::FitContentPercent(_) => GridTrack::auto(),
        }
    }
    if t.min == t.max {
        bound(t.max)
    } else if let (TrackBound::Px(min), TrackBound::Fr(fr)) = (t.min, t.max) {
        // minmax(<px>, <fr>): GridTrack::new is exactly this, and
        // min 0 is what lets the track shrink below content.
        GridTrack::new(min, fr)
    } else {
        GridTrack::minmax(bound(t.min), bound(t.max))
    }
}

fn to_el_inh<S: Dispatch + 'static>(
    n: &Node, parent: &Inherited, is_root: bool, parent_row: bool,
    hover_bgs: &std::collections::HashMap<Vec<usize>, Color>,
    path: &mut Vec<usize>,
) -> El {
    // Embed with content props renders its expanded content tree
    // (monaco lines, tiptap doc, xyflow nodes/edges, controls);
    // only a content-less embed falls through to the badge.
    if n.kind == Kind::Embed {
        if let Some(expanded) = embed_content(n) {
            return to_el_inh::<S>(&expanded, parent, is_root,
                parent_row, hover_bgs, path);
        }
    }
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
    // Inline formatting: a non-flex box whose children are only
    // text fragments ({doneCount} of {steps.length} done) is one
    // inline text run, not a column of words. Stacking fragments
    // made "0 of 5 done" 33x84 (widest word, four lines) and
    // pushed every get-set-up row down 63px. Fragments arrive
    // trimmed (JSX whitespace rules), so join with single spaces,
    // matching the direct-text label reconstruction below.
    let inline_text: Option<String> = {
        let texts: Vec<&Node> = n.children.iter()
            .filter(|c| c.kind == Kind::Text
                && c.style.display.as_deref() != Some("none"))
            .collect();
        let plain = texts.iter().all(|c| c.style.font_size.is_none()
            && c.style.color.is_none() && c.style.font_weight.is_none());
        if texts.len() > 1 && plain
            && !matches!(s.display.as_deref(),
                Some("flex") | Some("inline-flex") | Some("grid"))
            && s.flex_direction.is_none()
            && n.children.iter().all(|c| c.kind == Kind::Text
                || c.style.display.as_deref() == Some("none")
                || (c.kind == Kind::Fragment && c.children.is_empty()))
        {
            Some(texts.iter().filter_map(|c| c.text.as_deref())
                .collect::<Vec<_>>().join(" "))
        } else { None }
    };
    let container = matches!(
        n.kind,
        Kind::Fragment | Kind::Box | Kind::Row | Kind::Col | Kind::Grid
            | Kind::List | Kind::Table | Kind::Overlay
    );
    let mut e = if let Some(t) = &inline_text {
        text(t.clone())
    } else if container || !n.children.is_empty() {
        if is_row(n) { row() } else { col() }
    } else if n.kind == Kind::Text {
        text(n.text.clone().unwrap_or_default())
    } else if n.kind == Kind::Icon {
        let size = match s.width {
            Some(Length::Px(px)) => px,
            _ => 16.0,
        };
        let h = match s.height {
            Some(Length::Px(px)) => px,
            _ => size,
        };
        match icon_shape(n, inh.color) {
            Some(shape) => el().shape(shape).w(size).h(h),
            None => el().clip_rounded(0.0).w(size).h(h).child(
                text(leaf_label(n))
                    .font(text_style(n, &inh))
                    .color(rcolor(inh.color))
                    .wrap(),
            ),
        }
    } else {
        // Interactive/leaf kinds render as a labelled box until their real
        // Rune controls are wired (named losses in `losses`). The label
        // wraps and the box clips: a placeholder must stay inside its
        // own box, never paint over siblings (dockview embed label
        // overlaid the welcome content).
        // Embed/overlay placeholders are named-loss badges, not
        // content: small and muted in the box corner so they do not
        // compete with sibling content painted over the embed area.
        let badge = matches!(n.kind, Kind::Embed | Kind::Overlay);
        let mut ts = text_style(n, &inh);
        if badge { ts = TextStyle::new(10.0, 400.0); }
        let mut c = inh.color;
        if badge { c.a = c.a.min(140); }
        let mut label = text(leaf_label(n))
            .font(ts)
            .color(rcolor(c))
            .wrap();
        if let Some(n_lines) = inh.line_clamp {
            label = label.max_lines(n_lines as usize);
        }
        let mut leaf = el().clip_rounded(s.border_radius.unwrap_or(0.0))
            .child(label);
        if n.kind == Kind::Icon {
            // An icon is a fixed-size glyph box (16px default, the
            // icon_shape default), not its placeholder label text:
            // unsized icons measured 84px wide and shoved siblings.
            let size = match s.width {
                Some(Length::Px(px)) => px,
                _ => 16.0,
            };
            leaf = leaf.w(size).h(match s.height {
                Some(Length::Px(px)) => px,
                _ => size,
            });
        }
        leaf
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
    // overflow:hidden/clip clips descendants to the box (embed
    // placeholders and sr-only 1px boxes painted over siblings).
    if matches!(s.overflow.as_deref(), Some("hidden") | Some("clip")) {
        e = e.clip_rounded(s.border_radius.unwrap_or(0.0));
    }
    // CSS flex automatic minimum size: an item whose overflow is
    // not visible has min-size auto = 0, so it can shrink below
    // content and scroll/clip inside. Without min_h(0)/min_w(0)
    // the welcome column measured at content height and
    // justify-center placed it above its overlay (dy -12) even
    // though max-height capped its rect. Explicit min sizes below
    // override these zeroes.
    if matches!(s.overflow.as_deref(),
        Some("auto") | Some("scroll") | Some("hidden") | Some("clip")) {
        if s.min_height.is_none() { e = e.min_h(0.0); }
        if s.min_width.is_none() { e = e.min_w(0.0); }
    }
    if let Some(t) = &s.transform {
        e = apply_transform(e, t, s);
    }
    if matches!(s.overflow.as_deref(), Some("auto") | Some("scroll")) {
        e = e.scroll(ScrollSpec { stick_bottom: false });
        // max-height:100% + overflow:auto caps at the parent and
        // scrolls inside. It is a cap, not height:100%: forcing
        // h_full made the welcome column measure taller than its
        // overlay and justify-center pushed it above the overlay
        // top (heading dy -22). max_h_full is applied with the
        // other max sizes below.
    }
    // CSS flex-shrink defaults to 1; Rune defaults to 0, so a
    // max-height-capped scroll column never shrank to fit its
    // overlay beside a sibling (welcome column centred overflow).
    // Rune's shrink() also lowers automatic min-width to 0, which
    // collapses wrapping text below min-content, so only shrink
    // where CSS min-size auto is already 0: author zeroed a min
    // size, or overflow is not visible. Explicit flex-shrink: 0
    // always wins.
    let min_zero = matches!(s.min_width, Some(Length::Px(v)) if v == 0.0)
        || matches!(s.min_height, Some(Length::Px(v)) if v == 0.0);
    let overflow_clips = matches!(s.overflow.as_deref(),
        Some("auto") | Some("scroll") | Some("hidden") | Some("clip"));
    let shrink_factor = s.flex_shrink.unwrap_or(1.0);
    if shrink_factor > 0.0 && (min_zero || overflow_clips) {
        e = e.shrink_by(shrink_factor);
    }
    // Absolute positioning: pin every known inset edge. Pinning both
    // opposite edges stretches between them (CSS absolute sizing);
    // the old absolute(left, top) + w_full/h_full overshot by
    // left+right / top+bottom (welcome overlay 796x438 in a
    // 796x438 parent at inset 2/30/2/2). Percent edges compose via
    // the *_frac setters after the px pin.
    if matches!(s.position.as_deref(), Some("absolute") | Some("fixed")) {
        let ins = s.inset.unwrap_or_default();
        let px = |l: Option<Length>| match l {
            Some(Length::Px(v)) => Some(v),
            _ => None,
        };
        // Percent translate resolves against the element's own size
        // (CSS); Rune transforms are px and do not move the layout
        // box the geometry snap reads, so fold it into the pin:
        // translateY(-200%) on the fixed skip link (top:8, height
        // ~37) must land at y=-66, not stay visible at y=16.
        // Height estimate: explicit height, else one text line
        // (font-size x line-height ratio) + vertical padding.
        let (mut pin_l, mut pin_t) = (px(ins.left), px(ins.top));
        if let Some(t) = &s.transform {
            let est_h = match s.height {
                Some(Length::Px(v)) => Some(v),
                _ => {
                    let fs = s.font_size.unwrap_or(14.0);
                    let lh = s.line_height_ratio.unwrap_or(1.4);
                    let pad = s.padding.map(|p| p.top + p.bottom)
                        .unwrap_or(0.0);
                    Some(fs * lh + pad)
                }
            };
            let est_w = match s.width { Some(Length::Px(v)) => Some(v), _ => None };
            for (name, arg, est, is_top) in [
                ("translateY", 0usize, est_h, true),
                ("translateX", 0usize, est_w, false),
                ("translate", 1usize, est_h, true),
            ] {
                let pin = if is_top { &mut pin_t } else { &mut pin_l };
                if let Some(open) = t.find(&format!("{name}(")) {
                    let inner = &t[open + name.len() + 1..];
                    if let Some(close) = inner.find(')') {
                        let args: Vec<&str> = inner[..close]
                            .split(|c| c == ',' || c == ' ')
                            .filter(|a| !a.is_empty()).collect();
                        if let (Some(a), Some(est), Some(base)) =
                            (args.get(arg), est, *pin) {
                            if let Some(pct) = a.strip_suffix('%')
                                .and_then(|p| p.parse::<f32>().ok()) {
                                *pin = Some(base + pct / 100.0 * est);
                            }
                        }
                    }
                }
            }
        }
        e = e.pin(pin_l, pin_t, px(ins.right), px(ins.bottom));
        if let Some(Length::Percent(p)) = ins.left {
            e = e.left_frac(p / 100.0);
        }
        if let Some(Length::Percent(p)) = ins.top {
            e = e.top_frac(p / 100.0);
        }
        if let Some(Length::Percent(p)) = ins.right {
            e = e.right_frac(p / 100.0);
        }
        if let Some(Length::Percent(p)) = ins.bottom {
            e = e.bottom_frac(p / 100.0);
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
        // width:100% + max-width + margin-inline:auto is a centred
        // capped column; w_full defeats the cap centring, so the
        // cap becomes the width and self_center places it.
        Some(Length::Percent(p)) if p >= 100.0
            && s.margin_inline_auto => {
            if let Some(Length::Px(cap)) = s.max_width {
                e = e.w(cap);
            } else { e = e.w_full(); }
        }
        Some(Length::Percent(p)) => e = e.w_frac(p / 100.0),
        _ => {}
    }
    match s.height {
        Some(Length::Px(px)) => e = e.h(px),
        Some(Length::Percent(p)) => e = e.h_frac(p / 100.0),
        _ => {}
    }
    match s.min_height {
        Some(Length::Px(px)) => e = e.min_h(px),
        Some(Length::Percent(p)) => e = e.min_h_frac(p / 100.0),
        _ => {}
    }
    match s.min_width {
        Some(Length::Px(px)) => e = e.min_w(px),
        Some(Length::Percent(p)) => e = e.min_w_frac(p / 100.0),
        _ => {}
    }
    match s.max_width {
        Some(Length::Px(px)) => e = e.max_w(px),
        Some(Length::Percent(p)) => e = e.max_w_frac(p / 100.0),
        _ => {}
    }
    match s.max_height {
        Some(Length::Px(px)) => e = e.max_h(px),
        Some(Length::Percent(p)) => e = e.max_h_frac(p / 100.0),
        _ => {}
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
    // flex-basis is the main size in the PARENT's direction, not
    // this node's own: a row container with basis 0 in a column
    // parent is height 0 + grow, not width 0 (that collapsed the
    // whole shell centre column). A non-zero basis goes through
    // Rune's flex_basis (after grow, which zeroes it); basis 0
    // keeps the explicit w/h(0) the shell chains rely on.
    match s.flex_basis {
        Some(Length::Px(px)) if px > 0.0 => e = e.flex_basis(px),
        Some(Length::Percent(p)) if p > 0.0 => {
            e = e.flex_basis_frac(p / 100.0)
        }
        Some(Length::Px(px)) => {
            if parent_row && s.width.is_none() {
                e = e.w(px);
            } else if !parent_row && s.height.is_none() && !is_root {
                e = e.h(px);
            }
        }
        _ => {}
    }
    match s.justify_content.as_deref() {
        Some("center") => e = e.justify_center(),
        Some("flex-end") | Some("end") => e = e.justify_end(),
        Some("space-between") => e = e.justify_between(),
        Some("space-around") => e = e.justify_around(),
        Some("space-evenly") => e = e.justify_evenly(),
        _ => {}
    }
    // flex-wrap: children that overflow the main size move to new
    // lines (export row: third button wraps centred under the
    // first two). Rune has the builder; it was never called.
    if matches!(s.flex_wrap.as_deref(), Some("wrap") | Some("wrap-reverse")) {
        e = e.flex_wrap();
    }
    e = match s.align_content.as_deref() {
        Some("center") => e.align_content(AlignContent::Center),
        Some("flex-start") | Some("start") => {
            e.align_content(AlignContent::FlexStart)
        }
        Some("flex-end") | Some("end") => {
            e.align_content(AlignContent::FlexEnd)
        }
        Some("space-between") => {
            e.align_content(AlignContent::SpaceBetween)
        }
        Some("space-around") => e.align_content(AlignContent::SpaceAround),
        Some("space-evenly") => e.align_content(AlignContent::SpaceEvenly),
        Some("stretch") => e.align_content(AlignContent::Stretch),
        _ => e,
    };
    e = match s.justify_items.as_deref() {
        Some("center") => e.justify_items(JustifyItems::Center),
        Some("flex-start") | Some("start") => {
            e.justify_items(JustifyItems::FlexStart)
        }
        Some("flex-end") | Some("end") => {
            e.justify_items(JustifyItems::FlexEnd)
        }
        Some("stretch") => e.justify_items(JustifyItems::Stretch),
        Some("baseline") => e.justify_items(JustifyItems::Baseline),
        _ => e,
    };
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
    // margin-inline: auto centres a width:100% + max-width box
    // (welcome column: 588px cap in an 800px shell). Without it
    // the capped box hugs the left edge (dx ~-122 cluster).
    if s.margin_inline_auto && !parent_row {
        e = e.self_center();
    }
    // Variant layers resolved canonically in surface-node (to_el_with).
    if let Some(bg) = hover_bgs.get(path.as_slice()) {
        e = e.hover(rcolor(*bg));
    }
    if n.kind == Kind::Text || inline_text.is_some() {
        e = e.font(text_style(n, &inh)).color(rcolor(inh.color));
        e = match s.white_space.as_deref() {
            Some("nowrap") | Some("pre") => e.nowrap(),
            _ => e.wrap(),
        };
        e = match inh.text_align.as_deref() {
            Some("center") => e.align(rune::Align::Center),
            Some("right") | Some("end") => e.align(rune::Align::End),
            Some("left") | Some("start") => e.align(rune::Align::Start),
            _ => e,
        };
        if s.text_overflow.as_deref() == Some("ellipsis") {
            e = e.truncate();
        }
        if let Some(n_lines) = inh.line_clamp {
            e = e.max_lines(n_lines as usize);
        }
    }
    if n.is_focusable() {
        e = e.focusable(true);
    }
    // Element identity: aria-label, own text, or direct text
    // children when this element is the text-bearing box (button,
    // heading/description box). Without it only the inner text
    // leaf carried the label, so geometry compared React's padded
    // button box against Rune's bare text box (dw -18, dh -8)
    // even though padding was in the layout.
    let direct_text: String = n.children.iter()
        .filter(|c| c.kind == Kind::Text
            && c.style.display.as_deref() != Some("none"))
        .filter_map(|c| c.text.as_deref())
        .collect::<Vec<_>>().join(" ");
    let all_text = !n.children.is_empty() && n.children.iter().all(|c| {
        c.kind == Kind::Text
            || c.style.display.as_deref() == Some("none")
            || (c.kind == Kind::Fragment && c.children.is_empty())
    });
    let label = n.attr_str("aria_label").map(|v| v.to_string())
        .or_else(|| n.text.clone())
        .or_else(|| {
            let interactive = matches!(n.kind,
                Kind::Button | Kind::Input | Kind::Toggle
                | Kind::Select | Kind::Slider);
            if (interactive || all_text) && !direct_text.trim().is_empty() {
                Some(direct_text.trim().to_string())
            } else { None }
        });
    if let Some(label) = label {
        e = e.label(label);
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
    if inline_text.is_some() {
        // Fragments already merged into the text element above.
        return e;
    }
    // Flatten transparent fragments / display:none first: children
    // participate in this node's layout directly.
    let mut flat: Vec<(&Node, Vec<usize>)> = Vec::new();
    flat_children(n, path, &mut flat);
    // One row definition (is_row): display:flex with no explicit
    // direction is a row, so a child's flex-basis is its width.
    // Re-deriving it here as kind/direction only made basis-0 label
    // spans in display:flex rows height 0 (sidebar labels clipped
    // to slivers).
    let child_row = is_row(n);
    let is_grid = s.display.as_deref() == Some("grid")
        || n.kind == Kind::Grid;
    if is_grid {
        let tracks = s.grid_template_columns.as_deref()
            .map(grid_track_specs)
            .unwrap_or_else(|| grid_track_specs("1fr"));
        let row_tracks = s.grid_template_rows.as_deref()
            .map(grid_track_specs);
        if tracks.len() <= 1
            && row_tracks.as_ref().map(|r| r.len()).unwrap_or(1) <= 1
            && flat.len() > 1
        {
            // Single-cell grid (grid-template-areas stack): every
            // child occupies the same cell, overlaying in order.
            for (c, cp) in &flat {
                let mut p = cp.clone();
                let child = to_el_inh::<S>(c, &inh, false, child_row, hover_bgs, &mut p);
                e = e.child(child.pin(Some(0.0), Some(0.0),
                                      Some(0.0), Some(0.0)));
            }
            return e;
        }
        // Native grid tracks. The old flex-row emulation centred
        // short cards in their row (row tops off by 17px), let an
        // incomplete last row grow across the full width (Zed
        // card at x414, desc w273), and sized fr columns by
        // content. Real tracks: equal minmax(0, 1fr) columns,
        // stretch alignment, empty trailing cells stay empty.
        let cols: Vec<GridTrack> = tracks.iter()
            .map(|t| rune_track(t)).collect();
        e = e.grid_columns(&cols);
        if let Some(rows) = &row_tracks {
            let rows: Vec<GridTrack> = rows.iter()
                .map(|t| rune_track(t)).collect();
            e = e.grid_rows(&rows);
        }
        for (c, cp) in &flat {
            let mut p = cp.clone();
            e = e.child(to_el_inh::<S>(
                c, &inh, false, true, hover_bgs, &mut p));
        }
        return e;
    }
    for (c, cp) in &flat {
        let mut p = cp.clone();
        e = e.child(to_el_inh::<S>(c, &inh, false, child_row, hover_bgs, &mut p));
    }
    e
}

/// CSS transform -> Rune affine matrix [a,b,c,d,tx,ty].
/// translate/scale/rotate/matrix with px lengths map exactly;
/// percent translates resolve against the element's own px size
/// when known. A percent translate of >=100% paints the box
/// entirely outside its layout box (the off-canvas skip-link
/// pattern, revealed by its focus variant): Rune has no percent
/// translate, so it renders hidden until the variant removes the
/// transform. Unparseable transforms stay named losses.
fn apply_transform(e: El, t: &str, s: &surface_node::Style) -> El {
    let t = t.trim();
    if t == "none" || t.is_empty() { return e; }
    let mut m = [1.0f32, 0.0, 0.0, 1.0, 0.0, 0.0];
    let mut rest = t;
    let mut off_canvas = false;
    while !rest.trim().is_empty() {
        let rest_t = rest.trim_start();
        let Some(open) = rest_t.find('(') else { return e };
        let name = &rest_t[..open];
        let Some(close) = rest_t[open..].find(')') else { return e };
        let args: Vec<&str> = rest_t[open + 1..open + close]
            .split(|c| c == ',' || c == ' ')
            .filter(|a| !a.is_empty()).collect();
        rest = &rest_t[open + close + 1..];
        let px = |a: &str, size: Option<f32>| -> Option<f32> {
            if let Some(p) = a.strip_suffix('%') {
                let p: f32 = p.parse().ok()?;
                if p.abs() >= 100.0 { return Some(f32::INFINITY * p.signum()); }
                size.map(|sz| p / 100.0 * sz)
            } else {
                a.strip_suffix("px").unwrap_or(a).parse().ok()
            }
        };
        let w = match s.width { Some(Length::Px(v)) => Some(v), _ => None };
        let h = match s.height { Some(Length::Px(v)) => Some(v), _ => None };
        let mul = |m: [f32; 6], n: [f32; 6]| [
            m[0] * n[0] + m[2] * n[1],
            m[1] * n[0] + m[3] * n[1],
            m[0] * n[2] + m[2] * n[3],
            m[1] * n[2] + m[3] * n[3],
            m[0] * n[4] + m[2] * n[5] + m[4],
            m[1] * n[4] + m[3] * n[5] + m[5],
        ];
        match name {
            "translate" | "translate3d" => {
                let (Some(x), Some(y)) = (
                    args.first().and_then(|a| px(a, w)),
                    args.get(1).map(|a| px(a, h)).unwrap_or(Some(0.0)),
                ) else { return e };
                if !x.is_finite() || !y.is_finite() { off_canvas = true; }
                else { m = mul(m, [1.0, 0.0, 0.0, 1.0, x, y]); }
            }
            "translateX" => {
                let Some(x) = args.first().and_then(|a| px(a, w))
                    else { return e };
                if !x.is_finite() { off_canvas = true; }
                else { m = mul(m, [1.0, 0.0, 0.0, 1.0, x, 0.0]); }
            }
            "translateY" => {
                let Some(y) = args.first().and_then(|a| px(a, h))
                    else { return e };
                if !y.is_finite() { off_canvas = true; }
                else { m = mul(m, [1.0, 0.0, 0.0, 1.0, 0.0, y]); }
            }
            "scale" | "scale3d" => {
                let Some(sx) = args.first().and_then(|a| a.parse::<f32>().ok())
                    else { return e };
                let sy = args.get(1).and_then(|a| a.parse::<f32>().ok())
                    .unwrap_or(sx);
                m = mul(m, [sx, 0.0, 0.0, sy, 0.0, 0.0]);
            }
            "scaleX" => {
                let Some(sx) = args.first().and_then(|a| a.parse::<f32>().ok())
                    else { return e };
                m = mul(m, [sx, 0.0, 0.0, 1.0, 0.0, 0.0]);
            }
            "scaleY" => {
                let Some(sy) = args.first().and_then(|a| a.parse::<f32>().ok())
                    else { return e };
                m = mul(m, [1.0, 0.0, 0.0, sy, 0.0, 0.0]);
            }
            "rotate" => {
                let Some(a) = args.first() else { return e };
                let rad = if let Some(d) = a.strip_suffix("deg") {
                    d.parse::<f32>().map(|d| d.to_radians()).ok()
                } else if let Some(r) = a.strip_suffix("rad") {
                    r.parse::<f32>().ok()
                } else if let Some(tn) = a.strip_suffix("turn") {
                    tn.parse::<f32>().map(|t| t * std::f32::consts::TAU).ok()
                } else { None };
                let Some(rad) = rad else { return e };
                let (sin, cos) = rad.sin_cos();
                m = mul(m, [cos, sin, -sin, cos, 0.0, 0.0]);
            }
            "matrix" => {
                if args.len() != 6 { return e; }
                let mut n = [0.0f32; 6];
                for (i, a) in args.iter().enumerate() {
                    let Ok(v) = a.parse::<f32>() else { return e };
                    n[i] = v;
                }
                m = mul(m, n);
            }
            _ => return e,
        }
    }
    if off_canvas { return e.opacity(0.0); }
    if m != [1.0, 0.0, 0.0, 1.0, 0.0, 0.0] {
        e.transform_matrix(m)
    } else {
        e
    }
}

/// Whether apply_transform maps this transform (else named loss).
fn transform_mapped(t: &str) -> bool {
    let t = t.trim();
    t == "none" || t.is_empty() || {
        let mut rest = t;
        let mut ok = true;
        while !rest.trim().is_empty() {
            let rest_t = rest.trim_start();
            let Some(open) = rest_t.find('(') else { ok = false; break };
            if !matches!(&rest_t[..open],
                "translate" | "translate3d" | "translateX" | "translateY"
                | "scale" | "scale3d" | "scaleX" | "scaleY" | "rotate"
                | "matrix") { ok = false; break; }
            let Some(close) = rest_t[open..].find(')') else {
                ok = false; break };
            rest = &rest_t[open + close + 1..];
        }
        ok
    }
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
    // Variant-extra losses report by class (same declaration on many
    // nodes = one named loss with its count), not per node.
    surface_node::resolve::dedupe_variant_extra_losses(out)
}

fn collect(n: &Node, out: &mut Vec<Loss>) {
    let s = &n.style;
    if s.shadow.as_deref().map(|sh| sh != "none" && parse_shadow(sh).is_none()).unwrap_or(false) {
        out.push(Loss::new("rune", "style/shadow", n,
            "box shadow not parseable into Rune shadow params".into()));
    }
    // extra/variants resolved canonically; dropped entries are reported
    // by losses_with accounting, remaining extra = dropped declarations.
    if s.flex_wrap.as_deref() == Some("wrap-reverse") {
        out.push(Loss::new("rune", "layout/flex-wrap", n,
            "flex-wrap: wrap-reverse rendered as wrap; reversed line order not mapped".into()));
    }
    for template in [&s.grid_template_columns, &s.grid_template_rows] {
        if let Some(t) = template {
            if t.contains('%') || t.contains("auto-fill")
                || t.contains("auto-fit") || t.contains("subgrid") {
                out.push(Loss::new("rune", "layout/grid", n, format!(
                    "grid template '{t}': percent/auto-fill/subgrid tracks approximated")));
            }
        }
    }
    if s.text_decoration.as_deref().map(|v| v.contains("underline")).unwrap_or(false) {
        out.push(Loss::new("rune", "style/text-decoration", n,
            "underline emitted; span-range underline wiring pending".into()));
    }
    if let Some(t) = &s.transform {
        if !transform_mapped(t) {
            out.push(Loss::new("rune", "style/transform", n,
                format!("transform '{t}' not mapped to a Rune affine")));
        }
    }
    if s.background_image.is_some() {
        out.push(Loss::new("rune", "style/background-image", n,
            "background-image/gradient emitted; Rune gradient mapping pending".into()));
    }
    if matches!(s.width, Some(Length::PercentPx(..)))
        || matches!(s.height, Some(Length::PercentPx(..)))
    {
        out.push(Loss::new("rune", "layout/percent-size", n,
            "calc(percent + px) size not mapped yet".into()));
    }
    match n.kind {
        Kind::Embed => out.push(Loss::new("rune", "embed", n,
            if embed_content(n).is_some() {
                format!("embed '{}' content rendered; editor \
                    interaction chrome (cursor/selection/gestures) \
                    not wired yet", n.embed_kind())
            } else {
                format!("embed '{}' rendered as named placeholder; \
                    no content props carried", n.embed_kind())
            })),
        Kind::Image => out.push(Loss::new("rune", "image", n,
            "image rendered as alt-text placeholder; Rune image loading not wired yet".into())),
        Kind::Icon => {
            if icon_shape(n, Color::rgb(255, 255, 255)).is_none() {
                out.push(Loss::new("rune", "icon", n,
                    "icon has no path data; rendered as name placeholder".into()));
            }
        }
        Kind::Input => out.push(Loss::new("rune", "control/input", n,
            "input rendered as labelled box; Rune text_input/TextEdit wiring pending".into())),
        Kind::Select | Kind::Slider => out.push(Loss::new("rune", "control", n,
            "select/slider rendered as labelled box; real Rune control wiring pending".into())),
        Kind::Overlay => out.push(Loss::new("rune", "layout/overlay", n,
            "overlay rendered in flow; Rune popup/overlay layer pending".into())),
        _ => {}
    }
    for c in &n.children {
        collect(c, out);
    }
}
