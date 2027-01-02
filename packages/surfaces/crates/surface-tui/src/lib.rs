//! ratatui renderer for the canonical node tree.
//!
//! Layout: flex row/col with gap/padding/margin, fixed/flex/auto sizing.
//! Px are quantised to cells with the shared tokens below (8px per column,
//! 16px per row — roughly a terminal cell at the app's base font). Anything
//! the TUI cannot render exactly is returned as a named `Loss`, never
//! silently dropped: radius, shadow, hover variants, motion, font size,
//! embeds and images all report.

use crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
use ratatui::buffer::Buffer;
use ratatui::layout::{Alignment, Rect};
use ratatui::style::{Color as RColor, Modifier, Style as RStyle};
use ratatui::widgets::{Block, Borders, Paragraph, Widget, Wrap};
use ratatui::Frame;
use surface_node::{
    animated_tree, embed_content, embed_text, resolved_tree, Color,
    DispatchEvent, Kind, Length, Loss, Node, NodeState, SurfaceEnv,
};

pub use ratatui::layout::Rect as TuiRect;

pub const PX_PER_COL: f32 = 8.0;
pub const PX_PER_ROW: f32 = 16.0;

pub fn cols(px: f32) -> u16 {
    ((px / PX_PER_COL).round() as i32).max(0) as u16
}
pub fn rows(px: f32) -> u16 {
    ((px / PX_PER_ROW).round() as i32).max(0) as u16
}
/// Padding/gap quantise down: 8px vertical padding is half a cell, and
/// rounding it up eats the content row it was meant to inset.
pub fn rows_floor(px: f32) -> u16 {
    ((px / PX_PER_ROW).floor() as i32).max(0) as u16
}

#[derive(Debug, Clone, PartialEq)]
pub struct Placed {
    pub path: Vec<usize>,
    pub rect: Rect,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Focusable {
    pub path: Vec<usize>,
    pub key: Option<String>,
    pub rect: Rect,
    pub handler: Option<String>,
}

#[derive(Debug, Default)]
pub struct Layout {
    pub placed: Vec<Placed>,
    pub focusables: Vec<Focusable>,
}

#[derive(Debug, Clone)]
pub struct TuiState {
    /// Index into Layout::focusables.
    pub focused: Option<usize>,
    /// Index into Layout::focusables currently hovered (mouse).
    pub hovered: Option<usize>,
    /// Environment variants resolve against (dark/viewport/container).
    /// Viewport defaults to the render area width in cells x PX_PER_COL
    /// when `viewport_width_px` is left at the SurfaceEnv default and the
    /// caller did not set it explicitly via `env_explicit`.
    pub env: SurfaceEnv,
    /// Animation clock: ms since mount. Keyframe animations (pulse,
    /// spin, enter...) are applied at this time; live renderers advance
    /// it per frame, snapshots pin it.
    pub time_ms: f32,
}

impl Default for TuiState {
    fn default() -> Self {
        TuiState { focused: None, hovered: None, env: SurfaceEnv::default(), time_ms: 0.0 }
    }
}

/// Resolve variants/extra for the whole tree under this state: focused and
/// hovered focusables get focus/hover variant layers applied.
fn resolve_for(root: &Node, state: &TuiState, lay: Option<&Layout>)
    -> (Node, Vec<(Vec<usize>, Vec<String>, Vec<(String, String)>)>) {
    let focused_path = lay.and_then(|l| state.focused
        .and_then(|i| l.focusables.get(i)).map(|f| f.path.clone()));
    let hovered_path = lay.and_then(|l| state.hovered
        .and_then(|i| l.focusables.get(i)).map(|f| f.path.clone()));
    let (resolved, accounting) =
        resolved_tree(root, &state.env, &|path, _| NodeState {
            focus: focused_path.as_deref() == Some(path),
            focus_visible: focused_path.as_deref() == Some(path),
            hover: hovered_path.as_deref() == Some(path),
            ..NodeState::default()
        });
    // Motion: keyframes applied at the state clock; unapplicable
    // animations join the dropped accounting as named losses.
    let (animated, motion_losses) =
        animated_tree(&resolved, state.time_ms, state.env.reduced_motion);
    let mut accounting = accounting;
    for (path, reason) in motion_losses {
        accounting.push((path, Vec::new(),
            vec![("animation".to_string(), reason)]));
    }
    (animated, accounting)
}

fn node_at<'a>(root: &'a Node, path: &[usize]) -> &'a Node {
    let mut n = root;
    for &i in path {
        n = &n.children[i];
    }
    n
}

fn is_row(n: &Node) -> bool {
    // CSS flex containers default to row (display:flex with no
    // flex-direction), same rule as the Rune surface.
    match n.style.flex_direction.as_deref() {
        Some("row") | Some("row-reverse") => true,
        Some("column") | Some("column-reverse") => false,
        _ => n.kind == Kind::Row || n.kind == Kind::Table
            || matches!(n.style.display.as_deref(),
                Some("flex") | Some("inline-flex")),
    }
}

fn is_container(n: &Node) -> bool {
    // Any node with children lays them out — including Button/Custom host
    // components whose label is a child text node (previously the button
    // rendered as an empty bordered box and its text was never placed).
    !n.children.is_empty()
        && !matches!(n.kind, Kind::Text | Kind::Icon | Kind::Image | Kind::Embed)
}

// Intrinsic size in cells, memoised by node identity: place() asks
// per child and each answer walks the subtree, which is exponential
// on deep fragment chains.
thread_local! {
    static INTRINSIC_CACHE: std::cell::RefCell<
        std::collections::HashMap<usize, (u16, u16)>> =
        std::cell::RefCell::new(std::collections::HashMap::new());
}

fn intrinsic(n: &Node) -> (u16, u16) {
    let key = n as *const Node as usize;
    INTRINSIC_CACHE.with(|c| {
        if let Some(v) = c.borrow().get(&key).copied() { return v; }
        let v = intrinsic_uncached(n);
        c.borrow_mut().insert(key, v);
        v
    })
}

fn intrinsic_uncached(n: &Node) -> (u16, u16) {
    let pad = n.style.padding.unwrap_or_default();
    let pw = cols(pad.left + pad.right);
    let ph = rows_floor(pad.top) + rows_floor(pad.bottom);
    let border = if n.style.border_width.unwrap_or(0.0) > 0.0 { 2 } else { 0 };
    let (mut w, mut h) = match n.kind {
        Kind::Text => {
            let t = n.text.as_deref().unwrap_or("");
            // Intrinsic = max-content (full length) for cross-axis
            // and align sizing; flex shrink floors at min-content
            // (longest word) in place(), so siblings are not starved.
            (t.chars().count() as u16, 1)
        }
        Kind::Button if n.children.is_empty() => {
            let t = n.text.as_deref().unwrap_or("");
            (t.chars().count() as u16, 1)
        }
        Kind::Input => (cols(160.0), 1),
        Kind::Toggle => (4, 1),
        Kind::Select => (cols(120.0), 1),
        Kind::Slider => (cols(120.0), 1),
        Kind::Icon => (2, 1),
        Kind::Image => (cols(96.0), rows(64.0)),
        Kind::Embed => (cols(320.0), rows(192.0)),
        _ => {
            if n.children.is_empty() {
                (0, 0)
            } else if is_row(n) {
                let flat = flat_kids(n);
                let gap = cols(n.style.gap.unwrap_or(0.0)) * (flat.len() as u16).saturating_sub(1);
                // Child intrinsics computed once: separate w/h passes
                // recompute the whole subtree per axis (exponential).
                let kids: Vec<(u16, u16)> =
                    flat.iter().map(|c| intrinsic(c)).collect();
                (
                    kids.iter().fold(gap, |a, k| a.saturating_add(k.0)),
                    kids.iter().map(|k| k.1).max().unwrap_or(0),
                )
            } else {
                let flat = flat_kids(n);
                let gap = rows_floor(n.style.gap.unwrap_or(0.0)) * (flat.len() as u16).saturating_sub(1);
                let kids: Vec<(u16, u16)> =
                    flat.iter().map(|c| intrinsic(c)).collect();
                (
                    kids.iter().map(|k| k.0).max().unwrap_or(0),
                    kids.iter().fold(gap, |a, k| a.saturating_add(k.1)),
                )
            }
        }
    };
    if let Some(Length::Px(px)) = n.style.width {
        w = cols(px);
    }
    if let Some(Length::Px(px)) = n.style.height {
        h = rows(px);
    }
    let mut w = w + pw + border;
    if let Some(Length::Px(px)) = n.style.max_width {
        w = w.min(cols(px));
    }
    if let Some(Length::Px(px)) = n.style.min_width {
        w = w.max(cols(px));
    }
    (w, h + ph + border)
}

/// Height in rows when laid out at `width` cells: wrapping text
/// takes as many rows as its wrapped lines (intrinsic height is
/// one row, which overlapped following content in narrow boxes).
fn height_at_width(n: &Node, width: u16) -> u16 {
    if let Some(Length::Px(px)) = n.style.height {
        return rows(px);
    }
    let pad = n.style.padding.unwrap_or_default();
    let border = if n.style.border_width.unwrap_or(0.0) > 0.0 { 2 } else { 0 };
    let inner_w = width
        .saturating_sub(cols(pad.left) + cols(pad.right) + border)
        .max(1);
    let content = match n.kind {
        Kind::Text => {
            let t = n.text.as_deref().unwrap_or("");
            if matches!(n.style.white_space.as_deref(),
                Some("nowrap") | Some("pre")) {
                1
            } else {
                // Greedy word wrap, same as paint.
                let mut lines = 1u16;
                let mut cur = 0usize;
                for word in t.split_whitespace() {
                    let wl = word.chars().count();
                    if cur == 0 {
                        cur = wl;
                    } else if cur + 1 + wl <= inner_w as usize {
                        cur += 1 + wl;
                    } else {
                        lines += 1;
                        cur = wl;
                    }
                    while cur > inner_w as usize {
                        lines += 1;
                        cur -= inner_w as usize;
                    }
                }
                lines
            }
        }
        _ if n.children.is_empty() => intrinsic(n).1
            .saturating_sub(rows_floor(pad.top) + rows_floor(pad.bottom)
                + border),
        _ if is_row(n) => flat_kids(n).iter()
            .map(|c| height_at_width(c, intrinsic(c).0.min(inner_w)))
            .max().unwrap_or(0),
        _ => {
            let flat = flat_kids(n);
            let gap = rows_floor(n.style.gap.unwrap_or(0.0))
                * (flat.len() as u16).saturating_sub(1);
            flat.iter().map(|c| {
                let cw = match c.style.width {
                    Some(Length::Px(px)) => cols(px),
                    _ => intrinsic(c).0.min(inner_w),
                };
                height_at_width(c, cw.max(1))
            }).fold(gap, |a, h| a.saturating_add(h))
        }
    };
    content + rows_floor(pad.top) + rows_floor(pad.bottom) + border
}


/// In-flow visible children with transparent fragments spliced in
/// (CSS box generation); display:none and absolute children leave
/// the flow. Paths are tracked separately in `place`.
fn flat_kids<'a>(n: &'a Node) -> Vec<&'a Node> {
    let mut out = Vec::new();
    fn rec<'a>(n: &'a Node, out: &mut Vec<&'a Node>) {
        for c in &n.children {
            if c.style.display.as_deref() == Some("none") { continue; }
            if matches!(c.style.position.as_deref(),
                Some("absolute") | Some("fixed")) { continue; }
            let s = &c.style;
            let transparent = (c.kind == Kind::Fragment
                || s.display.as_deref() == Some("contents"))
                && s.background.is_none() && s.width.is_none()
                && s.height.is_none() && s.padding.is_none()
                && s.margin.is_none() && s.gap.is_none()
                && s.flex_grow.is_none() && s.border_width.is_none()
                && s.position.is_none();
            if transparent { rec(c, out); } else { out.push(c); }
        }
    }
    rec(n, &mut out);
    out
}

fn flat_kids_paths<'a>(n: &'a Node, base: &[usize])
    -> Vec<(&'a Node, Vec<usize>)> {
    let mut out = Vec::new();
    fn rec<'a>(n: &'a Node, path: &mut Vec<usize>,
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
            if transparent { rec(c, path, out); }
            else { out.push((c, path.clone())); }
            path.pop();
        }
    }
    rec(n, &mut base.to_vec(), &mut out);
    out
}

/// Grid template -> column weights (fr, fixed px), same grammar as
/// the Rune surface.
fn grid_tracks(template: &str) -> Vec<(f32, Option<f32>)> {
    surface_node::grid_tracks(template)
}

fn shrink(r: Rect, dx: u16, dy: u16) -> Rect {
    Rect {
        x: r.x.saturating_add(dx),
        y: r.y.saturating_add(dy),
        width: r.width.saturating_sub(dx * 2),
        height: r.height.saturating_sub(dy * 2),
    }
}

fn inner_rect(n: &Node, r: Rect) -> Rect {
    let pad = n.style.padding.unwrap_or_default();
    let border = if n.style.border_width.unwrap_or(0.0) > 0.0 { 1 } else { 0 };
    Rect {
        x: r.x + border + cols(pad.left),
        y: r.y + border + rows_floor(pad.top),
        width: r
            .width
            .saturating_sub(border * 2 + cols(pad.left) + cols(pad.right)),
        height: r
            .height
            .saturating_sub(border * 2 + rows_floor(pad.top) + rows_floor(pad.bottom)),
    }
}

/// Lay out the tree into `area`. Grid is approximated as nested row/col
/// splits (named loss, see `losses`).
pub fn layout(root: &Node, area: Rect) -> Layout {
    layout_with(root, area, &TuiState::default())
}

pub fn layout_with(root: &Node, area: Rect, state: &TuiState) -> Layout {
    // Node addresses are reused across resolved trees; the intrinsic
    // cache is only valid within one layout pass.
    INTRINSIC_CACHE.with(|c| c.borrow_mut().clear());
    // First pass on the unresolved tree finds focusable paths so focus/
    // hover variant layers can resolve; second pass lays out the
    // resolved tree (variant padding/gap/display changes included).
    let mut first = Layout::default();
    place(root, area, &mut Vec::new(), &mut first);
    let (resolved, _) = resolve_for(root, state, Some(&first));
    let mut out = Layout::default();
    place(&resolved, area, &mut Vec::new(), &mut out);
    out
}

fn place(n: &Node, rect: Rect, path: &mut Vec<usize>, out: &mut Layout) {
    // Margin insets the node's own rect.
    let m = n.style.margin.unwrap_or_default();
    let rect = Rect {
        x: rect.x + cols(m.left),
        y: rect.y + rows_floor(m.top),
        width: rect.width.saturating_sub(cols(m.left) + cols(m.right)),
        height: rect.height.saturating_sub(rows_floor(m.top) + rows_floor(m.bottom)),
    };
    out.placed.push(Placed { path: path.clone(), rect });
    if n.is_focusable() {
        out.focusables.push(Focusable {
            path: path.clone(),
            key: n.key.clone(),
            rect,
            handler: n.handler_for(&["press", "click", "change"]).map(|s| s.to_string()),
        });
    }
    if !is_container(n) {
        return;
    }
    let inner = inner_rect(n, rect);
    let kids = flat_kids_paths(n, path);
    let is_abs = |c: &Node| matches!(c.style.position.as_deref(),
        Some("absolute") | Some("fixed"));
    // Absolutely-positioned children leave the flow and place by inset;
    // left+right / top+bottom stretch, right/bottom anchor the far edge.
    for (c, cp) in &kids {
        if !is_abs(c) { continue; }
        let ins = c.style.inset.unwrap_or_default();
        let off = |l: Option<Length>, total: u16, row_axis: bool| -> Option<u16> {
            match l {
                Some(Length::Px(px)) => Some(if row_axis { rows_floor(px) } else { cols(px) }),
                Some(Length::Percent(p)) => Some((total as f32 * p / 100.0) as u16),
                _ => None,
            }
        };
        let (iw, ih) = intrinsic(c);
        let left = off(ins.left, inner.width, false);
        let right = off(ins.right, inner.width, false);
        let top = off(ins.top, inner.height, true);
        let bottom = off(ins.bottom, inner.height, true);
        let w = match c.style.width {
            Some(Length::Px(px)) => cols(px),
            Some(Length::Percent(p)) => (inner.width as f32 * p / 100.0) as u16,
            _ if left.is_some() && right.is_some() =>
                inner.width.saturating_sub(left.unwrap() + right.unwrap()),
            _ => iw,
        }.min(inner.width);
        let h = match c.style.height {
            Some(Length::Px(px)) => rows(px),
            Some(Length::Percent(p)) => (inner.height as f32 * p / 100.0) as u16,
            _ if top.is_some() && bottom.is_some() =>
                inner.height.saturating_sub(top.unwrap() + bottom.unwrap()),
            _ => ih,
        }.min(inner.height);
        let x = match (left, right) {
            (Some(l), _) => inner.x + l,
            (None, Some(r)) => inner.x + inner.width.saturating_sub(r + w),
            _ => inner.x,
        };
        let y = match (top, bottom) {
            (Some(t), _) => inner.y + t,
            (None, Some(b)) => inner.y + inner.height.saturating_sub(b + h),
            _ => inner.y,
        };
        place(c, Rect { x, y, width: w, height: h },
            &mut cp.clone(), out);
    }
    let flow: Vec<&(&Node, Vec<usize>)> =
        kids.iter().filter(|(c, _)| !is_abs(c)).collect();
    // Grid: tracks are columns, children fill row-major; single track
    // stacks every child in the same cell (layout-stack overlay).
    if n.style.display.as_deref() == Some("grid") || n.kind == Kind::Grid {
        let tracks = n.style.grid_template_columns.as_deref()
            .map(grid_tracks).unwrap_or_else(|| vec![(1.0, None)]);
        if tracks.len() <= 1 {
            for (c, cp) in &flow {
                place(c, inner, &mut cp.clone(), out);
            }
            return;
        }
        let gap = cols(n.style.gap.unwrap_or(0.0));
        let fixed_w: u16 = tracks.iter()
            .filter_map(|(_, px)| px.map(cols)).sum();
        let fr_total: f32 = tracks.iter().map(|(fr, _)| fr).sum();
        let avail = inner.width
            .saturating_sub(fixed_w + gap * (tracks.len() as u16 - 1));
        let widths: Vec<u16> = tracks.iter().map(|(fr, px)| match px {
            Some(w) => cols(*w),
            None => if fr_total > 0.0 {
                (avail as f32 * fr / fr_total).floor() as u16
            } else { 0 },
        }).collect();
        let row_gap = rows_floor(n.style.gap.unwrap_or(0.0));
        let mut y = inner.y;
        for chunk in flow.chunks(tracks.len()) {
            let row_h = chunk.iter()
                .map(|(c, _)| intrinsic(c).1).max().unwrap_or(1)
                .min(inner.height.saturating_sub(y - inner.y).max(1));
            let mut x = inner.x;
            for (j, (c, cp)) in chunk.iter().enumerate() {
                place(c, Rect { x, y, width: widths[j], height: row_h },
                    &mut cp.clone(), out);
                x += widths[j] + gap;
            }
            y += row_h + row_gap;
            if y >= inner.y + inner.height { break; }
        }
        return;
    }
    let row = is_row(n);
    let gap = if row {
        cols(n.style.gap.unwrap_or(0.0))
    } else {
        rows_floor(n.style.gap.unwrap_or(0.0))
    };
    let main_total = if row { inner.width } else { inner.height };
    let gaps = gap * (flow.len() as u16).saturating_sub(1);
    // Main-axis base sizes: explicit > flex-basis > intrinsic.
    // Grow distributes the remainder on top of base; shrink absorbs
    // overflow proportionally to shrink*base (CSS flex).
    let mut bases: Vec<u16> = Vec::new();
    let mut flex_total = 0f32;
    for (c, _) in &flow {
        let explicit = if row { c.style.width } else { c.style.height };
        let grow = match explicit {
            Some(Length::Flex(f)) => f,
            _ => c.style.flex_grow.unwrap_or(0.0),
        };
        flex_total += grow;
        // flex-basis overrides the main size property (CSS flex):
        // flex-1 (basis 0) with height:100% is a grow item, not a
        // full-height fixed item crushing its siblings.
        let base = match c.style.flex_basis {
            Some(Length::Px(px)) =>
                if row { cols(px) } else { rows(px) },
            Some(Length::Percent(p)) =>
                (main_total as f32 * p / 100.0).round() as u16,
            _ => match explicit {
                Some(Length::Px(px)) =>
                    if row { cols(px) } else { rows(px) },
                Some(Length::Percent(p)) =>
                    (main_total as f32 * p / 100.0).round() as u16,
                _ if grow > 0.0 => 0,
                _ => {
                    let (iw, ih) = intrinsic(c);
                    if row { iw } else {
                        // Wrapping text height at the width it will
                        // actually get (max-width capped, else the
                        // column width), not one row.
                        let w = match c.style.max_width {
                            Some(Length::Px(px)) =>
                                cols(px).min(inner.width),
                            _ => iw.min(inner.width),
                        };
                        height_at_width(c, w.max(1)).max(ih)
                    }
                }
            },
        };
        bases.push(base);
    }
    let fixed: u16 = bases.iter().sum::<u16>() + gaps;
    let remaining = main_total.saturating_sub(fixed);
    let overflow = fixed.saturating_sub(main_total);
    let shrink_total: f32 = flow.iter().zip(&bases).map(|((c, _), b)| {
        c.style.flex_shrink.unwrap_or(1.0) * *b as f32
    }).sum();
    let mut cursor = if row { inner.x } else { inner.y };
    if flex_total == 0.0 && overflow == 0 {
        match n.style.justify_content.as_deref() {
            Some("center") => cursor += remaining / 2,
            Some("flex-end") | Some("end") => cursor += remaining,
            _ => {}
        }
    }
    let parent_align = n.style.align_items.as_deref().unwrap_or("stretch");
    for (idx, (c, cp)) in flow.iter().enumerate() {
        let grow = match if row { c.style.width } else { c.style.height } {
            Some(Length::Flex(f)) => f,
            _ => c.style.flex_grow.unwrap_or(0.0),
        };
        let mut main = bases[idx] as i32;
        if flex_total > 0.0 && grow > 0.0 {
            main += (remaining as f32 * grow / flex_total).floor() as i32;
        }
        if overflow > 0 && shrink_total > 0.0 {
            let share = c.style.flex_shrink.unwrap_or(1.0)
                * bases[idx] as f32 / shrink_total;
            main -= (overflow as f32 * share).ceil() as i32;
        }
        let (iw0, ih0) = intrinsic(c);
        let floor = if row {
            // min-content: longest word for text, intrinsic otherwise
            if c.kind == Kind::Text {
                c.text.as_deref().unwrap_or("").split_whitespace()
                    .map(|w| w.chars().count()).max().unwrap_or(0) as u16
            } else { iw0 }
        } else { ih0 };
        let main = main.max(0).max(
            if bases[idx] > 0 { (floor as i32).min(bases[idx] as i32) }
            else { 0 }) as u16;
        let (iw, ih) = intrinsic(c);
        let cross_total = if row { inner.height } else { inner.width };
        let cross_intrinsic = if row { ih } else { iw };
        let cross_explicit = match if row { c.style.height } else { c.style.width } {
            Some(Length::Px(px)) => Some(if row { rows(px) } else { cols(px) }),
            Some(Length::Percent(p)) => Some((cross_total as f32 * p / 100.0).round() as u16),
            _ => None,
        };
        let align = c.style.align_self.as_deref()
            .filter(|a| *a != "auto").unwrap_or(parent_align);
        let (cross, cross_off) = match cross_explicit {
            Some(s) => (s.min(cross_total), 0),
            None if align == "stretch" => (cross_total, 0),
            None => {
                let s = cross_intrinsic.min(cross_total);
                let off = match align {
                    "center" => cross_total.saturating_sub(s) / 2,
                    "flex-end" | "end" => cross_total.saturating_sub(s),
                    _ => 0,
                };
                (s, off)
            }
        };
        let child_rect = if row {
            Rect { x: cursor, y: inner.y + cross_off, width: main.min(inner.width), height: cross }
        } else {
            Rect { x: inner.x + cross_off, y: cursor, width: cross, height: main.min(inner.height) }
        };
        place(c, child_rect, &mut cp.clone(), out);
        cursor += main + gap;
    }
}

fn rcolor(c: Color) -> RColor {
    // Truecolor; terminals without it downgrade (named loss in `losses`).
    RColor::Rgb(c.r, c.g, c.b)
}

/// Opacity in cells: scale colour toward the (dark) terminal background.
/// Exact alpha compositing needs the cell beneath; named quantisation.
fn dim(c: Color, opacity: Option<f32>) -> Color {
    match opacity {
        Some(o) if o < 1.0 => Color {
            r: (c.r as f32 * o) as u8, g: (c.g as f32 * o) as u8,
            b: (c.b as f32 * o) as u8, ..c
        },
        _ => c,
    }
}

#[derive(Clone, Copy, Default)]
struct Inherited {
    color: Option<Color>,
    font_weight: Option<u16>,
    italic: bool,
    /// text-align inherits (welcome centre alignment): 1 centre, 2 right.
    text_align: u8,
}

fn node_style(n: &Node, focused: bool, inh: Inherited) -> RStyle {
    let mut s = RStyle::default();
    let color = n.style.color.map(|c| c.resolve(inh.color)).or(inh.color);
    if let Some(c) = color {
        s = s.fg(rcolor(dim(c, n.style.opacity)));
    }
    if let Some(c) = n.style.background {
        s = s.bg(rcolor(dim(c.resolve(color), n.style.opacity)));
    }
    if n.style.font_weight.or(inh.font_weight).unwrap_or(400) >= 600 {
        s = s.add_modifier(Modifier::BOLD);
    }
    if inh.italic || n.style.font_style.as_deref() == Some("italic") {
        s = s.add_modifier(Modifier::ITALIC);
    }
    if n.style.text_decoration.as_deref()
        .map(|v| v.contains("underline")).unwrap_or(false) {
        s = s.add_modifier(Modifier::UNDERLINED);
    }
    if focused {
        s = s.add_modifier(Modifier::REVERSED);
    }
    s
}

fn leaf_text(n: &Node) -> String {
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
        Kind::Slider => {
            let v = n.attrs.get("value").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let filled = (v.clamp(0.0, 1.0) * 10.0).round() as usize;
            format!("[{}{}]", "#".repeat(filled), "-".repeat(10 - filled))
        }
        Kind::Icon => format!("<{}>", n.attr_str("name").unwrap_or("icon")),
        Kind::Image => format!("[image: {}]", n.attr_str("alt").unwrap_or("")),
        Kind::Embed => match embed_text(n) {
            // Real content lines (monaco value, tiptap doc, xterm
            // buffer, xyflow nodes/edges) render as text.
            Some(lines) => lines.join("\n"),
            None => format!(
                "[embed: {} — not renderable in TUI, named loss]",
                n.embed_kind()),
        },
        Kind::Custom => format!("[custom: {}]", n.attr_str("name").unwrap_or("")),
        _ => n.text.clone().unwrap_or_default(),
    }
}

/// Render into a ratatui frame; returns the layout used (for hit-testing).
pub fn render(f: &mut Frame, area: Rect, root: &Node, state: &TuiState) -> Layout {
    let lay = layout_with(root, area, state);
    let buf = f.buffer_mut();
    render_buffer(buf, root, &lay, state);
    lay
}

pub fn render_buffer(buf: &mut Buffer, root_in: &Node, lay: &Layout, state: &TuiState) {
    let (resolved, accounting) = resolve_for(root_in, state, Some(lay));
    let root = &resolved;
    // Paths whose focus variant layer applied: resolved style already
    // shows focus, so the generic REVERSED indicator would double-apply.
    let focus_styled: std::collections::HashSet<Vec<usize>> = accounting.iter()
        .filter(|(_, applied, _)| applied.iter()
            .any(|a| a == "focus" || a == "focus-visible"))
        .map(|(p, _, _)| p.clone()).collect();
    let focused_path = state
        .focused
        .and_then(|i| lay.focusables.get(i))
        .map(|f| f.path.clone());
    // Placed is preorder: parents precede children, so inheritance can be
    // threaded by path prefix.
    let mut inherited: std::collections::HashMap<Vec<usize>, Inherited> =
        std::collections::HashMap::new();
    for p in &lay.placed {
        let n = node_at(root, &p.path);
        let parent_inh = if p.path.is_empty() { Inherited::default() }
            else { inherited.get(&p.path[..p.path.len() - 1]).copied().unwrap_or_default() };
        let inh = Inherited {
            color: n.style.color.map(|c| c.resolve(parent_inh.color)).or(parent_inh.color),
            font_weight: n.style.font_weight.or(parent_inh.font_weight),
            italic: n.style.font_style.as_deref()
                .map(|v| v == "italic" || v == "oblique").unwrap_or(parent_inh.italic),
            text_align: match n.style.text_align.as_deref() {
                Some("center") => 1,
                Some("right") | Some("end") => 2,
                Some(_) => 0,
                None => parent_inh.text_align,
            },
        };
        inherited.insert(p.path.clone(), inh);
        // Overflow content clips to the buffer (CSS overflow at the
        // viewport edge), never panics.
        let bounds = buf.area;
        let rect = Rect {
            x: p.rect.x.min(bounds.x + bounds.width),
            y: p.rect.y.min(bounds.y + bounds.height),
            width: p.rect.width.min(
                (bounds.x + bounds.width).saturating_sub(p.rect.x)),
            height: p.rect.height.min(
                (bounds.y + bounds.height).saturating_sub(p.rect.y)),
        };
        if rect.width == 0 || rect.height == 0 {
            continue;
        }
        if n.style.visibility.as_deref() == Some("hidden") {
            continue;
        }
        // Off-canvas transform (translateY(-200%) skip link): painted
        // entirely outside its layout box until a focus variant
        // removes the transform.
        if let Some(t) = &n.style.transform {
            let off = ["translateX(", "translateY(", "translate("]
                .iter().any(|f| {
                    t.split(f).nth(1)
                        .map(|rest| rest.split(|c| c == ',' || c == ')')
                            .filter_map(|a| a.trim().strip_suffix('%'))
                            .filter_map(|a| a.parse::<f32>().ok())
                            .any(|p| p.abs() >= 100.0))
                        .unwrap_or(false)
                });
            if off { continue; }
        }
        let focused = focused_path.as_deref() == Some(p.path.as_slice())
            && !focus_styled.contains(&p.path);
        let style = node_style(n, focused, parent_inh);
        // Background fill.
        if n.style.background.is_some() || focused {
            for y in rect.y..rect.y + rect.height {
                for x in rect.x..rect.x + rect.width {
                    if let Some(cell) = buf.cell_mut((x, y)) {
                        cell.set_style(style);
                    }
                }
            }
        }
        let mut area = rect;
        if n.style.border_width.unwrap_or(0.0) > 0.0 {
            let mut bs = RStyle::default();
            if let Some(c) = n.style.border_color.or(n.style.color) {
                bs = bs.fg(rcolor(c));
            }
            if focused {
                bs = bs.add_modifier(Modifier::BOLD);
            }
            Block::default()
                .borders(Borders::ALL)
                .border_style(bs)
                .render(area, buf);
            area = shrink(area, 1, 1);
        }
        if !is_container(n) {
            // Empty background box (skeleton): fill with solid blocks in
            // the background colour so it is visible in a real terminal
            // and in the plain-text snapshot alike.
            if n.text.is_none() && n.children.is_empty()
                && n.kind == Kind::Box {
                if let Some(bg) = n.style.background {
                    let fill = RStyle::default().fg(rcolor(dim(bg, n.style.opacity)));
                    for y in area.y..area.y + area.height {
                        for x in area.x..area.x + area.width {
                            if let Some(cell) = buf.cell_mut((x, y)) {
                                cell.set_symbol("█").set_style(fill);
                            }
                        }
                    }
                    continue;
                }
            }
            let mut text = leaf_text(n);
            text = match n.style.text_transform.as_deref() {
                Some("uppercase") => text.to_uppercase(),
                Some("lowercase") => text.to_lowercase(),
                Some("capitalize") => text.split(' ')
                    .map(|w| { let mut ch = w.chars();
                        match ch.next() { Some(f) => f.to_uppercase().collect::<String>() + ch.as_str(),
                            None => String::new() } })
                    .collect::<Vec<_>>().join(" "),
                _ => text,
            };
            if !text.is_empty() && area.width > 0 && area.height > 0 {
                let nowrap = matches!(n.style.white_space.as_deref(),
                    Some("nowrap") | Some("pre"));
                if nowrap && n.style.text_overflow.as_deref() == Some("ellipsis")
                    && text.chars().count() > area.width as usize && area.width > 1 {
                    text = text.chars().take(area.width as usize - 1).collect::<String>() + "…";
                }
                let align = match inh.text_align {
                    1 => Alignment::Center,
                    2 => Alignment::Right,
                    _ => Alignment::Left,
                };
                let mut para = Paragraph::new(text).style(style).alignment(align);
                if !nowrap {
                    para = para.wrap(Wrap { trim: false });
                }
                para.render(area, buf);
            }
        }
    }
}

/// Headless snapshot: render to a TestBackend and return plain text rows.
/// This is the TUI evidence artefact (surfaces/snapshots/).
pub fn snapshot_text(root: &Node, width: u16, height: u16, state: &TuiState) -> String {
    let backend = ratatui::backend::TestBackend::new(width, height);
    let mut term = ratatui::Terminal::new(backend).unwrap();
    term.draw(|f| {
        let area = f.area();
        render(f, area, root, state);
    })
    .unwrap();
    let buf = term.backend().buffer().clone();
    let mut out = String::new();
    for y in 0..height {
        let mut line = String::new();
        for x in 0..width {
            line.push_str(buf[(x, y)].symbol());
        }
        out.push_str(line.trim_end());
        out.push('\n');
    }
    out
}

/// Named losses for rendering this tree in the TUI.
pub fn losses(root: &Node) -> Vec<Loss> {
    losses_with(root, &TuiState::default())
}

pub fn losses_with(root: &Node, state: &TuiState) -> Vec<Loss> {
    let lay = layout_with(root, Rect::new(0, 0, 200, 60), state);
    let (resolved, accounting) = resolve_for(root, state, Some(&lay));
    let mut out = Vec::new();
    for (path, _, dropped) in &accounting {
        let n = node_at(root, path);
        for (what, reason) in dropped {
            out.push(Loss::new("tui", "style/variant-extra", n,
                format!("'{what}' not applied: {reason}")));
        }
    }
    collect_losses(&resolved, &mut out);
    // Variant-extra losses report by class (same declaration on many
    // nodes = one named loss with its count), not per node.
    surface_node::resolve::dedupe_variant_extra_losses(out)
}

fn collect_losses(n: &Node, out: &mut Vec<Loss>) {
    let s = &n.style;
    if s.border_radius.unwrap_or(0.0) > 0.0 {
        out.push(Loss::new("tui", "style/border-radius", n,
            "border radius dropped; square cell corners".into()));
    }
    if s.shadow.is_some() {
        out.push(Loss::new("tui", "style/shadow", n, "box shadow dropped".into()));
    }
    if s.font_size.is_some() {
        out.push(Loss::new("tui", "style/font-size", n,
            "font size dropped; weight >= 600 maps to bold".into()));
    }
    if s.background.is_some() || s.color.is_some() {
        out.push(Loss::new("tui", "style/truecolor", n,
            "truecolor emitted; terminals without it downgrade to ANSI-256/16".into()));
    }
    if s.opacity.map(|o| o < 1.0).unwrap_or(false) {
        out.push(Loss::new("tui", "style/opacity", n,
            "opacity applied as colour scaling toward terminal background; exact alpha compositing not available in cells".into()));
    }
    // extra/variants were resolved canonically; remaining extra entries
    // are the dropped ones, already reported by losses_with accounting.
    if s.flex_wrap.as_deref().map(|v| v != "nowrap").unwrap_or(false) {
        out.push(Loss::new("tui", "layout/flex-wrap", n,
            "flex-wrap emitted; TUI layout does not wrap flex lines yet".into()));
    }
    if s.transform.is_some() {
        out.push(Loss::new("tui", "style/transform", n, "transform dropped in cells".into()));
    }
    if s.background_image.is_some() {
        out.push(Loss::new("tui", "style/background-image", n,
            "background-image/gradient dropped in cells".into()));
    }
    if s.line_height.is_some() || s.line_height_ratio.is_some() {
        out.push(Loss::new("tui", "style/line-height", n,
            "line-height quantised to cell rows".into()));
    }
    match n.kind {
        Kind::Embed => out.push(Loss::new("tui", "embed", n,
            if embed_content(n).is_some() {
                format!("embed '{}' content rendered as text; editor \
                    interaction chrome not available in TUI",
                    n.embed_kind())
            } else {
                format!("embed '{}' rendered as named placeholder; \
                    no content props carried", n.embed_kind())
            })),
        Kind::Image => out.push(Loss::new("tui", "image", n,
            "image rendered as alt-text placeholder".into())),
        Kind::Grid => out.push(Loss::new("tui", "layout/grid", n,
            "grid approximated as nested flex splits".into())),
        Kind::Overlay => out.push(Loss::new("tui", "layout/overlay", n,
            "overlay rendered in flow; no floating layer in this renderer".into())),
        _ => {}
    }
    for c in &n.children {
        collect_losses(c, out);
    }
}

/// Keyboard: Tab/BackTab move focus (returns None), Enter/Space press the
/// focused node, printable chars go to a focused input as Change, Esc and
/// other keys surface as Key events for the runtime.
pub fn on_key(
    root: &Node,
    lay: &Layout,
    state: &mut TuiState,
    ev: KeyEvent,
) -> Option<DispatchEvent> {
    // Compound-primitive keyboard map: `keydown:<key>` handlers on
    // the focused node or its ancestors (roving highlight, typeahead,
    // dismiss, slider step, resize) dispatch as press actions.
    let focused_path = state.focused
        .and_then(|i| lay.focusables.get(i))
        .map(|f| f.path.clone());
    if let Some(path) = &focused_path {
        let key_name = match ev.code {
            KeyCode::Down => Some("ArrowDown".to_string()),
            KeyCode::Up => Some("ArrowUp".to_string()),
            KeyCode::Left => Some("ArrowLeft".to_string()),
            KeyCode::Right => Some("ArrowRight".to_string()),
            KeyCode::Home => Some("Home".to_string()),
            KeyCode::End => Some("End".to_string()),
            KeyCode::PageUp => Some("PageUp".to_string()),
            KeyCode::PageDown => Some("PageDown".to_string()),
            KeyCode::Esc => Some("Escape".to_string()),
            KeyCode::Enter => Some("Enter".to_string()),
            KeyCode::Char(c)
                if !ev.modifiers.contains(KeyModifiers::CONTROL) =>
                Some(c.to_string()),
            _ => None,
        };
        let typing = node_at(root, path).kind == Kind::Input
            && matches!(ev.code, KeyCode::Char(_));
        if let Some(name) = key_name.filter(|_| !typing) {
            let event = format!("keydown:{}", name);
            for len in (0..=path.len()).rev() {
                let n = node_at(root, &path[..len]);
                if let Some(h) = n.handlers.iter()
                    .find(|h| h.event == event) {
                    return Some(DispatchEvent::Press {
                        key: n.key.clone(),
                        handler: h.name.clone(),
                    });
                }
            }
        }
        // Focus trap: Tab cycles only focusables inside the trap.
        if matches!(ev.code, KeyCode::Tab | KeyCode::BackTab) {
            let trap = (0..=path.len()).rev().find(|&len| {
                node_at(root, &path[..len]).attrs.get("data-focus-trap")
                    .and_then(|v| v.as_bool()).unwrap_or(false)
            });
            if let Some(trap_len) = trap {
                let inside: Vec<usize> = lay.focusables.iter()
                    .enumerate()
                    .filter(|(_, f)| f.path.len() >= trap_len
                        && f.path[..trap_len] == path[..trap_len])
                    .map(|(i, _)| i).collect();
                if !inside.is_empty() {
                    let cur = state.focused
                        .and_then(|i| inside.iter().position(|x| *x == i))
                        .unwrap_or(0);
                    let next = if ev.code == KeyCode::Tab {
                        (cur + 1) % inside.len()
                    } else {
                        (cur + inside.len() - 1) % inside.len()
                    };
                    state.focused = Some(inside[next]);
                    return None;
                }
            }
        }
    }
    match ev.code {
        KeyCode::Tab => {
            if !lay.focusables.is_empty() {
                state.focused = Some(match state.focused {
                    None => 0,
                    Some(i) => (i + 1) % lay.focusables.len(),
                });
            }
            None
        }
        KeyCode::BackTab => {
            if !lay.focusables.is_empty() {
                state.focused = Some(match state.focused {
                    None | Some(0) => lay.focusables.len() - 1,
                    Some(i) => i - 1,
                });
            }
            None
        }
        KeyCode::Enter | KeyCode::Char(' ') => {
            let f = state.focused.and_then(|i| lay.focusables.get(i))?;
            let n = node_at(root, &f.path);
            if n.kind == Kind::Input && ev.code == KeyCode::Char(' ') {
                return change_event(n, f, " ");
            }
            f.handler.clone().map(|handler| DispatchEvent::Press {
                key: f.key.clone(),
                handler,
            })
        }
        KeyCode::Char(c) if !ev.modifiers.contains(KeyModifiers::CONTROL) => {
            let f = state.focused.and_then(|i| lay.focusables.get(i))?;
            let n = node_at(root, &f.path);
            if n.kind == Kind::Input {
                let mut s = c.to_string();
                change_event(n, f, &std::mem::take(&mut s))
            } else {
                Some(DispatchEvent::Key {
                    key: f.key.clone(),
                    handler: n.handler_for(&["key"]).map(|s| s.to_string()),
                    code: c.to_string(),
                })
            }
        }
        other => Some(DispatchEvent::Key {
            key: state.focused.and_then(|i| lay.focusables.get(i)).and_then(|f| f.key.clone()),
            handler: None,
            code: format!("{other:?}"),
        }),
    }
}

fn change_event(n: &Node, f: &Focusable, appended: &str) -> Option<DispatchEvent> {
    let handler = n.handler_for(&["change"])?.to_string();
    let value = format!("{}{}", n.attr_str("value").unwrap_or(""), appended);
    Some(DispatchEvent::Change {
        key: f.key.clone(),
        handler,
        value: serde_json::Value::String(value),
    })
}

/// Mouse: left click focuses and presses the topmost focusable under it.
pub fn on_mouse(
    lay: &Layout,
    state: &mut TuiState,
    ev: MouseEvent,
) -> Option<DispatchEvent> {
    on_mouse_in(None, lay, state, ev)
}

/// Mouse with the tree: a click outside an open popup carrying
/// `data-dismiss-outside` dispatches its dismiss action first
/// (compound outside-press dismiss); otherwise as on_mouse.
pub fn on_mouse_in(
    root: Option<&Node>,
    lay: &Layout,
    state: &mut TuiState,
    ev: MouseEvent,
) -> Option<DispatchEvent> {
    if ev.kind != MouseEventKind::Down(MouseButton::Left) {
        return None;
    }
    if let Some(root) = root {
        for p in &lay.placed {
            let n = node_at(root, &p.path);
            if let Some(id) = n.attr_str("data-dismiss-outside") {
                let inside = ev.column >= p.rect.x
                    && ev.column < p.rect.x + p.rect.width
                    && ev.row >= p.rect.y
                    && ev.row < p.rect.y + p.rect.height;
                if !inside && !n.children.is_empty() {
                    return Some(DispatchEvent::Press {
                        key: n.key.clone(),
                        handler: id.to_string(),
                    });
                }
            }
        }
    }
    // Last placed wins (paint order).
    let (idx, f) = lay
        .focusables
        .iter()
        .enumerate()
        .rev()
        .find(|(_, f)| {
            ev.column >= f.rect.x
                && ev.column < f.rect.x + f.rect.width
                && ev.row >= f.rect.y
                && ev.row < f.rect.y + f.rect.height
        })?;
    state.focused = Some(idx);
    f.handler.clone().map(|handler| DispatchEvent::Press {
        key: f.key.clone(),
        handler,
    })
}

/// Hand-written tree resembling a DockFlow window: title/toolbar row,
/// sidebar + editor area with a Monaco embed, status bar. Shared by the
/// snapshot test and the snapshot example so evidence cannot drift.
pub fn dockflow_like_tree() -> Node {
    serde_json::from_str(include_str!("../fixtures/app-shell.json"))
        .expect("fixture parses")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crossterm::event::KeyEventKind;

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent { code, modifiers: KeyModifiers::NONE, kind: KeyEventKind::Press, state: crossterm::event::KeyEventState::NONE }
    }

    #[test]
    fn snapshot_shows_sidebar_toolbar_embed() {
        let tree = dockflow_like_tree();
        let state = TuiState { focused: Some(0), ..TuiState::default() };
        let snap = snapshot_text(&tree, 100, 30, &state);
        println!("{snap}");
        for needle in ["DockFlow", "Search", "Explorer", "src/main.ts", "embed: monaco", "Ready"] {
            assert!(snap.contains(needle), "snapshot missing {needle:?}\n{snap}");
        }
    }

    #[test]
    fn focus_order_and_press_dispatch() {
        let tree = dockflow_like_tree();
        let lay = layout(&tree, Rect::new(0, 0, 100, 30));
        let keys: Vec<_> = lay.focusables.iter().filter_map(|f| f.key.clone()).collect();
        assert!(keys.contains(&"search".to_string()), "{keys:?}");
        let mut state = TuiState::default();
        assert!(on_key(&tree, &lay, &mut state, key(KeyCode::Tab)).is_none());
        assert_eq!(state.focused, Some(0));
        let ev = on_key(&tree, &lay, &mut state, key(KeyCode::Enter));
        assert!(matches!(ev, Some(DispatchEvent::Press { .. })), "{ev:?}");
    }

    #[test]
    fn losses_are_named() {
        let tree = dockflow_like_tree();
        let ls = losses(&tree);
        let constructs: Vec<_> = ls.iter().map(|l| l.construct.as_str()).collect();
        assert!(constructs.contains(&"embed"), "{constructs:?}");
        assert!(constructs.contains(&"style/border-radius"), "{constructs:?}");
        assert!(constructs.contains(&"style/truecolor"), "{constructs:?}");
    }

    #[test]
    fn absolute_inset_ellipsis_uppercase() {
        let tree: Node = serde_json::from_str(r#"{
          "kind":"col","children":[
            {"kind":"text","text":"hello world this is long",
             "style":{"white_space":"nowrap","text_overflow":"ellipsis",
                      "text_transform":"uppercase"}},
            {"kind":"text","text":"pinned",
             "style":{"position":"absolute",
                      "inset":{"left":{"unit":"px","value":16},
                               "top":{"unit":"px","value":32}}}}]}"#).unwrap();
        let snap = snapshot_text(&tree, 12, 4, &TuiState::default());
        assert!(snap.contains("HELLO WORLD…"), "{snap}");
        assert!(snap.lines().nth(2).map(|l| l.contains("pinned")).unwrap_or(false), "{snap}");
    }

    #[test]
    fn mouse_click_presses() {
        let tree = dockflow_like_tree();
        let lay = layout(&tree, Rect::new(0, 0, 100, 30));
        let f = lay.focusables.iter().find(|f| f.key.as_deref() == Some("search")).unwrap();
        let ev = MouseEvent {
            kind: MouseEventKind::Down(MouseButton::Left),
            column: f.rect.x,
            row: f.rect.y,
            modifiers: KeyModifiers::NONE,
        };
        let mut state = TuiState::default();
        let out = on_mouse(&lay, &mut state, ev);
        assert!(matches!(out, Some(DispatchEvent::Press { ref handler, .. }) if handler == "openSearch"), "{out:?}");
    }
    #[test]
    fn button_child_text_and_skeleton_blocks_drawn() {
        // PanelLoading shape: skeleton bg boxes + button with child text.
        let tree: Node = serde_json::from_str(r#"{
          "kind":"col","style":{"gap":10,"padding":{"top":14,"right":14,"bottom":14,"left":14}},
          "children":[
            {"kind":"box","style":{"width":{"unit":"px","value":196},
              "height":{"unit":"px","value":28},
              "background":{"r":38,"g":38,"b":38},"border_radius":5.25}},
            {"kind":"button","key":"cancel",
             "style":{"border_width":1,"border_color":{"r":60,"g":60,"b":60},
                      "padding":{"top":2,"right":9,"bottom":2,"left":9},
                      "variants":{"hover":{"background":{"r":50,"g":50,"b":50}},
                                  "focus-visible":{"border_color":{"r":200,"g":200,"b":200}}}},
             "handlers":[{"event":"press","name":"onCancel"}],
             "children":[{"kind":"text","text":"Cancel loading"}]}]}"#).unwrap();
        let snap = snapshot_text(&tree, 80, 24, &TuiState::default());
        assert!(snap.contains("Cancel loading"), "{snap}");
        assert!(snap.contains("█"), "skeleton blocks missing\n{snap}");
        // Focus variant resolves: focused button border colour applied,
        // no variant loss for hover/focus-visible layers.
        let lay = layout(&tree, Rect::new(0, 0, 80, 24));
        assert_eq!(lay.focusables.len(), 1);
        let state = TuiState { focused: Some(0), hovered: Some(0),
            ..TuiState::default() };
        let ls = losses_with(&tree, &state);
        assert!(!ls.iter().any(|l| l.construct == "style/variant-extra"),
            "{ls:?}");
        let snap2 = snapshot_text(&tree, 80, 24, &state);
        assert!(snap2.contains("Cancel loading"), "{snap2}");
    }

    #[test]
    fn pulse_animation_dims_skeleton_at_mid_cycle() {
        // Skeleton shape: animate-pulse + transition longhands.
        let tree: Node = serde_json::from_str(r#"{"kind":"col","children":[
            {"kind":"box","style":{"width":{"unit":"px","value":196},
              "height":{"unit":"px","value":28},
              "background":{"r":38,"g":38,"b":38},
              "animation":"pulse 2s cubic-bezier(0.4,0,0.6,1) infinite",
              "extra":{"transition-property":"background-color",
                       "transition-duration":"120ms"}}}]}"#).unwrap();
        let fg_at = |t: f32| {
            let state = TuiState { time_ms: t, ..TuiState::default() };
            let lay = layout_with(&tree, Rect::new(0, 0, 80, 24), &state);
            let mut buf = Buffer::empty(Rect::new(0, 0, 80, 24));
            render_buffer(&mut buf, &tree, &lay, &state);
            buf[(0, 0)].fg
        };
        assert_eq!(fg_at(0.0), RColor::Rgb(38, 38, 38));
        // Mid-cycle pulse opacity 0.5 -> colour scaled to ~19.
        assert_eq!(fg_at(1000.0), RColor::Rgb(19, 19, 19));
        // Transition longhands fold to a spec: no motion loss.
        let ls = losses(&tree);
        assert!(!ls.iter().any(|l| l.message.contains("transition")),
            "{ls:?}");
    }

    #[test]
    fn dark_and_breakpoint_variants_apply_in_tui() {
        let tree: Node = serde_json::from_str(r#"{
          "kind":"col","children":[
            {"kind":"text","text":"wide-dark",
             "style":{"variants":{"dark:md":{"color":{"r":1,"g":2,"b":3}}}}},
            {"kind":"text","text":"narrow",
             "style":{"variants":{"max-md":{"color":{"r":9,"g":9,"b":9}}}}}] }"#).unwrap();
        // Default env: dark, viewport 1280 -> dark:md applies, max-md inactive.
        let ls = losses(&tree);
        assert!(!ls.iter().any(|l| l.construct == "style/variant-extra"),
            "{ls:?}");
    }
    #[test]
    fn fragment_splice_display_none_grid_and_basis() {
        // Fragment inside a row: children lay out as row items, not a
        // stacked column; display:none generates nothing; grid tracks
        // are columns; flex-basis is the base size.
        let tree: Node = serde_json::from_str(r#"{"kind":"col","children":[
          {"kind":"row","children":[
            {"kind":"fragment","children":[
              {"kind":"text","text":"left"},
              {"kind":"box","style":{"flex_grow":1},"children":[
                {"kind":"text","text":"welcome"}]},
              {"kind":"text","text":"right"}]},
            {"kind":"text","text":"hidden",
             "style":{"display":"none"}}]},
          {"kind":"grid","style":{"display":"grid",
             "grid_template_columns":"repeat(2, minmax(0, 1fr))"},
           "children":[
             {"kind":"text","text":"cell-a"},
             {"kind":"text","text":"cell-b"}]},
          {"kind":"row","children":[
            {"kind":"box","style":{"flex_basis":{"unit":"px","value":80}},
             "children":[{"kind":"text","text":"basis"}]},
            {"kind":"box","style":{"flex_grow":1},"children":[
              {"kind":"text","text":"grow"}]}]}]}"#).unwrap();
        let snap = snapshot_text(&tree, 60, 10, &TuiState::default());
        let lines: Vec<&str> = snap.lines().collect();
        assert!(lines[0].contains("left") && lines[0].contains("welcome")
            && lines[0].contains("right"), "{snap}");
        assert!(!snap.contains("hidden"), "{snap}");
        assert!(lines.iter().any(|l| l.contains("cell-a")
            && l.contains("cell-b")), "{snap}");
        assert!(lines.iter().any(|l| l.contains("basis")
            && l.contains("grow")), "{snap}");
    }
    #[test]
    fn shell_tree_snapshot_shows_welcome_and_sidebar() {
        std::thread::Builder::new().stack_size(256 << 20)
            .spawn(shell_tree_inner).unwrap().join().unwrap();
    }
    fn shell_tree_inner() {
        let json = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../../.dev/snapshots/shell.tree.json")).unwrap();
        let tree: Node = serde_json::from_str(&json).unwrap();
        let mut env = SurfaceEnv::default();
        env.viewport_width_px = 800.0;
        env.viewport_height_px = 500.0;
        env.rem_px = 14.0;
        for (k, v) in [("main-gap", "4px"), ("sidebar-width", "256px"),
            ("panel-menu-row-height", "2rem"),
            ("panel-menu-font-size", "0.875rem"),
            ("panel-menu-row-padding-x", "0.5rem"),
            ("panel-menu-row-radius", "0.375rem"),
            ("panel-menu-row-gap", "0.25rem"), ("icon-size", "1rem"),
            ("titlebar-height-px", "35px"), ("setup-row-padding-x", "1rem")] {
            env.customs.insert(k.into(), v.into());
        }
        let state = TuiState { env, ..TuiState::default() };
        let snap = snapshot_text(&tree, 200, 50, &state);
        let ls = losses_with(&tree, &state);
        eprintln!("tui losses {}", ls.len());
        assert!(snap.contains("Welcome to Dockflow"), "{snap}");
        assert!(snap.contains("Explorer"), "{snap}");
    }

    #[test]
    fn flex_default_row_wrapping_text_and_sr_only() {
        // display:flex with no direction is a row; wrapping text
        // reserves its wrapped rows; sr-only clip hides the node.
        let tree: Node = serde_json::from_str(r#"{
          "kind":"col","children":[
            {"kind":"box","style":{"display":"flex","gap":8},
             "children":[
               {"kind":"text","text":"left"},
               {"kind":"text","text":"right"}]},
            {"kind":"box","style":{"max_width":{"unit":"px","value":80}},
             "children":[
               {"kind":"text","text":"one two three four five six"}]},
            {"kind":"text","text":"after"},
            {"kind":"box","style":{"position":"absolute",
              "visibility":"hidden",
              "width":{"unit":"px","value":1},
              "height":{"unit":"px","value":1}},
             "children":[{"kind":"text","text":"Skip to workspace"}]}
          ]}"#).unwrap();
        let snap = snapshot_text(&tree, 40, 12, &TuiState::default());
        let lines: Vec<&str> = snap.lines().collect();
        assert!(lines[0].contains("left") && lines[0].contains("right"),
            "{snap}");
        // Wrapped text (10 cols) takes 3 rows, then "after".
        let after = lines.iter().position(|l| l.contains("after"))
            .expect("after row");
        assert!(after >= 4, "after at row {after}\n{snap}");
        assert!(!snap.contains("Skip to workspace"), "{snap}");
    }

    #[test]
    fn compound_keydown_and_focus_trap_routing() {
        // Popup container carries keydown handlers; the focused item
        // routes ArrowDown/Escape to them via ancestor lookup, and
        // Tab cycles only inside the focus trap.
        let tree: Node = serde_json::from_str(r#"{
            "kind":"box","children":[
              {"kind":"button","key":"outside","text":"out",
               "handlers":[{"event":"press","name":"h_out"}]},
              {"kind":"overlay","key":"popup",
               "attrs":{"data-focus-trap":true,
                        "data-dismiss-outside":"__compound_act:99"},
               "handlers":[
                 {"event":"keydown:ArrowDown","name":"__compound_act:1"},
                 {"event":"keydown:Escape","name":"__compound_act:2"}],
               "children":[
                 {"kind":"button","key":"i1","text":"one",
                  "attrs":{"tab_index":0},
                  "handlers":[{"event":"press","name":"h1"}]},
                 {"kind":"button","key":"i2","text":"two",
                  "attrs":{"tab_index":0},
                  "handlers":[{"event":"press","name":"h2"}]}]}]}"#)
            .unwrap();
        let lay = layout(&tree, Rect::new(0, 0, 80, 24));
        let keys: Vec<_> = lay.focusables.iter()
            .filter_map(|f| f.key.clone()).collect();
        assert_eq!(keys, vec!["outside", "i1", "i2"]);
        let mut state = TuiState { focused: Some(1),
            ..TuiState::default() };
        let ev = on_key(&tree, &lay, &mut state, key(KeyCode::Down));
        assert!(matches!(ev, Some(DispatchEvent::Press { ref handler, .. })
            if handler == "__compound_act:1"), "{ev:?}");
        let ev = on_key(&tree, &lay, &mut state, key(KeyCode::Esc));
        assert!(matches!(ev, Some(DispatchEvent::Press { ref handler, .. })
            if handler == "__compound_act:2"), "{ev:?}");
        // Tab inside trap: i1 -> i2 -> i1, never "outside".
        assert!(on_key(&tree, &lay, &mut state, key(KeyCode::Tab))
            .is_none());
        assert_eq!(state.focused, Some(2));
        assert!(on_key(&tree, &lay, &mut state, key(KeyCode::Tab))
            .is_none());
        assert_eq!(state.focused, Some(1), "trap wraps inside popup");
        // Outside click dismisses.
        let mouse = MouseEvent {
            kind: MouseEventKind::Down(MouseButton::Left),
            column: 79, row: 23, modifiers: KeyModifiers::NONE,
        };
        let ev = on_mouse_in(Some(&tree), &lay, &mut state, mouse);
        assert!(matches!(ev, Some(DispatchEvent::Press { ref handler, .. })
            if handler == "__compound_act:99"), "{ev:?}");
    }
}
