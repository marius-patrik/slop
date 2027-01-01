//! Rendered node tree consumed by surfaces (Rune GUI, ratatui TUI, tests).

use serde::Serialize;
use serde_json::Value as Json;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Serialize, Default)]
pub struct Node {
    /// Element kind: tag name ("div", "button"), "#text", "#fragment",
    /// "embed:<kind>", "icon:<name>", or a component boundary kind.
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// Resolved style declarations (from bundle styles / inline style prop).
    #[serde(skip_serializing_if = "is_empty_json")]
    pub style: Json,
    /// Non-handler attributes as JSON.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub attrs: BTreeMap<String, Json>,
    /// Event name -> handler id, dispatchable via Runtime::dispatch.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub handlers: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<Node>,
}

fn is_empty_json(j: &Json) -> bool {
    j.is_null() || j.as_object().map(|o| o.is_empty()).unwrap_or(false)
}

impl Node {
    pub fn text(s: String) -> Node {
        Node {
            kind: "#text".into(),
            text: Some(s),
            ..Default::default()
        }
    }
    pub fn element(kind: &str) -> Node {
        Node {
            kind: kind.to_string(),
            ..Default::default()
        }
    }
    /// Depth-first search for the first node of `kind`.
    pub fn find(&self, kind: &str) -> Option<&Node> {
        if self.kind == kind {
            return Some(self);
        }
        self.children.iter().find_map(|c| c.find(kind))
    }
    pub fn find_all<'a>(&'a self, kind: &str, out: &mut Vec<&'a Node>) {
        if self.kind == kind {
            out.push(self);
        }
        for c in &self.children {
            c.find_all(kind, out);
        }
    }
    /// All text content concatenated (test/snapshot helper).
    pub fn text_content(&self) -> String {
        let mut s = self.text.clone().unwrap_or_default();
        for c in &self.children {
            s.push_str(&c.text_content());
        }
        s
    }
    pub fn to_json(&self) -> Json {
        serde_json::to_value(self).unwrap_or(Json::Null)
    }
}
