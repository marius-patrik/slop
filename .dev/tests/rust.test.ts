import { describe, expect, test } from "bun:test";
import { translate, tryTranslate, getPreset } from "../../packages/kernel/src/index";
import "../../packages/kernel/src/langs/rust";

const RUST_SRC = `
const MAX: i64 = 100;
struct Point { x: i64, y: i64 }
enum Color { Red, Green, Blue }
fn greet(name: &str) -> String { format!("hi {}", name) }
fn sum_to(n: i64) -> i64 {
  let mut total = 0;
  for i in 0..=n { total += i; }
  let xs = vec![1, 2, 3];
  for x in xs { println!("{}", x); }
  let inc = |x: i64| x + 1;
  while total < 10 { total += inc(0); }
  if total > MAX { println!("big"); } else { println!("{}", greet("patrik")); }
  total
}
fn find(xs: Vec<i64>, m: HashMap<String, i64>) -> Option<i64> {
  if xs.len() == 0 { return None; }
  Some(xs[0])
}
`;

describe("rust preset registration", () => {
  test("id/name/ext/semantics", () => {
    const p = getPreset("rust");
    expect(p.id).toBe("lang/rust");
    expect(p.name).toBe("Rust");
    expect(p.extensions).toContain("rs");
    expect(getPreset("rs").id).toBe("lang/rust");
    expect(p.semantics).toEqual({
      intOverflow: "panic", division: "trunc", truthiness: "strict-bool",
      null: "option", string: "utf8", async: "future", memory: "ownership",
    });
  });
});

describe("rust lift + emit roundtrip", () => {
  const { code, report } = translate(RUST_SRC, "rust", "rust");

  test("decls: const/struct/enum/fn with types", () => {
    expect(code).toContain("const MAX: i64 = 100;");
    expect(code).toContain("struct Point {");
    expect(code).toContain("pub x: i64,");
    expect(code).toContain("enum Color {");
    expect(code).toContain("Red,");
    // &str param borrows -> owned String, reported T1
    expect(code).toContain("fn greet(name: String) -> String {");
    expect(report.entries.some((e) => e.tier === "T1" && e.construct === "rust/borrow")).toBe(true);
  });

  test("implicit tail return + format! interp", () => {
    expect(code).toContain('return format!("hi {}", name);');
    expect(code).toContain("return total;");
  });

  test("let mut, inclusive range, vec!, for-each, closure, while, if/else, println!", () => {
    expect(code).toContain("let mut total = 0;");
    expect(code).toContain("for i in 0..=n {");
    expect(code).toContain("let xs = vec![1, 2, 3];");
    expect(code).toContain("for x in xs {");
    expect(code).toContain("let inc = |x: i64| (x + 1);");
    expect(code).toContain("while (total < 10) {");
    expect(code).toContain('println!("big");');
    expect(code).toContain('println!("{}", greet("patrik".to_string()));');
  });

  test("Vec/HashMap/Option types, None, Some lowered with T1", () => {
    expect(code).toContain("use std::collections::HashMap;");
    expect(code).toContain("fn find(xs: Vec<i64>, m: HashMap<String, i64>) -> Option<i64> {");
    expect(code).toContain("return None;");
    expect(code).toContain("return xs[0];");
    expect(report.entries.some((e) => e.tier === "T1" && e.construct === "rust/option-some")).toBe(true);
    expect(report.refused).toBe(false);
  });

  test("exclusive range and plain fn signature", () => {
    const r = translate("fn add(a: i64, b: i64) -> i64 { a + b }\nfn main() { for i in 0..3 { println!(\"{}\", i); } }",
      "rust", "rust");
    expect(r.code).toContain("fn add(a: i64, b: i64) -> i64 {");
    expect(r.code).toContain("return (a + b);");
    expect(r.code).toContain("for i in 0..3 {");
    expect(r.report.tier).toBe("T0");
  });
});

describe("typescript -> rust", () => {
  const { code } = translate(`
export function greet(name: string): string {
  const msg = \`hi \${name}\`;
  console.log(msg);
  return msg;
}
export function sum(n: number): number {
  let total = 0;
  const xs = [1, 2, 3];
  for (let i = 0; i < n; i++) { total += i; }
  for (const x of xs) { total += x; }
  return total;
}
`, "typescript", "rust");

  test("fn/String/format!/println!", () => {
    expect(code).toContain("pub fn greet(name: String) -> String {");
    expect(code).toContain('let msg = format!("hi {}", name);');
    expect(code).toContain('println!("{}", msg);');
  });

  test("let mut where assigned, vec!, C-for lowered to range", () => {
    expect(code).toContain("pub fn sum(n: f64) -> f64 {");
    expect(code).toContain("let mut total = 0;");
    expect(code).toContain("let xs = vec![1, 2, 3];");
    expect(code).toContain("for i in 0..n {");
    expect(code).not.toContain("for mut i");
    expect(code).toContain("for x in xs {");
  });
});

describe("rust -> python", () => {
  const { code, report } = translate(RUST_SRC, "rust", "python");

  test("def/types/format->f-string/print/range/vec->list", () => {
    expect(code).toContain("def greet(name: str) -> str:");
    expect(code).toContain('return f"hi {name}"');
    expect(code).toContain("def sum_to(n: int) -> int:");
    expect(code).toContain("for i in range(0, n + 1):");
    expect(code).toContain("xs = [1, 2, 3]");
    expect(code).toContain("for x in xs:");
    expect(code).toContain('print("big")');
    expect(code).toContain("def find(xs: list[int], m: dict[str, int]) -> Optional[int]:");
    expect(code).toContain("return None");
  });

  test("semantics delta reported, not silent", () => {
    expect(report.tier).toBe("T1");
    expect(report.entries.some((e) => e.construct === "semantics/memory")).toBe(true);
    expect(report.entries.some((e) => e.construct === "semantics/null")).toBe(true);
  });
});

describe("python -> rust", () => {
  test("fn/range/print f-string", () => {
    const { code } = translate(`
def add(a: int, b: int) -> int:
    return a + b
def show(n: int):
    for i in range(n):
        print(f"i={i}")
`, "python", "rust");
    expect(code).toContain("pub fn add(a: i64, b: i64) -> i64 {");
    expect(code).toContain("return (a + b);");
    expect(code).toContain("for i in 0..n {");
    expect(code).toContain('println!("i={}", i);');
  });
});

describe("T2 refusal / loss (never crash)", () => {
  test("literal match lowers to python (megacook2-deepen), not refused", () => {
    const r = tryTranslate(
      "fn f(x: i64) -> i64 { match x { 0 => 1, _ => 2 } }", "rust", "python");
    expect("refused" in r && r.refused).toBe(false);
    if (!("refused" in r)) expect(r.code).toContain("def f");
  });

  test("spawn + unsafe are T2 (async fn modelled T1); allowLossy emits with report", () => {
    const src = `async fn fetch() -> i64 { 1 }
fn main() {
  tokio::spawn(async move { println!("hi"); });
  unsafe { println!("u"); }
}`;
    const refused = tryTranslate(src, "rust", "typescript");
    expect("refused" in refused && refused.refused).toBe(true);
    const r = translate(src, "rust", "rust", { allowLossy: true });
    expect(r.report.tier).toBe("T2");
    for (const c of ["rust/spawn", "rust/unsafe"])
      expect(r.report.entries.some((e) => e.tier === "T2" && e.construct === c)).toBe(true);
    expect(r.report.entries.some((e) => e.tier === "T1" && e.construct === "rust/async-fn")).toBe(true);
    expect(r.code).toContain("async fn fetch() -> i64 {");
    expect(r.code).toContain("tokio::spawn(");
  });

  test("Result / ? refused, not a parse crash", () => {
    const r = tryTranslate(
      "fn load() -> Result<i64, String> { let x = read()?; Ok(x) }", "rust", "python");
    expect("refused" in r && r.refused).toBe(true);
    if ("refused" in r)
      expect(r.report.entries.some((e) => e.construct === "rust/result")).toBe(true);
  });
});
