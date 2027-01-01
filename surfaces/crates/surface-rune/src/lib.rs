//! Rune adapter: canonical node tree -> anomalyco/rune `El`.
//!
//! This is the ONLY crate that depends on Rune (docs/ONE-CONVERSION.md:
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
use rune::{col, el, row, text, Align, Color as RColor, El};
use surface_node::{Color, DispatchEvent, Kind, Length, Loss, Node};

/// The runtime state implements this; press handlers dispatch into it.
pub trait Dispatch {
    fn dispatch(&mut self, ev: DispatchEvent);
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

fn text_style(n: &Node) -> TextStyle {
    TextStyle::new(
        n.style.font_size.unwrap_or(13.0),
        n.style.font_weight.unwrap_or(400) as f32,
    )
}

/// Convert one node (recursively) to a Rune element.
pub fn to_el<S: Dispatch + 'static>(n: &Node) -> El {
    let s = &n.style;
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
                .font(text_style(n))
                .color(s.color.map(rcolor).unwrap_or(RColor::WHITE)),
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
        e = e.ml(m.left).mr(m.right);
    }
    if let Some(bg) = s.background {
        e = e.fill(rcolor(bg));
    }
    if let Some(r) = s.border_radius {
        e = e.radius(r);
    }
    if let Some(bw) = s.border_width {
        if bw > 0.0 {
            e = e.border(bw, s.border_color.or(s.color).map(rcolor).unwrap_or(RColor::WHITE));
        }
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
    if let Some(Length::Px(px)) = s.min_height {
        e = e.min_h(px);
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
    match s.align_items.as_deref() {
        Some("center") => e = e.align(Align::Center),
        Some("flex-end") | Some("end") => e = e.align(Align::End),
        _ => {}
    }
    if let Some(hover) = s.variants.get("hover") {
        if let Some(bg) = hover.background {
            e = e.hover(rcolor(bg));
        }
    }
    if n.kind == Kind::Text {
        e = e
            .font(text_style(n))
            .color(s.color.map(rcolor).unwrap_or(RColor::WHITE))
            .wrap();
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
    for c in &n.children {
        e = e.child(to_el::<S>(c));
    }
    e
}

/// Named losses for rendering this tree on Rune.
pub fn losses(root: &Node) -> Vec<Loss> {
    let mut out = Vec::new();
    collect(root, &mut out);
    out
}

fn collect(n: &Node, out: &mut Vec<Loss>) {
    let s = &n.style;
    if s.flex_shrink.map(|v| v != 0.0).unwrap_or(false) {
        out.push(Loss::new("rune", "layout/flex-shrink", n,
            "explicit flex-shrink has no verified builder at the pinned rev; Rune default shrink 0 applies".into()));
    }
    if s.shadow.is_some() {
        out.push(Loss::new("rune", "style/shadow", n,
            "box shadow string not parsed into Rune shadow params yet".into()));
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
