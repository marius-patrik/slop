import { describe, expect, test } from "bun:test";
import { translate, tryTranslate } from "../../packages/kernel/src/translate";
import { irHash } from "../../packages/kernel/src/ir";
import { getPreset } from "../../packages/kernel/src/preset";
import {
  fsharp, erlang, gleam, elm, purescript, reason, rescript,
  commonLisp, scheme, racket, clojure,
} from "../../packages/kernel/src/langs/functional";
import { python } from "../../packages/kernel/src/langs/python";
import { typescript } from "../../packages/kernel/src/langs/typescript";
import { haskell } from "../../packages/kernel/src/langs/haskell";

const constructs = (r: ReturnType<typeof tryTranslate>) =>
  "report" in r ? r.report.entries.map((e) => e.construct) : [];

const PRESETS = [fsharp, erlang, gleam, elm, purescript, reason, rescript,
  commonLisp, scheme, racket, clojure];
const LANGS = ["fsharp", "erlang", "gleam", "elm", "purescript", "reason",
  "rescript", "common-lisp", "scheme", "racket", "clojure"];

/** Canonical program per language: typed add + let + if + print entry. */
const SAMPLES: Record<string, string> = {
  fsharp: `let add (a: int) (b: int) : int =
    let total = a + b
    if total > 10 then total else 0
printfn "hi"
`,
  erlang: `-module(calc).
add(A, B) ->
    Total = A + B,
    case Total > 10 of
        true -> Total;
        false -> 0
    end.
`,
  gleam: `import gleam/io
pub fn add(a: Int, b: Int) -> Int {
  let total = a + b
  case total > 10 {
    True -> total
    False -> 0
  }
}
pub fn main() {
  io.println("hi")
}
`,
  elm: `module Calc exposing (..)
add : Int -> Int -> Int
add a b =
    let
        total = a + b
    in
    if total > 10 then total else 0
`,
  purescript: `module Calc where
import Prelude
add :: Int -> Int -> Int
add a b =
  let
    total = a + b
  in
    if total > 10 then total else 0
`,
  reason: `let add = (a: int, b: int): int => {
  let total = a + b;
  if (total > 10) { total; } else { 0; };
};
Js.log("hi");
`,
  rescript: `let add = (a: int, b: int): int => {
  let total = a + b
  if total > 10 { total } else { 0 }
}
Console.log("hi")
`,
  "common-lisp": `(defun add (a b)
  (let ((total (+ a b)))
    (if (> total 10) total 0)))
(format t "hi~%")
`,
  scheme: `(define (add a b)
  (let ((total (+ a b)))
    (if (> total 10) total 0)))
(display "hi")
(newline)
`,
  racket: `#lang racket
(define (add a b)
  (let ((total (+ a b)))
    (if (> total 10) total 0)))
(displayln "hi")
`,
  clojure: `(ns calc)
(defn add [a b]
  (let [total (+ a b)]
    (if (> total 10) total 0)))
(println "hi")
`,
};

describe("preset metadata", () => {
  test("ids, extensions, semantics", () => {
    expect(PRESETS.map((p) => p.id)).toEqual([
      "lang/fsharp", "lang/erlang", "lang/gleam", "lang/elm",
      "lang/purescript", "lang/reason", "lang/rescript", "lang/common-lisp",
      "lang/scheme", "lang/racket", "lang/clojure",
    ]);
    expect(fsharp.extensions).toContain("fs");
    expect(erlang.extensions).toContain("erl");
    expect(gleam.extensions).toEqual(["gleam"]);
    expect(elm.extensions).toEqual(["elm"]);
    expect(purescript.extensions).toContain("purs");
    expect(reason.extensions).toContain("re");
    expect(rescript.extensions).toContain("res");
    expect(commonLisp.extensions).toContain("lisp");
    expect(scheme.extensions).toContain("scm");
    expect(racket.extensions).toContain("rkt");
    expect(clojure.extensions).toContain("clj");
    expect(erlang.semantics).toEqual({
      intOverflow: "bigint", division: "float", truthiness: "strict-bool",
      null: "nil", string: "utf8", async: "goroutine", memory: "gc",
    });
    expect(gleam.semantics.null).toBe("option");
    expect(elm.semantics.intOverflow).toBe("float53");
    expect(commonLisp.semantics.truthiness).toBe("python");
    expect(clojure.semantics.intOverflow).toBe("panic");
  });

  test("registered by name and extension", () => {
    expect(getPreset("f#").id).toBe("lang/fsharp");
    expect(getPreset("fs").id).toBe("lang/fsharp");
    expect(getPreset("erl").id).toBe("lang/erlang");
    expect(getPreset("gleam").id).toBe("lang/gleam");
    expect(getPreset("elm").id).toBe("lang/elm");
    expect(getPreset("purs").id).toBe("lang/purescript");
    expect(getPreset("re").id).toBe("lang/reason");
    expect(getPreset("res").id).toBe("lang/rescript");
    expect(getPreset("common lisp").id).toBe("lang/common-lisp");
    expect(getPreset("scm").id).toBe("lang/scheme");
    expect(getPreset("rkt").id).toBe("lang/racket");
    expect(getPreset("clj").id).toBe("lang/clojure");
    expect(getPreset("lang/clojure").name).toBe("Clojure");
  });
});

describe("lift to Python (struct/enum/fn/main per language)", () => {
  const cases: [string, string, string[]][] = [
    ["fsharp", `module Calc
type Point = { X: int; Y: int }
type Color = Red | Green | Blue
let add (a: int) (b: int) : int =
    let total = a + b
    if total > 10 then total else 0
[<EntryPoint>]
let main _ =
    printfn "hi %d" (add 1 2)
    0
`, ["class Point:", "X: int", "class Color(Enum):", "def add(a: int, b: int) -> int:",
      "total = (a + b)", "return total", 'print(f"hi {add(1, 2)}")']],
    ["erlang", `-module(calc).
-export([add/2, main/0]).
-record(point, {x, y}).
-spec add(integer(), integer()) -> integer().
add(A, B) ->
    Total = A + B,
    case Total > 10 of
        true -> Total;
        false -> 0
    end.
main() ->
    io:format("hi ~p~n", [add(1, 2)]).
`, ["class Point:", "def add(a: int, b: int) -> int:", "if (total > 10):",
      'print(f"hi {add(1, 2)}")']],
    ["gleam", `import gleam/io
pub type Point {
  Point(x: Int, y: Int)
}
pub type Color {
  Red
  Green
  Blue
}
pub fn add(a: Int, b: Int) -> Int {
  let total = a + b
  case total > 10 {
    True -> total
    False -> 0
  }
}
pub fn main() {
  io.println("hi")
}
`, ["import gleam.io", "class Point:", "x: int", "class Color(Enum):",
      "def add(a: int, b: int) -> int:", 'print("hi")']],
    ["elm", `module Calc exposing (..)
type alias Point = { x : Int, y : Int }
type Color = Red | Green | Blue
add : Int -> Int -> Int
add a b =
    let
        total = a + b
    in
    if total > 10 then total else 0
main =
    Debug.log "hi" (add 1 2)
`, ["class Point:", "class Color(Enum):", "def add(a: int, b: int) -> int:",
      "print(add(1, 2))"]],
    ["purescript", `module Calc where
import Prelude
import Effect (Effect)
import Effect.Console (log)
type Point = { x :: Int, y :: Int }
data Color = Red | Green | Blue
add :: Int -> Int -> Int
add a b =
  let
    total = a + b
  in
    if total > 10 then total else 0
main :: Effect Unit
main = do
  log "hi"
`, ["class Point:", "class Color(Enum):", "def add(a: int, b: int) -> int:",
      'print("hi")']],
    ["reason", `type point = {x: int, y: int};
type color = Red | Green | Blue;
let add = (a: int, b: int): int => {
  let total = a + b;
  if (total > 10) { total; } else { 0; };
};
Js.log(add(1, 2));
`, ["class Point:", "class Color(Enum):", "def add(a: int, b: int) -> int:",
      "print(add(1, 2))"]],
    ["rescript", `type point = {x: int, y: int}
type color = Red | Green | Blue
let add = (a: int, b: int): int => {
  let total = a + b
  if total > 10 { total } else { 0 }
}
Console.log(add(1, 2))
`, ["class Point:", "class Color(Enum):", "def add(a: int, b: int) -> int:",
      "print(add(1, 2))"]],
    ["common-lisp", `(defpackage :calc (:use :cl))
(in-package :calc)
(defstruct point x y)
(defun add (a b)
  (let ((total (+ a b)))
    (if (> total 10) total 0)))
(format t "hi ~a~%" (add 1 2))
`, ["class Point:", "def add(a, b):", 'print(f"hi {add(1, 2)}")']],
    ["scheme", `(import (scheme base))
(define-record-type point
  (make-point x y)
  point?
  (x point-x)
  (y point-y))
(define (add a b)
  (let ((total (+ a b)))
    (if (> total 10) total 0)))
(display (add 1 2))
(newline)
`, ["class Point:", "def add(a, b):", "print(add(1, 2))"]],
    ["racket", `#lang racket
(struct point (x y) #:transparent)
(define (add a b)
  (let ((total (+ a b)))
    (if (> total 10) total 0)))
(displayln (add 1 2))
`, ["class Point:", "def add(a, b):", "print(add(1, 2))"]],
    ["clojure", `(ns calc)
(defrecord Point [x y])
(defn add [a b]
  (let [total (+ a b)]
    (if (> total 10) total 0)))
(println (add 1 2))
`, ["class Point:", "def add(a, b):", "print(add(1, 2))"]],
  ];
  for (const [lang, src, needles] of cases) {
    test(lang, () => {
      const { code } = translate(src, lang, "python");
      for (const needle of needles) expect(code).toContain(needle);
    });
  }
});

describe("match/case/cond, lambda, map/filter, len/str lift", () => {
  test("fsharp match + List.map/filter", () => {
    const { code } = translate(`let describe n =
    match n with
    | 0 -> "zero"
    | _ -> "other"
let doubled xs = List.map (fun x -> x * 2) xs
let size = List.length [1; 2; 3]
let label = "n=" + string size
`, fsharp, python);
    expect(code).toContain('return "zero"');
    expect(code).toContain('return "other"');
    expect(code).toContain("map(lambda x: (x * 2), xs)");
    expect(code).toContain("size = len([1, 2, 3])");
    expect(code).toContain('label = ("n=" + str(size))');
  });

  test("erlang clauses + lists:map", () => {
    const { code } = translate(`-module(calc).
fact(0) -> 1;
fact(N) -> N * fact(N - 1).
doubled(Xs) -> lists:map(fun(X) -> X * 2 end, Xs).
`, erlang, python);
    expect(code).toContain("def fact(arg0):");
    expect(code).toContain("if (arg0 == 0):");
    expect(code).toContain("return (n * fact((n - 1)))");
    expect(code).toContain("map(lambda x: (x * 2), xs)");
  });

  test("gleam case + list.map/length", () => {
    const { code } = translate(`import gleam/list
pub fn describe(n: Int) -> String {
  case n {
    0 -> "zero"
    _ -> "other"
  }
}
pub fn doubled(xs: List(Int)) -> List(Int) {
  list.map(xs, fn(x) { x * 2 })
}
pub fn size(xs: List(Int)) -> Int {
  list.length(xs)
}
`, gleam, python);
    expect(code).toContain('return "zero"');
    expect(code).toContain("map(lambda x: (x * 2), xs)");
    expect(code).toContain("return len(xs)");
  });

  test("elm/purescript case + map", () => {
    const elmCode = translate(`module Calc exposing (..)
describe n =
    case n of
        0 -> "zero"
        _ -> "other"
doubled xs = List.map (\\x -> x * 2) xs
`, elm, python).code;
    expect(elmCode).toContain('return "zero"');
    expect(elmCode).toContain("map(lambda x: (x * 2), xs)");
    const psCode = translate(`module Calc where
import Prelude
describe n = case n of
  0 -> "zero"
  _ -> "other"
doubled xs = map (\\x -> x * 2) xs
`, purescript, python).code;
    expect(psCode).toContain('return "other"');
    expect(psCode).toContain("map(lambda x: (x * 2), xs)");
  });

  test("reason/rescript switch + ref counter", () => {
    const { code } = translate(`let describe = n =>
  switch (n) {
  | 0 => "zero"
  | _ => "other"
  };
let counter = () => {
  let count = ref(0);
  count := count.contents + 1;
  count.contents;
};
`, reason, python);
    expect(code).toContain('return "zero"');
    expect(code).toContain("count = 0");
    expect(code).toContain("count = (count + 1)");
    const rescriptCode = translate(`let describe = n =>
  switch n {
  | 0 => "zero"
  | _ => "other"
  }
let doubled = xs => Array.map(xs, x => x * 2)
`, rescript, python).code;
    expect(rescriptCode).toContain('return "other"');
    expect(rescriptCode).toContain("map(lambda x: (x * 2), xs)");
  });

  test("lisp cond + mapcar/map + doseq/for", () => {
    const cl = translate(`(defun describe (n)
  (cond ((= n 0) "zero")
        (t "other")))
(defun doubled (xs)
  (mapcar (lambda (x) (* x 2)) xs))
`, commonLisp, python).code;
    expect(cl).toContain('return "zero"');
    expect(cl).toContain("map(lambda x: (x * 2), xs)");
    const clj = translate(`(ns calc)
(defn describe [n]
  (cond (= n 0) "zero"
        :else "other"))
(defn run [xs]
  (doseq [x xs]
    (println x)))
`, clojure, python).code;
    expect(clj).toContain('return "other"');
    expect(clj).toContain("for x in xs:");
    const rkt = translate(`#lang racket
(define (run xs)
  (for ([x xs])
    (displayln x)))
`, racket, python).code;
    expect(rkt).toContain("for x in xs:");
  });
});

describe("emit from Python / TypeScript / Haskell", () => {
  const py = `class Point:
    x: int
    y: int
def add(a: int, b: int) -> int:
    total = a + b
    print(f"hi {total}")
    for x in [1, 2]:
        print(x)
    if total > 10:
        return total
    else:
        return 0
`;
  const needles: Record<string, string[]> = {
    fsharp: ["type Point = { X: int; Y: int }", "let add (a: int) (b: int) : int =",
      'printfn "hi %s" total', "for x in [1; 2] do"],
    erlang: ["-module(main).", "-record(point, {x :: integer(), y :: integer()}).",
      "-spec add(integer(), integer()) -> integer().", "lists:foreach"],
    gleam: ["import gleam/io", "pub type Point {", "pub fn add(a: Int, b: Int) -> Int {",
      "io.println", "list.each"],
    elm: ["module Main exposing (..)", "type alias Point = { x : Int, y : Int }",
      "add : Int -> Int -> Int", "Debug.log"],
    purescript: ["module Main where", "import Prelude", "type Point = { x :: Int, y :: Int }",
      "add :: Int -> Int -> Int", "for_"],
    reason: ["type point = {x: int, y: int};", "let add = (a: int, b: int): int => {",
      "print_endline", "Array.iter"],
    rescript: ["type point = {x: int, y: int}", "let add = (a: int, b: int): int => {",
      "Console.log", "Array.forEach"],
    "common-lisp": ["(defstruct point x y)", "(defun add (a b)", "(format t", "(dolist"],
    scheme: ["(define-record-type point", "(define (add a b)", "(for-each"],
    racket: ["#lang racket", "(struct point (x y) #:transparent)", "(define (add a b)", "(for (["],
    clojure: ["(ns main)", "(defrecord Point [x y])", "(defn add [a b]", "(println", "(doseq"],
  };
  for (const lang of LANGS) {
    test(`python -> ${lang}`, () => {
      const { code } = translate(py, python, lang);
      for (const needle of needles[lang]!) expect(code).toContain(needle);
    });
  }

  test("typescript -> clojure/gleam, haskell -> gleam/fsharp", () => {
    const ts = `function add(a: number, b: number): number {
  const total = a + b;
  console.log(total);
  return total;
}
`;
    expect(translate(ts, typescript, clojure).code).toContain("(defn add [a b]");
    expect(translate(ts, typescript, gleam).code).toContain("pub fn add");
    const hs = `add :: Int -> Int -> Int
add a b = a + b
main = putStrLn "hi"
`;
    expect(translate(hs, haskell, gleam).code).toContain("pub fn add(a: Int, b: Int) -> Int");
    expect(translate(hs, haskell, gleam).code).toContain("pub fn main()");
    expect(translate(hs, haskell, fsharp).code).toContain("let add");
  });

  test("assign + for-each emits to every new language", () => {
    const src = `def run(xs):
    total = 0
    for x in xs:
        total += x
    print(total)
    return total
`;
    for (const lang of LANGS) {
      const r = tryTranslate(src, "python", lang);
      expect("code" in r).toBe(true);
    }
    expect(translate(src, python, fsharp).code).toContain("let mutable total = 0");
    expect(translate(src, python, fsharp).code).toContain("total <- (total + x)");
    expect(translate(src, python, reason).code).toContain("let total = ref(0);");
    expect(translate(src, python, reason).code).toContain("total := (total.contents + x);");
    expect(translate(src, python, erlang).code).toContain("Total2 = (Total + X)");
  });

  test("while emits where native, T2 where not", () => {
    const src = `def run():
    i = 0
    while i < 3:
        print(i)
        i += 1
`;
    for (const lang of ["fsharp", "reason", "rescript", "common-lisp", "clojure"]) {
      const r = tryTranslate(src, "python", lang);
      if (lang === "clojure") {
        // while + assign to outer binding needs loop/recur or an atom
        expect(constructs(r)).toContain("clojure/while-assign");
      } else {
        expect("code" in r).toBe(true);
      }
    }
    for (const lang of ["erlang", "gleam", "elm", "purescript", "scheme", "racket"]) {
      expect(constructs(tryTranslate(src, "python", lang)))
        .toContain(`${lang}/while`);
    }
  });
});

describe("any -> any among new languages + Python/TypeScript/Haskell", () => {
  test("full matrix translates without refusal", () => {
    const targets = [...LANGS, "python", "typescript", "haskell"];
    for (const from of LANGS) {
      for (const to of targets) {
        if (from === to) continue;
        const r = tryTranslate(SAMPLES[from]!, from, to);
        if (!("code" in r)) {
          throw new Error(`${from} -> ${to} refused: ${
            r.report.entries.filter((e) => e.tier === "T2")
              .map((e) => e.construct).join(", ")}`);
        }
        expect(r.code).toContain("add");
      }
    }
  });

  test("round-trip IR hash stability (lift -> emit -> lift)", () => {
    for (let i = 0; i < LANGS.length; i++) {
      const preset = PRESETS[i]!;
      const first = preset.lift(SAMPLES[LANGS[i]!]!);
      const emitted = preset.emit(first.module);
      const second = preset.lift(emitted.code);
      expect(irHash(second.module)).toBe(irHash(first.module));
    }
  });
});

describe("T2 refusal, never silent (macros / actors / effects / patterns)", () => {
  const cases: [string, string, string][] = [
    ["fsharp", "let run () =\n    async {\n        return 1\n    }\n", "fsharp/computation"],
    ["fsharp", "type Shape = Circle of float | Rect of float * float\n", "fsharp/adt"],
    ["erlang", "-module(calc).\n-define(LIMIT, 10).\n", "erlang/macro"],
    ["erlang", "-module(calc).\nrun() -> spawn(fun() -> ok end).\n", "erlang/actor"],
    ["erlang", "-module(calc).\nrun() -> receive Msg -> Msg end.\n", "erlang/receive"],
    ["gleam", "import gleam/otp/actor\npub fn run() {\n  actor.start(0, fn(msg, state) { actor.continue(state) })\n}\n", "gleam/actor"],
    ["gleam", "pub fn run(xs) {\n  use x <- list.map(xs)\n  x\n}\n", "gleam/use"],
    ["elm", "port module Calc exposing (..)\nport send : String -> Cmd msg\n", "elm/port"],
    ["purescript", "module Calc where\nforeign import logIt :: String -> Effect Unit\n", "purescript/foreign"],
    ["purescript", "module Calc where\nclass Show a where\n  show :: a -> String\n", "purescript/class"],
    ["reason", 'external logIt : string => unit = "console.log";\n', "reason/external"],
    ["rescript", 'external logIt: string => unit = "console.log"\n', "rescript/external"],
    ["common-lisp", "(defmacro twice (e) `(progn ,e ,e))\n", "common-lisp/macro"],
    ["common-lisp", "(defclass point () ((x)))\n", "common-lisp/clos"],
    ["scheme", "(define-syntax swap!\n  (syntax-rules ()\n    ((_ a b) (let ((tmp a)) (set! a b) (set! b tmp)))))\n", "scheme/macro"],
    ["scheme", "(define (run) (call/cc (lambda (k) (k 1))))\n", "scheme/continuation"],
    ["racket", "(define-syntax-rule (twice e) (begin e e))\n", "racket/macro"],
    ["clojure", "(defmacro twice [e] `(do ~e ~e))\n", "clojure/macro"],
    ["clojure", "(defn run [] (swap! (atom 0) inc))\n", "clojure/effect"],
    ["clojure", "(defprotocol Shape (area [this]))\n", "clojure/protocol"],
  ];
  for (const [lang, src, construct] of cases) {
    test(`${lang}: ${construct}`, () => {
      expect(constructs(tryTranslate(src, lang, "python"))).toContain(construct);
    });
  }

  test("nested if-expression is T2 in ML dialects", () => {
    expect(constructs(tryTranslate(
      "let f x = (if x > 0 then 1 else 0) + 1\n", "fsharp", "python")))
      .toContain("fsharp/if-expr");
  });

  test("allowLossy emits with the T2 entry kept", () => {
    const r = translate("-module(calc).\n-define(LIMIT, 10).\nadd(A, B) -> A + B.\n",
      "erlang", "python", { allowLossy: true });
    expect(r.report.tier).toBe("T2");
    expect(r.report.entries.map((e) => e.construct)).toContain("erlang/macro");
    expect(r.code).toContain("def add(a, b):");
  });
});
