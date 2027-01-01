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
