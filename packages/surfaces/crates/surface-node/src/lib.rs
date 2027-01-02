//! Canonical node tree shared by every surface (Rune GUI, ratatui TUI).
//!
//! This mirrors the runtime contract in .agents/PRD.md §8: the runtime
//! executes the IR bundle and produces this tree; surfaces only render it and
//! send dispatch events back. Style declarations are already resolved
//! (Tailwind + inline + theme tokens); class strings are not the source of
//! truth and do not appear here except as a verbatim `class_name` attr for
//! debugging.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub mod motion;
pub mod resolve;
pub use motion::{
    animated_style, animated_tree, parse_animations, parse_transitions,
    specs as motion_specs, transition_style, transition_tree, AnimationSpec,
    Easing, TransitionSpec,
};
pub use resolve::{
    css_color, css_length, grid_track_specs, grid_tracks, css_px,
    eval_css_length, resolve_css_vars, GridTrackSpec, TrackBound,
    resolve_light_dark, resolve_style, resolve_tree_counts, resolved_tree,
    split_top, split_ws_top, compound_apply, compound_tree,
    compound_drag, compound_expired, embed_content, embed_text,
    resolve_placement,
    slider_value_at, CssVal,
    NodeState, ResolvedStyle, SurfaceEnv,
};

pub type Attrs = BTreeMap<String, serde_json::Value>;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Node {
    pub kind: Kind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(default)]
    pub style: Style,
    #[serde(default, skip_serializing_if = "Attrs::is_empty")]
    pub attrs: Attrs,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub handlers: Vec<Handler>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<Node>,
}

impl Node {
    pub fn new(kind: Kind) -> Self {
        Node {
            kind,
            key: None,
            style: Style::default(),
            attrs: Attrs::new(),
            handlers: Vec::new(),
            text: None,
            children: Vec::new(),
        }
    }
    pub fn text(s: impl Into<String>) -> Self {
        let mut n = Node::new(Kind::Text);
        n.text = Some(s.into());
        n
    }
    pub fn key(mut self, k: impl Into<String>) -> Self {
        self.key = Some(k.into());
        self
    }
    pub fn child(mut self, c: Node) -> Self {
        self.children.push(c);
        self
    }
    pub fn attr_str(&self, name: &str) -> Option<&str> {
        self.attrs.get(name).and_then(|v| v.as_str())
    }
    pub fn handler_for(&self, events: &[&str]) -> Option<&str> {
        self.handlers
            .iter()
            .find(|h| events.contains(&h.event.as_str()))
            .map(|h| h.name.as_str())
    }
    pub fn is_focusable(&self) -> bool {
        // tab_index -1 = roving-focus member, reachable by arrow
        // keys, not by Tab (HTML semantics).
        if self.attrs.get("tab_index").and_then(|v| v.as_i64())
            == Some(-1) {
            return false;
        }
        matches!(
            self.kind,
            Kind::Button | Kind::Input | Kind::Toggle | Kind::Select | Kind::Slider
        ) || self.handler_for(&["press", "click"]).is_some()
            || self.attrs.contains_key("tab_index")
    }
    /// Embed flavour ("monaco", "tiptap", "xterm", "dockview", "three",
    /// "xyflow", ...) for Kind::Embed nodes.
    pub fn embed_kind(&self) -> &str {
        self.attr_str("embed").unwrap_or("unknown")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Kind {
    Fragment,
    Box,
    Row,
    Col,
    Grid,
    Text,
    Button,
    Input,
    Toggle,
    Select,
    Slider,
    Image,
    Icon,
    List,
    Table,
    Overlay,
    Embed,
    Custom,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Handler {
    /// "press" | "click" | "change" | "submit" | "key" | custom name.
    pub event: String,
    /// Registry/handler id the runtime dispatches to.
    pub name: String,
}

/// Resolved style declarations. Lengths are CSS logical px unless stated.
/// Variant layers (hover/focus/dark/breakpoint/reduced-motion) are kept
/// separate so each surface can apply or name-drop them.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Style {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flex_direction: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gap: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub padding: Option<Edges>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub margin: Option<Edges>,
    /// margin-inline: auto (centres a max-width-capped box).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub margin_inline_auto: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub margin_block_auto: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<Length>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<Length>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_width: Option<Length>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_height: Option<Length>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_width: Option<Length>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_height: Option<Length>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flex_grow: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flex_shrink: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub align_items: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub justify_content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background: Option<Color>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<Color>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub border_width: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub border_color: Option<Color>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub border_radius: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_size: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_weight: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opacity: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overflow: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub z_index: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shadow: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,

    /// Absolute/relative offsets (CSS top/right/bottom/left, inset).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inset: Option<Inset>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line_height: Option<f32>,
    /// Unitless line-height multiplier (resolved against font-size by surfaces).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line_height_ratio: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub white_space: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flex_wrap: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_overflow: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_align: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_family: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_style: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_variant_numeric: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub letter_spacing: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_transform: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_decoration: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visibility: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pointer_events: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_select: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub object_fit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub align_self: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub align_content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub justify_items: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flex_basis: Option<Length>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aspect_ratio: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub border_style: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outline: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outline_offset: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grid_template_columns: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grid_template_rows: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grid_column: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grid_row: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background_image: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fill: Option<Color>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stroke: Option<Color>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stroke_width: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transform: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transition: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub animation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub word_break: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overflow_wrap: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub list_style: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vertical_align: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub container_type: Option<String>,
    /// line-clamp / -webkit-line-clamp: max rendered text lines.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line_clamp: Option<u32>,
    /// Declarations with no typed field yet, carried verbatim so nothing is
    /// silently dropped; surfaces name-drop what they cannot apply.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub variants: BTreeMap<String, Box<Style>>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct Edges {
    #[serde(default)]
    pub top: f32,
    #[serde(default)]
    pub right: f32,
    #[serde(default)]
    pub bottom: f32,
    #[serde(default)]
    pub left: f32,
}

impl Edges {
    pub fn all(v: f32) -> Self {
        Edges { top: v, right: v, bottom: v, left: v }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(tag = "unit", content = "value", rename_all = "kebab-case")]
pub enum Length {
    Px(f32),
    Percent(f32),
    Flex(f32),
    Auto,
    MaxContent,
    MinContent,
    FitContent,
    /// Percent of viewport width / height (vw / vh units).
    ViewportWidth(f32),
    ViewportHeight(f32),
    /// calc(P% + Xpx): percent of parent plus px offset (offset may be negative).
    PercentPx(f32, f32),
    /// ch units (width of '0' glyph; surfaces approximate from font size).
    Ch(f32),
}

/// CSS inset offsets; each side independently optional (auto = None).
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct Inset {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top: Option<Length>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub right: Option<Length>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bottom: Option<Length>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub left: Option<Length>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Color {
    pub r: u8,
    pub g: u8,
    pub b: u8,
    #[serde(default = "full_alpha")]
    pub a: u8,
    /// CSS currentColor: surfaces resolve against the inherited text colour.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub current: bool,
}

fn full_alpha() -> u8 {
    255
}

impl Color {
    pub fn rgb(r: u8, g: u8, b: u8) -> Color { Color { r, g, b, a: 255, current: false } }
    pub fn current() -> Color { Color { r: 0, g: 0, b: 0, a: 255, current: true } }
    /// Resolve currentColor against an inherited colour.
    pub fn resolve(self, inherited: Option<Color>) -> Color {
        if self.current { inherited.unwrap_or(Color::rgb(255, 255, 255)) } else { self }
    }
    pub fn hex(s: &str) -> Option<Color> {
        let s = s.strip_prefix('#')?;
        let p = |i: usize| u8::from_str_radix(s.get(i..i + 2)?, 16).ok();
        match s.len() {
            6 => Some(Color { r: p(0)?, g: p(2)?, b: p(4)?, a: 255, current: false }),
            8 => Some(Color { r: p(0)?, g: p(2)?, b: p(4)?, a: p(6)?, current: false }),
            _ => None,
        }
    }
}

/// A named surface loss: something this surface cannot render exactly.
/// Never silent — surfaces collect these and the conversion report shows them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Loss {
    pub surface: String,
    pub construct: String,
    pub node_key: Option<String>,
    pub message: String,
}

impl Loss {
    pub fn new(surface: &str, construct: &str, node: &Node, message: String) -> Loss {
        Loss {
            surface: surface.into(),
            construct: construct.into(),
            node_key: node.key.clone(),
            message,
        }
    }
}

/// Events a surface sends back to the runtime for dispatch.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum DispatchEvent {
    Press { key: Option<String>, handler: String },
    Change { key: Option<String>, handler: String, value: serde_json::Value },
    Submit { key: Option<String>, handler: String },
    Key { key: Option<String>, handler: Option<String>, code: String },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_round_trip() {
        let src = r##"{"kind":"row","key":"toolbar","style":{"gap":8,"background":{"r":24,"g":24,"b":37}},
            "children":[{"kind":"button","key":"save","text":"Save",
            "handlers":[{"event":"press","name":"onSave"}]},
            {"kind":"embed","key":"editor","attrs":{"embed":"monaco"}}]}"##;
        let n: Node = serde_json::from_str(src).unwrap();
        assert_eq!(n.children.len(), 2);
        assert!(n.children[0].is_focusable());
        assert_eq!(n.children[1].embed_kind(), "monaco");
        let back = serde_json::to_string(&n).unwrap();
        let n2: Node = serde_json::from_str(&back).unwrap();
        assert_eq!(n, n2);
    }

    #[test]
    fn style_fidelity_fields_round_trip() {
        let src = r##"{"kind":"box","style":{"inset":{"top":{"unit":"px","value":8}},
            "line_height":20,"white_space":"nowrap","flex_wrap":"wrap",
            "color":{"r":0,"g":0,"b":0,"current":true},
            "extra":{"clip":"rect(0 0 0 0)"},
            "variants":{"hover":{"background":{"r":1,"g":2,"b":3}}}}}"##;
        let n: Node = serde_json::from_str(src).unwrap();
        assert_eq!(n.style.inset.unwrap().top, Some(Length::Px(8.0)));
        assert!(n.style.color.unwrap().current);
        assert_eq!(n.style.color.unwrap().resolve(Some(Color::rgb(9, 9, 9))),
            Color::rgb(9, 9, 9));
        assert!(n.style.variants.contains_key("hover"));
        assert_eq!(n.style.extra.get("clip").map(|s| s.as_str()),
            Some("rect(0 0 0 0)"));
        let n2: Node = serde_json::from_str(&serde_json::to_string(&n).unwrap()).unwrap();
        assert_eq!(n, n2);
    }

    #[test]
    fn hex_color() {
        assert_eq!(Color::hex("#1e1e2e"), Some(Color { r: 30, g: 30, b: 46, a: 255, current: false }));
        assert_eq!(Color::hex("nope"), None);
    }
}
