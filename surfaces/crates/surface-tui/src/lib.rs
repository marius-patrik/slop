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
use surface_node::{Color, DispatchEvent, Kind, Length, Loss, Node};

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

#[derive(Debug, Default, Clone)]
pub struct TuiState {
    /// Index into Layout::focusables.
    pub focused: Option<usize>,
}

fn node_at<'a>(root: &'a Node, path: &[usize]) -> &'a Node {
    let mut n = root;
    for &i in path {
        n = &n.children[i];
    }
    n
}

fn is_row(n: &Node) -> bool {
    n.kind == Kind::Row
        || n.style.flex_direction.as_deref() == Some("row")
        || n.kind == Kind::Table
}

fn is_container(n: &Node) -> bool {
    matches!(
        n.kind,
        Kind::Fragment | Kind::Box | Kind::Row | Kind::Col | Kind::Grid | Kind::List | Kind::Table | Kind::Overlay
    ) && !n.children.is_empty()
}

/// Intrinsic size in cells along (width, height), before flex distribution.
fn intrinsic(n: &Node) -> (u16, u16) {
    let pad = n.style.padding.unwrap_or_default();
    let pw = cols(pad.left + pad.right);
    let ph = rows_floor(pad.top) + rows_floor(pad.bottom);
    let border = if n.style.border_width.unwrap_or(0.0) > 0.0 { 2 } else { 0 };
    let (mut w, mut h) = match n.kind {
        Kind::Text | Kind::Button => {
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
                let gap = cols(n.style.gap.unwrap_or(0.0)) * (n.children.len() as u16).saturating_sub(1);
                (
                    n.children.iter().map(|c| intrinsic(c).0).sum::<u16>() + gap,
                    n.children.iter().map(|c| intrinsic(c).1).max().unwrap_or(0),
                )
            } else {
                let gap = rows_floor(n.style.gap.unwrap_or(0.0)) * (n.children.len() as u16).saturating_sub(1);
                (
                    n.children.iter().map(|c| intrinsic(c).0).max().unwrap_or(0),
                    n.children.iter().map(|c| intrinsic(c).1).sum::<u16>() + gap,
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
    (w + pw + border, h + ph + border)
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
    let mut out = Layout::default();
    place(root, area, &mut Vec::new(), &mut out);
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
    // Absolutely-positioned children leave the flow and place by inset.
    let is_abs = |c: &Node| matches!(c.style.position.as_deref(),
        Some("absolute") | Some("fixed"));
    if n.children.iter().any(is_abs) {
        let flow: Vec<&Node> = n.children.iter().filter(|c| !is_abs(c)).collect();
        let _ = flow;
        for (i, c) in n.children.iter().enumerate() {
            if !is_abs(c) { continue; }
            let ins = c.style.inset.unwrap_or_default();
            let x = match ins.left { Some(Length::Px(px)) => inner.x + cols(px),
                Some(Length::Percent(p)) => inner.x + (inner.width as f32 * p / 100.0) as u16,
                _ => inner.x };
            let y = match ins.top { Some(Length::Px(px)) => inner.y + rows_floor(px),
                Some(Length::Percent(p)) => inner.y + (inner.height as f32 * p / 100.0) as u16,
                _ => inner.y };
            let (iw, ih) = intrinsic(c);
            let w = match c.style.width { Some(Length::Px(px)) => cols(px), _ => iw };
            let h = match c.style.height { Some(Length::Px(px)) => rows(px), _ => ih };
            path.push(i);
            place(c, Rect { x, y, width: w.min(inner.width), height: h.min(inner.height) }, path, out);
            path.pop();
        }
    }
    let row = is_row(n);
    let gap = if row {
        cols(n.style.gap.unwrap_or(0.0))
    } else {
        rows_floor(n.style.gap.unwrap_or(0.0))
    };
    let main_total = if row { inner.width } else { inner.height };
    let gaps = gap * (n.children.len() as u16).saturating_sub(1);

    // Main-axis sizes: explicit > flex share of remainder > intrinsic.
    let mut sizes: Vec<Option<u16>> = Vec::new();
    let mut flex_total = 0f32;
    let mut fixed = gaps;
    for c in &n.children {
        if matches!(c.style.position.as_deref(), Some("absolute") | Some("fixed")) {
            sizes.push(Some(0)); continue;
        }
        let explicit = if row { c.style.width } else { c.style.height };
        let grow = c.style.flex_grow.unwrap_or(0.0);
        match explicit {
            Some(Length::Px(px)) => {
                let s = if row { cols(px) } else { rows(px) };
                fixed += s;
                sizes.push(Some(s));
            }
            Some(Length::Percent(p)) => {
                let s = (main_total as f32 * p / 100.0).round() as u16;
                fixed += s;
                sizes.push(Some(s));
            }
            Some(Length::Flex(f)) => {
                flex_total += f;
                sizes.push(None);
            }
            _ if grow > 0.0 => {
                flex_total += grow;
                sizes.push(None);
            }
            _ => {
                let (iw, ih) = intrinsic(c);
                let s = if row { iw } else { ih };
                fixed += s;
                sizes.push(Some(s));
            }
        }
    }
    let remaining = main_total.saturating_sub(fixed);
    let mut cursor = if row { inner.x } else { inner.y };
    // justify-content: center/end shift the whole run when nothing flexes.
    if flex_total == 0.0 {
        match n.style.justify_content.as_deref() {
            Some("center") => cursor += remaining / 2,
            Some("flex-end") | Some("end") => cursor += remaining,
            _ => {}
        }
    }
    let align = n.style.align_items.as_deref().unwrap_or("stretch");
    for (i, c) in n.children.iter().enumerate() {
        if matches!(c.style.position.as_deref(), Some("absolute") | Some("fixed")) {
            continue;
        }
        let grow = match if row { c.style.width } else { c.style.height } {
            Some(Length::Flex(f)) => f,
            _ => c.style.flex_grow.unwrap_or(0.0),
        };
        let main = match sizes[i] {
            Some(s) => s,
            None => {
                if flex_total > 0.0 {
                    (remaining as f32 * grow / flex_total).floor() as u16
                } else {
                    0
                }
            }
        };
        let (iw, ih) = intrinsic(c);
        let cross_total = if row { inner.height } else { inner.width };
        let cross_intrinsic = if row { ih } else { iw };
        let cross_explicit = match if row { c.style.height } else { c.style.width } {
            Some(Length::Px(px)) => Some(if row { rows(px) } else { cols(px) }),
            Some(Length::Percent(p)) => Some((cross_total as f32 * p / 100.0).round() as u16),
            _ => None,
        };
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
        path.push(i);
        place(c, child_rect, path, out);
        path.pop();
        cursor += main + gap;
    }
}

fn rcolor(c: Color) -> RColor {
    // Truecolor; terminals without it downgrade (named loss in `losses`).
    RColor::Rgb(c.r, c.g, c.b)
}

#[derive(Clone, Copy, Default)]
struct Inherited {
    color: Option<Color>,
    font_weight: Option<u16>,
    italic: bool,
}

fn node_style(n: &Node, focused: bool, inh: Inherited) -> RStyle {
    let mut s = RStyle::default();
    let color = n.style.color.map(|c| c.resolve(inh.color)).or(inh.color);
    if let Some(c) = color {
        s = s.fg(rcolor(c));
    }
    if let Some(c) = n.style.background {
        s = s.bg(rcolor(c.resolve(color)));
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
        Kind::Embed => format!(
            "[embed: {} — not renderable in TUI, named loss]",
            n.embed_kind()
        ),
        Kind::Custom => format!("[custom: {}]", n.attr_str("name").unwrap_or("")),
        _ => n.text.clone().unwrap_or_default(),
    }
}

/// Render into a ratatui frame; returns the layout used (for hit-testing).
pub fn render(f: &mut Frame, area: Rect, root: &Node, state: &TuiState) -> Layout {
    let lay = layout(root, area);
    let buf = f.buffer_mut();
    render_buffer(buf, root, &lay, state);
    lay
}

pub fn render_buffer(buf: &mut Buffer, root: &Node, lay: &Layout, state: &TuiState) {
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
        };
        inherited.insert(p.path.clone(), inh);
        if p.rect.width == 0 || p.rect.height == 0 {
            continue;
        }
        if n.style.visibility.as_deref() == Some("hidden") {
            continue;
        }
        let focused = focused_path.as_deref() == Some(p.path.as_slice());
        let style = node_style(n, focused, parent_inh);
        // Background fill.
        if n.style.background.is_some() || focused {
            for y in p.rect.y..p.rect.y + p.rect.height {
                for x in p.rect.x..p.rect.x + p.rect.width {
                    if let Some(cell) = buf.cell_mut((x, y)) {
                        cell.set_style(style);
                    }
                }
            }
        }
        let mut area = p.rect;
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
                let align = match n.style.text_align.as_deref() {
                    Some("center") => Alignment::Center,
                    Some("right") | Some("end") => Alignment::Right,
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
    let mut out = Vec::new();
    collect_losses(root, &mut out);
    out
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
    if s.variants.contains_key("hover") {
        out.push(Loss::new("tui", "style/hover-variant", n,
            "hover variant has no TUI equivalent; focus variant only".into()));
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
        out.push(Loss::new("tui", "style/opacity", n, "opacity dropped".into()));
    }
    for (prop, val) in &s.extra {
        out.push(Loss::new("tui", "style/extra", n,
            format!("declaration {prop}: {val} carried verbatim, not applied by TUI surface")));
    }
    for variant in s.variants.keys() {
        if variant != "hover" && variant != "focus" && variant != "focus-visible" {
            out.push(Loss::new("tui", "style/variant", n,
                format!("variant layer '{variant}' emitted but not applied by TUI surface")));
        }
    }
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
        Kind::Embed => out.push(Loss::new("tui", "embed", n, format!(
            "embed '{}' rendered as named placeholder; content not available in TUI",
            n.embed_kind()))),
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
    if ev.kind != MouseEventKind::Down(MouseButton::Left) {
        return None;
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
    serde_json::from_str(include_str!("../fixtures/dockflow-like.json"))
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
        let state = TuiState { focused: Some(0) };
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
        assert!(constructs.contains(&"style/hover-variant"), "{constructs:?}");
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
}
