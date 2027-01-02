//! Canonical motion: transition/animation specs as data, one definition
//! both surfaces animate from (.agents/PRD.md §8 fidelity bar:
//! motion dropped by a surface is a named per-surface loss, never silent).
//!
//! Specs parse from the resolved `Style` (`transition`/`animation`
//! shorthand strings; longhands are folded into those by `resolve`).
//! `animated_tree` applies keyframe animations at time `t_ms`;
//! `transition_tree` interpolates between two resolved trees under each
//! node's transition spec. Unknown keyframes/properties return named
//! reasons — the caller turns them into surface losses.

use crate::{Color, Length, Node, Style};

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Easing {
    Linear,
    CubicBezier(f32, f32, f32, f32),
    Steps(u32, bool), // count, jump-start
}

impl Easing {
    pub fn parse(s: &str) -> Option<Easing> {
        let s = s.trim();
        Some(match s {
            "linear" => Easing::Linear,
            "ease" => Easing::CubicBezier(0.25, 0.1, 0.25, 1.0),
            "ease-in" => Easing::CubicBezier(0.42, 0.0, 1.0, 1.0),
            "ease-out" => Easing::CubicBezier(0.0, 0.0, 0.58, 1.0),
            "ease-in-out" => Easing::CubicBezier(0.42, 0.0, 0.58, 1.0),
            "step-start" => Easing::Steps(1, true),
            "step-end" => Easing::Steps(1, false),
            _ => {
                if let Some(inner) = s.strip_prefix("cubic-bezier(")
                    .and_then(|x| x.strip_suffix(')')) {
                    let n: Vec<f32> = inner.split(',')
                        .filter_map(|p| p.trim().parse().ok()).collect();
                    if n.len() != 4 { return None; }
                    Easing::CubicBezier(n[0], n[1], n[2], n[3])
                } else if let Some(inner) = s.strip_prefix("steps(")
                    .and_then(|x| x.strip_suffix(')')) {
                    let mut parts = inner.split(',');
                    let count: u32 = parts.next()?.trim().parse().ok()?;
                    let start = parts.next()
                        .map(|p| p.trim().starts_with("jump-start")
                            || p.trim() == "start").unwrap_or(false);
                    Easing::Steps(count.max(1), start)
                } else {
                    return None;
                }
            }
        })
    }

    /// Eased progress for linear progress `x` in [0,1]. Cubic-bezier y may
    /// overshoot (spring easings) — that is correct CSS behaviour.
    pub fn eval(&self, x: f32) -> f32 {
        let x = x.clamp(0.0, 1.0);
        match *self {
            Easing::Linear => x,
            Easing::Steps(n, start) => {
                let step = (x * n as f32).floor();
                let v = if start { step + 1.0 } else { step };
                (v / n as f32).clamp(0.0, 1.0)
            }
            Easing::CubicBezier(x1, y1, x2, y2) => {
                // Solve bezier x(t) = x by bisection, return y(t).
                let bx = |t: f32| {
                    let u = 1.0 - t;
                    3.0 * u * u * t * x1 + 3.0 * u * t * t * x2 + t * t * t
                };
                let by = |t: f32| {
                    let u = 1.0 - t;
                    3.0 * u * u * t * y1 + 3.0 * u * t * t * y2 + t * t * t
                };
                let (mut lo, mut hi) = (0.0f32, 1.0f32);
                for _ in 0..32 {
                    let mid = (lo + hi) / 2.0;
                    if bx(mid) < x { lo = mid; } else { hi = mid; }
                }
                by((lo + hi) / 2.0)
            }
        }
    }

    pub fn to_css(&self) -> String {
        match *self {
            Easing::Linear => "linear".into(),
            Easing::CubicBezier(a, b, c, d) =>
                format!("cubic-bezier({a},{b},{c},{d})"),
            Easing::Steps(n, start) =>
                format!("steps({n}, {})", if start { "jump-start" } else { "jump-end" }),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct TransitionSpec {
    pub properties: Vec<String>,
    pub duration_ms: f32,
    pub delay_ms: f32,
    pub easing: Easing,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AnimationSpec {
    pub name: String,
    pub duration_ms: f32,
    pub delay_ms: f32,
    pub easing: Easing,
    /// None = infinite.
    pub iterations: Option<f32>,
    pub alternate: bool,
    pub reverse: bool,
    pub fill_forwards: bool,
    pub fill_backwards: bool,
}

fn parse_time_ms(s: &str) -> Option<f32> {
    let s = s.trim();
    if let Some(n) = s.strip_suffix("ms") { n.parse().ok() }
    else if let Some(n) = s.strip_suffix('s') {
        n.parse::<f32>().ok().map(|n| n * 1000.0)
    } else if s == "0" { Some(0.0) } else { None }
}

/// Split on top-level commas (paren aware).
pub fn split_list(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut depth = 0i32;
    let mut cur = String::new();
    for ch in s.chars() {
        match ch {
            '(' | '[' => { depth += 1; cur.push(ch); }
            ')' | ']' => { depth -= 1; cur.push(ch); }
            ',' if depth == 0 => { out.push(std::mem::take(&mut cur)); }
            _ => cur.push(ch),
        }
    }
    if !cur.trim().is_empty() { out.push(cur); }
    out.into_iter().map(|x| x.trim().to_string())
        .filter(|x| !x.is_empty()).collect()
}

/// Split on top-level whitespace (paren aware: cubic-bezier(0.4, 0, ...)
/// stays one token).
fn tokens(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut depth = 0i32;
    let mut cur = String::new();
    for ch in s.chars() {
        match ch {
            '(' | '[' => { depth += 1; cur.push(ch); }
            ')' | ']' => { depth -= 1; cur.push(ch); }
            c if c.is_whitespace() && depth == 0 => {
                if !cur.is_empty() { out.push(std::mem::take(&mut cur)); }
            }
            _ => cur.push(ch),
        }
    }
    if !cur.is_empty() { out.push(cur); }
    out
}

/// Parse `transition` shorthand: comma list of
/// `<property> <duration> <easing> <delay>` in any order (CSS rules:
/// first time = duration, second = delay).
pub fn parse_transitions(s: &str) -> Result<Vec<TransitionSpec>, String> {
    let mut out = Vec::new();
    for part in split_list(s) {
        if part == "none" { continue; }
        let mut spec = TransitionSpec {
            properties: Vec::new(), duration_ms: 0.0, delay_ms: 0.0,
            easing: Easing::parse("ease").unwrap(),
        };
        let mut times = 0;
        for tok in tokens(&part) {
            if let Some(ms) = parse_time_ms(&tok) {
                if times == 0 { spec.duration_ms = ms; }
                else { spec.delay_ms = ms; }
                times += 1;
            } else if let Some(e) = Easing::parse(&tok) {
                spec.easing = e;
            } else if tok.starts_with("var(") {
                return Err(format!("unresolved var() in transition '{part}'"));
            } else {
                spec.properties.push(tok);
            }
        }
        if spec.properties.is_empty() { spec.properties.push("all".into()); }
        out.push(spec);
    }
    Ok(out)
}

/// Parse `animation` shorthand: comma list of
/// `<name> <duration> <easing> <delay> <count> <direction> <fill>`.
pub fn parse_animations(s: &str) -> Result<Vec<AnimationSpec>, String> {
    let mut out = Vec::new();
    for part in split_list(s) {
        if part == "none" { continue; }
        let mut spec = AnimationSpec {
            name: String::new(), duration_ms: 0.0, delay_ms: 0.0,
            easing: Easing::parse("ease").unwrap(), iterations: Some(1.0),
            alternate: false, reverse: false,
            fill_forwards: false, fill_backwards: false,
        };
        let mut times = 0;
        for tok in tokens(&part) {
            if let Some(ms) = parse_time_ms(&tok) {
                if times == 0 { spec.duration_ms = ms; }
                else { spec.delay_ms = ms; }
                times += 1;
            } else if let Some(e) = Easing::parse(&tok) {
                spec.easing = e;
            } else {
                match tok.as_str() {
                    "infinite" => spec.iterations = None,
                    "alternate" => spec.alternate = true,
                    "alternate-reverse" => {
                        spec.alternate = true; spec.reverse = true;
                    }
                    "reverse" => spec.reverse = true,
                    "normal" | "none" => {}
                    "forwards" => spec.fill_forwards = true,
                    "backwards" => spec.fill_backwards = true,
                    "both" => {
                        spec.fill_forwards = true; spec.fill_backwards = true;
                    }
                    "running" => {}
                    "paused" => return Err(
                        "animation-play-state: paused not modelled".into()),
                    _ if tok.starts_with("var(") => return Err(
                        format!("unresolved var() in animation '{part}'")),
                    _ if tok.parse::<f32>().is_ok() =>
                        spec.iterations = tok.parse().ok(),
                    _ if spec.name.is_empty() => spec.name = tok,
                    _ => return Err(format!(
                        "unparseable animation token '{tok}' in '{part}'")),
                }
            }
        }
        if spec.name.is_empty() {
            return Err(format!("animation without name: '{part}'"));
        }
        out.push(spec);
    }
    Ok(out)
}

/// Motion specs carried by a resolved style.
pub fn specs(style: &Style)
    -> (Vec<TransitionSpec>, Vec<AnimationSpec>, Vec<String>) {
    let mut dropped = Vec::new();
    let transitions = match &style.transition {
        Some(s) => parse_transitions(s).unwrap_or_else(|e| {
            dropped.push(e); Vec::new()
        }),
        None => Vec::new(),
    };
    let animations = match &style.animation {
        Some(s) => parse_animations(s).unwrap_or_else(|e| {
            dropped.push(e); Vec::new()
        }),
        None => Vec::new(),
    };
    (transitions, animations, dropped)
}

fn lerp(a: f32, b: f32, t: f32) -> f32 { a + (b - a) * t }

fn lerp_color(a: Color, b: Color, t: f32) -> Color {
    let c = |x: u8, y: u8| lerp(x as f32, y as f32, t).round()
        .clamp(0.0, 255.0) as u8;
    Color { r: c(a.r, b.r), g: c(a.g, b.g), b: c(a.b, b.b),
            a: c(a.a, b.a), current: false }
}

/// Parse a simple transform into (translate_x, translate_y, scale, rotate).
/// Percent translates stay percent (of own size; surfaces approximate).
fn parse_transform(s: &str) -> Option<(f32, f32, bool, f32, f32)> {
    let (mut tx, mut ty, mut pct, mut scale, mut rot) =
        (0.0f32, 0.0f32, false, 1.0f32, 0.0f32);
    let mut rest = s.trim();
    if rest == "none" || rest.is_empty() {
        return Some((0.0, 0.0, false, 1.0, 0.0));
    }
    while !rest.is_empty() {
        let open = rest.find('(')?;
        let name = rest[..open].trim();
        let close = rest[open..].find(')').map(|i| open + i)?;
        let args: Vec<&str> = rest[open + 1..close]
            .split(|c| c == ',' || c == ' ')
            .map(|a| a.trim()).filter(|a| !a.is_empty()).collect();
        let num = |a: &str| -> Option<(f32, bool)> {
            if let Some(n) = a.strip_suffix('%') {
                n.parse().ok().map(|n| (n, true))
            } else if let Some(n) = a.strip_suffix("px") {
                n.parse().ok().map(|n| (n, false))
            } else if let Some(n) = a.strip_suffix("deg") {
                n.parse().ok().map(|n| (n, false))
            } else if let Some(n) = a.strip_suffix("turn") {
                n.parse::<f32>().ok().map(|n| (n * 360.0, false))
            } else {
                a.parse().ok().map(|n| (n, false))
            }
        };
        match name {
            "translate" | "translate3d" => {
                let (x, px) = num(args.first()?)?;
                let (y, _) = match args.get(1) {
                    Some(a) => num(a)?,
                    None => (0.0, false),
                };
                tx += x; ty += y; pct = pct || px;
            }
            "translateX" => { let (x, px) = num(args.first()?)?; tx += x; pct = pct || px; }
            "translateY" => { let (y, px) = num(args.first()?)?; ty += y; pct = pct || px; }
            "scale" | "scale3d" => { scale *= num(args.first()?)?.0; }
            "scaleX" | "scaleY" => { scale *= num(args.first()?)?.0; }
            "rotate" => { rot += num(args.first()?)?.0; }
            _ => return None,
        }
        rest = rest[close + 1..].trim();
    }
    Some((tx, ty, pct, scale, rot))
}

fn format_transform(tx: f32, ty: f32, pct: bool, scale: f32, rot: f32)
    -> Option<String> {
    let unit = if pct { "%" } else { "px" };
    let mut parts = Vec::new();
    if tx != 0.0 || ty != 0.0 {
        parts.push(format!("translate({tx:.2}{unit}, {ty:.2}{unit})"));
    }
    if (scale - 1.0).abs() > 0.0001 {
        parts.push(format!("scale({scale:.4})"));
    }
    if rot != 0.0 {
        parts.push(format!("rotate({rot:.2}deg)"));
    }
    if parts.is_empty() { None } else { Some(parts.join(" ")) }
}

/// Keyframe effect at eased progress `p` (0..1 within one iteration).
/// Returns Err(reason) for keyframes with no canonical definition here.
/// `extra` carries --tw-enter-*/--tw-exit-* custom properties.
fn apply_keyframes(style: &mut Style, name: &str, p: f32) -> Result<(), String> {
    let base_opacity = style.opacity.unwrap_or(1.0);
    match name {
        // Tailwind defaults.
        "pulse" => {
            let o = if p < 0.5 { lerp(1.0, 0.5, p * 2.0) }
                else { lerp(0.5, 1.0, (p - 0.5) * 2.0) };
            style.opacity = Some(base_opacity * o);
        }
        "spin" => {
            style.transform = format_transform(0.0, 0.0, false, 1.0, 360.0 * p);
        }
        "ping" => {
            let q = (p / 0.75).min(1.0);
            style.transform = format_transform(0.0, 0.0, false,
                lerp(1.0, 2.0, q), 0.0);
            style.opacity = Some(base_opacity * (1.0 - q));
        }
        "bounce" => {
            // translateY -25% at 50%, easing segments approximated by the
            // animation easing already applied to p.
            let y = if p < 0.5 { lerp(0.0, -25.0, p * 2.0) }
                else { lerp(-25.0, 0.0, (p - 0.5) * 2.0) };
            style.transform = format_transform(0.0, y, true, 1.0, 0.0);
        }
        // tw-animate-css enter/exit: from/to driven by --tw-*-* vars.
        "enter" | "exit" => {
            let get = |k: &str| style.extra.get(k)
                .and_then(|v| v.trim().parse::<f32>().ok());
            let (op, tx, ty, scale, rot) = (
                get(&format!("--tw-{name}-opacity")).unwrap_or(1.0),
                style.extra.get(&format!("--tw-{name}-translate-x"))
                    .and_then(|v| v.trim().trim_end_matches("px")
                        .parse::<f32>().ok()).unwrap_or(0.0),
                style.extra.get(&format!("--tw-{name}-translate-y"))
                    .and_then(|v| v.trim().trim_end_matches("px")
                        .parse::<f32>().ok()).unwrap_or(0.0),
                get(&format!("--tw-{name}-scale")).unwrap_or(1.0),
                get(&format!("--tw-{name}-rotate")).unwrap_or(0.0),
            );
            // enter: var state -> rest; exit: rest -> var state.
            let q = if name == "enter" { 1.0 - p } else { p };
            style.opacity = Some(base_opacity * lerp(1.0, op, q));
            style.transform = format_transform(
                tx * q, ty * q, false, lerp(1.0, scale, q), rot * q);
        }
        _ => return Err(format!(
            "keyframes '{name}' have no canonical definition in surface-node \
             (known: pulse/spin/ping/bounce/enter/exit)")),
    }
    Ok(())
}

/// Apply a node's animations to its resolved style at time `t_ms`
/// (ms since mount / animation start). Returns named reasons for
/// animations that could not be applied.
pub fn animated_style(style: &Style, t_ms: f32, reduced_motion: bool)
    -> (Style, Vec<String>) {
    let mut out = style.clone();
    let (_, animations, mut dropped) = specs(style);
    if reduced_motion {
        // Correct reduced-motion behaviour: rest/end state, no motion.
        return (out, dropped);
    }
    for anim in &animations {
        if anim.duration_ms <= 0.0 {
            dropped.push(format!(
                "animation '{}' has zero duration", anim.name));
            continue;
        }
        let local = t_ms - anim.delay_ms;
        let progress = if local < 0.0 {
            if anim.fill_backwards { Some(0.0) } else { None }
        } else {
            let iter = local / anim.duration_ms;
            match anim.iterations {
                Some(n) if iter >= n => {
                    if anim.fill_forwards { Some(1.0) } else { None }
                }
                _ => Some(iter.fract()),
            }
        };
        let Some(mut p) = progress else { continue };
        // Alternate/reverse direction on the current iteration.
        if local >= 0.0 {
            let iter_idx = (local / anim.duration_ms).floor() as i64;
            let flipped = anim.reverse
                != (anim.alternate && iter_idx % 2 == 1);
            if flipped { p = 1.0 - p; }
        } else if anim.reverse {
            p = 1.0 - p;
        }
        let eased = anim.easing.eval(p);
        if let Err(reason) = apply_keyframes(&mut out, &anim.name, eased) {
            dropped.push(reason);
        }
    }
    (out, dropped)
}

/// Interpolate `from` -> `to` under `to`'s transition specs at elapsed
/// `t_ms` since the state change. Properties not covered by a spec (or
/// not interpolatable here) take the `to` value and are named.
pub fn transition_style(from: &Style, to: &Style, t_ms: f32,
                        reduced_motion: bool) -> (Style, Vec<String>) {
    let (specs, _, mut dropped) = specs(to);
    if reduced_motion || specs.is_empty() {
        return (to.clone(), dropped);
    }
    let mut out = to.clone();
    // Property -> eased progress (last matching spec wins, CSS order).
    let progress_for = |prop: &str| -> Option<f32> {
        let mut found = None;
        for spec in &specs {
            if spec.properties.iter().any(|p| p == "all" || p == prop) {
                if spec.duration_ms <= 0.0 {
                    found = Some(1.0);
                } else {
                    let x = ((t_ms - spec.delay_ms) / spec.duration_ms)
                        .clamp(0.0, 1.0);
                    found = Some(spec.easing.eval(x));
                }
            }
        }
        found
    };
    macro_rules! num_field {
        ($field:ident, $prop:expr) => {
            if let (Some(a), Some(b)) = (from.$field, to.$field) {
                if a != b {
                    match progress_for($prop) {
                        Some(p) => out.$field = Some(lerp(a, b, p)),
                        None => {}
                    }
                }
            }
        };
    }
    macro_rules! color_field {
        ($field:ident, $prop:expr) => {
            if let (Some(a), Some(b)) = (from.$field, to.$field) {
                if a != b {
                    if let Some(p) = progress_for($prop) {
                        out.$field = Some(lerp_color(a, b, p));
                    }
                }
            }
        };
    }
    color_field!(background, "background-color");
    color_field!(color, "color");
    color_field!(border_color, "border-color");
    num_field!(opacity, "opacity");
    num_field!(gap, "gap");
    num_field!(border_radius, "border-radius");
    num_field!(font_size, "font-size");
    num_field!(border_width, "border-width");
    // Length fields (px only; percent transitions named).
    for (get, set, prop) in [
        (from.width, &mut out.width, "width"),
        (from.height, &mut out.height, "height"),
        (from.min_width, &mut out.min_width, "min-width"),
        (from.min_height, &mut out.min_height, "min-height"),
    ] {
        let to_len = match prop {
            "width" => to.width, "height" => to.height,
            "min-width" => to.min_width, _ => to.min_height,
        };
        if let (Some(Length::Px(a)), Some(Length::Px(b))) = (get, to_len) {
            if a != b {
                if let Some(p) = progress_for(prop) {
                    *set = Some(Length::Px(lerp(a, b, p)));
                }
            }
        }
    }
    if from.transform != to.transform {
        if let Some(p) = progress_for("transform") {
            let a = from.transform.as_deref().unwrap_or("none");
            let b = to.transform.as_deref().unwrap_or("none");
            match (parse_transform(a), parse_transform(b)) {
                (Some((ax, ay, ap, asc, ar)), Some((bx, by, bp, bsc, br)))
                    if ap == bp => {
                    out.transform = format_transform(
                        lerp(ax, bx, p), lerp(ay, by, p), ap,
                        lerp(asc, bsc, p), lerp(ar, br, p));
                }
                _ => dropped.push(format!(
                    "transform transition '{a}' -> '{b}' not interpolatable \
                     (translate/scale/rotate only, same units)")),
            }
        }
    }
    if from.shadow != to.shadow && progress_for("box-shadow").is_some() {
        dropped.push(
            "box-shadow transition not interpolated (rest value applied)".into());
    }
    (out, dropped)
}

/// Apply animations across a resolved tree at `t_ms`.
/// Returns (tree, [(path, reason)]).
pub fn animated_tree(root: &Node, t_ms: f32, reduced_motion: bool)
    -> (Node, Vec<(Vec<usize>, String)>) {
    fn walk(n: &Node, t: f32, rm: bool, path: &mut Vec<usize>,
            losses: &mut Vec<(Vec<usize>, String)>) -> Node {
        let (style, dropped) = animated_style(&n.style, t, rm);
        for d in dropped { losses.push((path.clone(), d)); }
        // Shallow copy only: n.clone() deep-clones the subtree at
        // every level (exponential, stack overflow on the shell).
        let mut out = Node {
            kind: n.kind, key: n.key.clone(), style: style,
            attrs: n.attrs.clone(), handlers: n.handlers.clone(),
            text: n.text.clone(), children: Vec::new(),
        };
        out.children = n.children.iter().enumerate().map(|(i, c)| {
            path.push(i);
            let child = walk(c, t, rm, path, losses);
            path.pop();
            child
        }).collect();
        out
    }
    let mut losses = Vec::new();
    let tree = walk(root, t_ms, reduced_motion, &mut Vec::new(), &mut losses);
    (tree, losses)
}

/// Interpolate a whole tree between two resolved states (same structure)
/// at elapsed `t_ms` under each node's transition spec.
pub fn transition_tree(from: &Node, to: &Node, t_ms: f32,
                       reduced_motion: bool)
    -> (Node, Vec<(Vec<usize>, String)>) {
    fn walk(from: &Node, to: &Node, t: f32, rm: bool,
            path: &mut Vec<usize>,
            losses: &mut Vec<(Vec<usize>, String)>) -> Node {
        let (style, dropped) =
            transition_style(&from.style, &to.style, t, rm);
        for d in dropped { losses.push((path.clone(), d)); }
        let mut out = to.clone();
        out.style = style;
        out.children = to.children.iter().enumerate().map(|(i, c)| {
            path.push(i);
            let f = from.children.get(i).unwrap_or(c);
            let child = walk(f, c, t, rm, path, losses);
            path.pop();
            child
        }).collect();
        out
    }
    let mut losses = Vec::new();
    let tree = walk(from, to, t_ms, reduced_motion,
        &mut Vec::new(), &mut losses);
    (tree, losses)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Node;

    fn style(json: &str) -> Style { serde_json::from_str(json).unwrap() }

    #[test]
    fn easing_endpoints_and_bezier() {
        for e in ["linear", "ease", "ease-in", "ease-out", "ease-in-out",
                  "cubic-bezier(0.4,0,0.6,1)"] {
            let e = Easing::parse(e).unwrap();
            assert!(e.eval(0.0).abs() < 0.001);
            assert!((e.eval(1.0) - 1.0).abs() < 0.001);
        }
        // ease-in-out is symmetric: midpoint = 0.5
        let e = Easing::parse("ease-in-out").unwrap();
        assert!((e.eval(0.5) - 0.5).abs() < 0.001);
        // spring overshoots
        let spring = Easing::parse("cubic-bezier(0.34,1.56,0.64,1)").unwrap();
        assert!(spring.eval(0.7) > 1.0);
    }

    #[test]
    fn parse_specs() {
        let t = parse_transitions(
            "color 120ms ease, background-color 120ms cubic-bezier(0.4, 0, 0.2, 1) 20ms")
            .unwrap();
        assert_eq!(t.len(), 2);
        assert_eq!(t[0].properties, ["color"]);
        assert_eq!(t[1].delay_ms, 20.0);
        let a = parse_animations("pulse 2s cubic-bezier(0.4,0,0.6,1) infinite")
            .unwrap();
        assert_eq!(a[0].name, "pulse");
        assert_eq!(a[0].duration_ms, 2000.0);
        assert_eq!(a[0].iterations, None);
        assert!(parse_animations("x var(--d) linear").is_err());
    }

    #[test]
    fn pulse_frame_stepping() {
        let s = style(r#"{"animation":"pulse 2s cubic-bezier(0.4,0,0.6,1) infinite",
            "background":{"r":38,"g":38,"b":38}}"#);
        let (t0, d0) = animated_style(&s, 0.0, false);
        assert!(d0.is_empty());
        assert_eq!(t0.opacity, Some(1.0));
        // Mid-cycle: easing(0.5)=0.5 for this symmetric bezier -> opacity .5
        let (mid, _) = animated_style(&s, 1000.0, false);
        assert!((mid.opacity.unwrap() - 0.5).abs() < 0.01, "{:?}", mid.opacity);
        // Quarter: between 1 and .5
        let (q, _) = animated_style(&s, 500.0, false);
        assert!(q.opacity.unwrap() > 0.5 && q.opacity.unwrap() < 1.0);
        // Reduced motion: rest state
        let (rm, _) = animated_style(&s, 1000.0, true);
        assert_eq!(rm.opacity, None);
    }

    #[test]
    fn spin_enter_unknown() {
        let s = style(r#"{"animation":"spin 1s linear infinite"}"#);
        let (o, _) = animated_style(&s, 250.0, false);
        assert_eq!(o.transform.as_deref(), Some("rotate(90.00deg)"));
        let s = style(r#"{"animation":"enter 180ms ease-out",
            "extra":{"--tw-enter-opacity":"0","--tw-enter-translate-y":"8px"}}"#);
        let (o, d) = animated_style(&s, 0.0, false);
        assert!(d.is_empty(), "{d:?}");
        assert_eq!(o.opacity, Some(0.0));
        // Fill none: after the iteration the base style returns.
        let (o, _) = animated_style(&s, 180.0, false);
        assert_eq!(o.opacity, None);
        let s = style(r#"{"animation":"accordion-down 200ms ease-out"}"#);
        let (_, d) = animated_style(&s, 100.0, false);
        assert_eq!(d.len(), 1);
        assert!(d[0].contains("accordion-down"));
    }

    #[test]
    fn transition_interpolates_hover() {
        let from = style(r#"{"background":{"r":0,"g":0,"b":0}}"#);
        let to = style(r#"{"background":{"r":38,"g":38,"b":38},
            "transition":"background-color 120ms linear"}"#);
        let (mid, d) = transition_style(&from, &to, 60.0, false);
        assert!(d.is_empty());
        assert_eq!(mid.background.unwrap().r, 19);
        let (done, _) = transition_style(&from, &to, 120.0, false);
        assert_eq!(done.background.unwrap().r, 38);
        // No spec: instant
        let to2 = style(r#"{"background":{"r":38,"g":38,"b":38}}"#);
        let (o, _) = transition_style(&from, &to2, 0.0, false);
        assert_eq!(o.background.unwrap().r, 38);
    }

    #[test]
    fn tree_level() {
        let n: Node = serde_json::from_str(
            r#"{"kind":"col","children":[
                {"kind":"box","style":{"animation":"pulse 2s linear infinite"}}]}"#)
            .unwrap();
        let (tree, losses) = animated_tree(&n, 1000.0, false);
        assert!(losses.is_empty());
        assert_eq!(tree.children[0].style.opacity, Some(0.5));
    }
}
