#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Point {
    pub x: i64,
    pub y: i64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Shape {
    Dot,
    Line { a: Point, b: Point },
}

pub trait Area {
    fn area(&self) -> i64;
}

impl Shape {
    pub fn scaled(&self, factor: i64) -> i64 {
        self.area() * factor
    }
}

impl Area for Shape {
    fn area(&self) -> i64 {
        match self {
            Shape::Line { a, b } => (b.x - a.x) * (b.y - a.y),
            Shape::Dot => 0,
        }
    }
}

pub fn checked(n: i64) -> Option<i64> {
    if n < 0 {
        return None;
    }
    Some(n * 2)
}

pub fn total(shapes: &[Shape]) -> i64 {
    let mut sum = 0;
    for s in shapes {
        sum += s.area();
    }
    sum
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TooBig {
    pub n: u64,
}

pub fn checked_big(n: u64) -> Result<u64, TooBig> {
    if n > 100 {
        return Err(TooBig { n });
    }
    Ok(n)
}

pub fn use_checked_big(n: u64) -> Result<u64, TooBig> {
    let a = checked_big(n)?;
    Ok(a + 1)
}

pub fn macro_demo(n: i64) -> String {
    let xs: Vec<i64> = vec![1, 2, 3];
    let big = matches!(n, 10 | 20);
    assert_eq!(xs.len(), 3);
    format!("{}-{}", n, big)
}

pub fn describe(x: Option<i64>) -> i64 {
    if let Some(v) = x {
        v
    } else {
        0
    }
}

pub fn boom() -> u64 {
    panic!("boom")
}
