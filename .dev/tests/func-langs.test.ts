import { describe, expect, test } from "bun:test";
import { translate, tryTranslate } from "../../packages/kernel/src/translate";
import { irHash } from "../../packages/kernel/src/ir";
import { haskell } from "../../packages/kernel/src/langs/haskell";
import { elixir } from "../../packages/kernel/src/langs/elixir";
import { lua } from "../../packages/kernel/src/langs/lua";
import { sql } from "../../packages/kernel/src/langs/sql";
import { python } from "../../packages/kernel/src/langs/python";
import { typescript } from "../../packages/kernel/src/langs/typescript";

const constructs = (r: ReturnType<typeof tryTranslate>) =>
  "report" in r ? r.report.entries.map((e) => e.construct) : [];

describe("preset metadata", () => {
  test("semantics blocks", () => {
    expect(haskell.id).toBe("lang/haskell");
    expect(haskell.extensions).toContain("hs");
    expect(haskell.semantics).toEqual({
      intOverflow: "wrap", division: "floor", truthiness: "strict-bool",
      null: "option", string: "utf8", async: "future", memory: "gc",
    });
    expect(elixir.id).toBe("lang/elixir");
    expect(elixir.extensions).toEqual(["ex", "exs"]);
    expect(elixir.semantics).toEqual({
      intOverflow: "bigint", division: "float", truthiness: "python",
      null: "nil", string: "utf8", async: "goroutine", memory: "gc",
    });
    expect(lua.id).toBe("lang/lua");
    expect(lua.extensions).toContain("lua");
    expect(lua.semantics).toEqual({
      intOverflow: "wrap", division: "float", truthiness: "python",
      null: "nil", string: "bytes", async: "coroutine", memory: "gc",
    });
    expect(sql.id).toBe("lang/sql");
    expect(sql.extensions).toContain("sql");
    expect(sql.semantics).toEqual({
      intOverflow: "panic", division: "trunc", truthiness: "strict-bool",
      null: "null", string: "utf8", async: "none", memory: "gc",
    });
  });

  test("registered by name and extension", () => {
    expect(translate("x = 1\n", "hs", "python").code).toContain("x = 1");
    expect(translate("x = 1\n", "ex", "python").code).toContain("x = 1");
    expect(translate("local x = 1\n", "lua", "python").code).toContain("x = 1");
    expect(translate("SELECT 1;\n", "sql", "python").code).toContain("select(");
  });
});

describe("Haskell -> Python", () => {
  const src = [
    "module Calc where",
    "import Data.List (sort)",
    "data Point = Point { x :: Int, y :: Int } deriving (Show)",
    "data Color = Red | Green | Blue",
    "add :: Int -> Int -> Int",
    "add a b = a + b",
    "classify :: Int -> Int",
    "classify n",
    "  | n > 10 = n",
    "  | n > 0 = 1",
    "  | otherwise = 0",
    "fact :: Int -> Int",
    "fact 0 = 1",
    "fact n = n * fact (n - 1)",
    "main :: IO ()",
    "main = do",
    "  let total = add 1 2",
    '  putStrLn ("hi " ++ show total)',
    "  print (length [1, 2])",
    "",
  ].join("\n");
  const { code } = translate(src, haskell, python);

  test("data/guards/pattern equations/do lift", () => {
    expect(code).toContain("class Point:");
    expect(code).toContain("x: int");
    expect(code).toContain("class Color(Enum):");
    expect(code).toContain("def add(a: int, b: int) -> int:");
    expect(code).toContain("return (a + b)");
    expect(code).toContain("def classify(arg0: int) -> int:");
    expect(code).toContain("if (n > 10):");
    expect(code).toContain("def fact(arg0: int) -> int:");
    expect(code).toContain("if (arg0 == 0):");
    expect(code).toContain("return (n * fact((n - 1)))");
    expect(code).toContain("def main() -> None:");
    expect(code).toContain('print(("hi " + str(total)))');
    expect(code).toContain("print(len([1, 2]))");
  });

  test("case tail, comprehension, where, lambda, range, Just", () => {
    const out = translate([
      "describe n = case n of",
      '  0 -> "zero"',
      '  _ -> "other"',
      "doubled xs = map (\\x -> x * 2) xs",
      "evens xs = [x | x <- xs, x `mod` 2 == 0]",
      "withWhere x = y + 1",
      "  where y = x * 2",
      "nums = [1..3]",
      "maybeName = Just \"pat\"",
    ].join("\n"), haskell, python).code;
    expect(out).toContain('return "zero"');
    expect(out).toContain('return "other"');
    expect(out).toContain("map(lambda x: (x * 2), xs)");
    expect(out).toContain("filter(lambda x: ((x % 2) == 0), xs)");
    expect(out).toContain("y = (x * 2)");
    expect(out).toContain("nums = range(1, (3 + 1))");
    expect(out).toContain('maybeName = "pat"');
  });
});

describe("Python -> Haskell", () => {
  const { code } = translate([
    "def add(a: int, b: int) -> int:",
    "    total = a + b",
    '    print(f"hi {total}")',
    "    for x in [1, 2]:",
    "        print(x)",
    "    if total > 10:",
    "        return total",
    "    elif total > 0:",
    "        return 1",
    "    else:",
    "        return 0",
  ].join("\n"), python, haskell);

  test("emits module/signature/do/mapM_/if", () => {
    expect(code).toContain("module Main where");
    expect(code).toContain("add :: Int -> Int -> IO Int");
    expect(code).toContain("let total = (a + b)");
    expect(code).toContain('putStrLn ("hi " ++ (show total))');
    expect(code).toContain("mapM_");
    expect(code).toContain("if (total > 10)");
    expect(code).toContain("return total");
  });

  test("pure fn stays pure; struct/enum emit as data", () => {
    const out = translate([
      "class Point:",
      "    x: int",
      "    y: int",
      "def double(x: int) -> int:",
      "    return x * 2",
    ].join("\n"), python, haskell).code;
    expect(out).toContain("data Point = Point { x :: Int, y :: Int }");
    expect(out).toContain("double :: Int -> Int");
    expect(out).toContain("double x = (x * 2)");
  });
});

describe("Elixir -> Python", () => {
  const src = [
    "defmodule Point do",
    "  defstruct [:x, :y]",
    "end",
    "defmodule Calc do",
    "  @limit 10",
    "  def add(a, b) do",
    "    total = a + b",
    '    IO.puts("hi #{total}")',
    "    m = %{a: 1}",
    "    xs = [1, 2]",
    "    for x <- xs do",
    "      IO.puts(x)",
    "    end",
    "    cond do",
    "      total > 10 -> total",
    "      total > 0 -> 1",
    "      true -> 0",
    "    end",
    "  end",
    "  def double(x), do: x * 2",
    "end",
  ].join("\n");
  const { code } = translate(src, elixir, python);

  test("defmodule/defstruct/cond/comprehension lift", () => {
    expect(code).toContain("class Point:");
    expect(code).toContain("LIMIT = 10");
    expect(code).toContain("def add(a, b):");
    expect(code).toContain('print(f"hi {total}")');
    expect(code).toContain('m = {"a": 1}');
    expect(code).toContain("for x in xs:");
    expect(code).toContain("if (total > 10):");
    expect(code).toContain("return total");
    expect(code).toContain("def double(x):");
    expect(code).toContain("return (x * 2)");
  });

  test("pipe, case, fn, atom, tuple, keyword, default param", () => {
    const out = translate([
      "defmodule M do",
      "  def run(xs, n \\\\ 1) do",
      "    ys = xs |> Enum.map(fn x -> x * n end)",
      "    pair = {:ok, ys}",
      "    opts = [mode: :fast]",
      "    case n do",
      "      0 -> :zero",
      "      _ -> :other",
      "    end",
      "  end",
      "end",
    ].join("\n"), elixir, python).code;
    expect(out).toContain("def run(xs, n = 1):");
    expect(out).toContain("Enum.map(xs, lambda x: (x * n))");
    expect(out).toContain('pair = ["ok", ys]');
    expect(out).toContain('opts = {"mode": "fast"}');
    expect(out).toContain('return "zero"');
    expect(out).toContain('return "other"');
  });
});

describe("TypeScript -> Elixir", () => {
  test("emits defmodule/def/IO.puts/comprehension", () => {
    const { code } = translate([
      "interface Point { x: number; y: number; }",
      "function add(a: number, b: number): number {",
      "  const total = a + b;",
      "  console.log(`hi ${total}`);",
      "  for (const x of [1, 2]) { console.log(x); }",
      "  if (total > 10) { return total; }",
      "  else { return 0; }",
      "}",
    ].join("\n"), typescript, elixir);
    expect(code).toContain("defmodule Point do");
    expect(code).toContain("defstruct [:x, :y]");
    expect(code).toContain("defmodule Main do");
    expect(code).toContain("def add(a, b) do");
    expect(code).toContain('IO.puts("hi #{total}")');
    expect(code).toContain("for x <- [1, 2] do");
    expect(code).toContain("if (total > 10) do");
  });
});

describe("Lua -> Python", () => {
  const src = [
    'local json = require("json")',
    "local function add(a, b)",
    "  local total = a + b",
    '  print("hi " .. total)',
    "  local m = {a = 1}",
    "  local xs = {1, 2}",
    "  for _, x in ipairs(xs) do print(x) end",
    "  for i = 1, 3 do print(i) end",
    "  if total > 10 then return total",
    "  elseif total > 0 then return 1",
    "  else return 0 end",
    "end",
    "local i = 0",
    "while i < 3 do i = i + 1 end",
    "print(#xs)",
  ].join("\n");
  const { code, report } = translate(src, lua, python);

  test("tables/for/elseif/concat/# lift", () => {
    expect(code).toContain("import json"); // alias==name collapsed
    expect(code).toContain("def add(a, b):");
    expect(code).toContain('print(("hi " + total))');
    expect(code).toContain('m = {"a": 1}');
    expect(code).toContain("for x in xs:");
    expect(code).toContain("for i in range(1, 3 + 1):");
    expect(code).toContain("return total");
    expect(code).toContain("while (i < 3):");
    expect(code).toContain("print(len(xs))");
    expect(report.entries.map((e) => e.construct)).toContain("lua/concat");
  });

  test("repeat, method call, multi-assign, anonymous fn", () => {
    const out = translate([
      "local a, b = 1, 2",
      "local f = function(x) return x * 2 end",
      "local n = 0",
      "repeat",
      "  n = n + 1",
      "until n >= 3",
      'local s = ("x"):upper()',
    ].join("\n"), lua, python);
    expect(out.code).toContain("a = 1");
    expect(out.code).toContain("b = 2");
    expect(out.code).toContain("while not (n >= 3):");
    expect(out.report.entries.map((e) => e.construct)).toContain("lua/method-call");
    expect(out.report.entries.map((e) => e.construct)).toContain("lua/repeat");
  });
});

describe("Python -> Lua", () => {
  test("emits local function/tables/ipairs/elseif", () => {
    const { code } = translate([
      "def add(a: int, b: int) -> int:",
      "    total = a + b",
      '    print(f"hi {total}")',
      "    m = {\"a\": 1}",
      "    for x in [1, 2]:",
      "        print(x)",
      "    for i in range(0, 3):",
      "        print(i)",
      "    if total > 10:",
      "        return total",
      "    elif total > 0:",
      "        return 1",
      "    else:",
      "        return 0",
    ].join("\n"), python, lua);
    expect(code).toContain("local function add(a, b)");
    expect(code).toContain('print("hi " .. tostring(total))');
    expect(code).toContain("local m = {a = 1}");
    expect(code).toContain("for _, x in ipairs({1, 2}) do");
    expect(code).toContain("for i = 0, (3 - 1) do");
    expect(code).toContain("elseif (total > 0) then");
    expect(code).toContain("return total");
  });
});

describe("SQL -> Python", () => {
  const src = [
    "CREATE TABLE users (",
    "  id INTEGER PRIMARY KEY,",
    "  name TEXT NOT NULL,",
    "  age INTEGER",
    ");",
    "CREATE TYPE color AS ENUM ('red', 'green');",
    "CREATE OR REPLACE FUNCTION add(a INTEGER, b INTEGER) RETURNS INTEGER AS $$",
    "DECLARE total INTEGER;",
    "BEGIN",
    "  total := a + b;",
    "  RAISE NOTICE 'hi %', total;",
    "  IF total > 10 THEN RETURN total;",
    "  ELSIF total > 0 THEN RETURN 1;",
    "  ELSE RETURN 0; END IF;",
    "END;",
    "$$ LANGUAGE plpgsql;",
    "SELECT id, name FROM users WHERE age > 18 ORDER BY name LIMIT 10;",
    "INSERT INTO users (id, name, age) VALUES (1, 'pat', 20);",
    "UPDATE users SET age = 21 WHERE id = 1;",
    "DELETE FROM users WHERE id = 2;",
  ].join("\n");
  const { code, report } = translate(src, sql, python);

  test("table/enum/plpgsql function lift", () => {
    expect(code).toContain("class users:");
    expect(code).toContain("id: int");
    expect(code).toContain("name: str");
    expect(code).toContain("class color(Enum):");
    expect(code).toContain("def add(a: int, b: int) -> int:");
    expect(code).toContain("total = (a + b)");
    expect(code).toContain('print(f"hi {total}")');
    expect(code).toContain("return total");
    expect(report.entries.map((e) => e.construct)).toContain("sql/constraint");
  });

  test("DML lifts to structured calls", () => {
    expect(code).toContain('select({"columns": [id, name], "from": "users", "where": (age > 18), "orderBy": [name], "limit": 10})');
    expect(code).toContain('insert({"table": "users", "values": {"id": 1, "name": "pat", "age": 20}})');
    expect(code).toContain('update({"table": "users", "set": {"age": 21}, "where": (id == 1)})');
    expect(code).toContain('delete({"table": "users", "where": (id == 2)})');
  });

  test("join/group/having/case/in/like/is null", () => {
    const out = translate(
      "SELECT u.name, COUNT(*) AS n, CASE WHEN u.age >= 18 THEN 'adult' ELSE 'minor' END AS kind " +
      "FROM users u JOIN orders o ON o.user_id = u.id " +
      "WHERE u.name LIKE 'p%' AND u.deleted_at IS NULL AND u.id IN (1, 2) " +
      "GROUP BY u.name, u.age HAVING COUNT(*) > 1 ORDER BY n DESC;",
      sql, python).code;
    expect(out).toContain('"joins"');
    expect(out).toContain("caseWhen((u.age >= 18), \"adult\", \"minor\")");
    expect(out).toContain('like(u.name, "p%")');
    expect(out).toContain("(u.deleted_at == None)");
    expect(out).toContain("(u.id in [1, 2])");
    expect(out).toContain('"groupBy"');
    expect(out).toContain('"having"');
    expect(out).toContain("desc(n)");
  });

  test("LANGUAGE sql body and view", () => {
    const out = translate([
      "CREATE FUNCTION double_it(x INTEGER) RETURNS INTEGER AS 'SELECT x * 2' LANGUAGE sql;",
      "CREATE VIEW adults AS SELECT id FROM users WHERE age >= 18;",
    ].join("\n"), sql, python).code;
    expect(out).toContain("def double_it(x: int) -> int:");
    expect(out).toContain("return (x * 2)");
    expect(out).toContain("adults = select(");
  });
});

describe("Python -> SQL", () => {
  test("emits plpgsql function with DECLARE/RAISE/FOR/ELSIF", () => {
    const { code } = translate([
      "def add(a: int, b: int) -> int:",
      "    total = a + b",
      '    print(f"hi {total}")',
      "    for i in range(0, 3):",
      "        print(i)",
      "    if total > 10:",
      "        return total",
      "    elif total > 0:",
      "        return 1",
      "    else:",
      "        return 0",
    ].join("\n"), python, sql);
    expect(code).toContain("CREATE OR REPLACE FUNCTION add(a INTEGER, b INTEGER) RETURNS INTEGER AS $$");
    expect(code).toContain("DECLARE");
    expect(code).toContain("total INTEGER;");
    expect(code).toContain("total := (a + b);");
    expect(code).toContain("RAISE NOTICE 'hi %', total;");
    expect(code).toContain("FOR i IN 0..(3 - 1) LOOP");
    expect(code).toContain("ELSIF (total > 0) THEN");
    expect(code).toContain("$$ LANGUAGE plpgsql;");
  });

  test("struct/enum emit as CREATE TABLE / CREATE TYPE", () => {
    const out = translate([
      "class Point:",
      "    x: int",
      "    y: int",
    ].join("\n"), python, sql).code;
    expect(out).toContain("CREATE TABLE Point (");
    expect(out).toContain("x INTEGER");
  });
});

describe("round-trip IR hash stability (lift -> emit -> lift)", () => {
  const cases: [string, typeof haskell, string][] = [
    ["haskell", haskell, "add :: Int -> Int -> Int\nadd a b = a + b\n"],
    ["elixir", elixir, "defmodule Main do\n  def add(a, b) do\n    a + b\n  end\nend\n"],
    ["lua", lua, "local function add(a, b)\n  return a + b\nend\n"],
    ["sql", sql, "CREATE FUNCTION add(a INTEGER, b INTEGER) RETURNS INTEGER AS $$\nBEGIN\n  RETURN a + b;\nEND;\n$$ LANGUAGE plpgsql;\n"],
  ];
  for (const [label, preset, src] of cases) {
    test(label, () => {
      const first = preset.lift(src);
      const emitted = preset.emit(first.module);
      const second = preset.lift(emitted.code);
      expect(irHash(second.module)).toBe(irHash(first.module));
    });
  }
});

describe("cross functional/SQL pairs", () => {
  test("haskell -> elixir, elixir -> lua, lua -> sql, sql -> haskell", () => {
    expect(translate("add :: Int -> Int -> Int\nadd a b = a + b\n", haskell, elixir).code)
      .toContain("def add(a, b) do");
    expect(translate("defmodule M do\n  def add(a, b), do: a + b\nend\n", elixir, lua).code)
      .toContain("local function add(a, b)");
    expect(translate("local function add(a, b) return a + b end\n", lua, sql).code)
      .toContain("CREATE OR REPLACE FUNCTION add");
    expect(translate("SELECT id FROM users WHERE age > 18;\n", sql, haskell).code)
      .toContain("module Main where");
  });
});

describe("T2 refusal, never silent", () => {
  test("haskell nested if / typeclass / payload ADT", () => {
    expect(constructs(tryTranslate("f x = (if x > 0 then 1 else 0) + 1\n", "haskell", "python")))
      .toContain("haskell/if-expr");
    expect(constructs(tryTranslate("class Show a where\n  show :: a -> String\n", "haskell", "python")))
      .toContain("haskell/class");
    expect(constructs(tryTranslate("data Shape = Circle Double | Rect Double Double\n", "haskell", "python")))
      .toContain("haskell/adt");
  });

  test("elixir guard / multi-clause / macro / while emit", () => {
    expect(constructs(tryTranslate(
      "defmodule M do\n  def f(x) when x > 0, do: 1\nend\n", "elixir", "python")))
      .toContain("elixir/guard");
    expect(constructs(tryTranslate(
      "defmodule M do\n  def f(0), do: 1\n  def f(n), do: n\nend\n", "elixir", "python")))
      .toContain("elixir/multi-clause");
    expect(constructs(tryTranslate(
      "defmodule M do\n  defmacro m(x), do: x\nend\n", "elixir", "python")))
      .toContain("elixir/macro");
    expect(constructs(tryTranslate(
      "i = 0\nwhile i < 3:\n    i += 1\n", "python", "elixir")))
      .toContain("elixir/while");
  });

  test("lua goto / metatable / continue emit / for step", () => {
    expect(constructs(tryTranslate("goto done\n::done::\n", "lua", "python")))
      .toContain("lua/goto");
    expect(constructs(tryTranslate("local t = setmetatable({}, {})\n", "lua", "python")))
      .toContain("lua/metatable");
    expect(constructs(tryTranslate(
      "for x in [1, 2]:\n    continue\n", "python", "lua")))
      .toContain("lua/continue");
    expect(constructs(tryTranslate(
      "for i = 1, 10, 2 do print(i) end\n", "lua", "python")))
      .toContain("lua/for-step");
  });

  test("sql cte / union / transaction / subquery / drop", () => {
    expect(constructs(tryTranslate(
      "WITH x AS (SELECT 1) SELECT * FROM x;\n", "sql", "python"))).toContain("sql/cte");
    expect(constructs(tryTranslate(
      "SELECT id FROM a UNION SELECT id FROM b;\n", "sql", "python"))).toContain("sql/set-op");
    expect(constructs(tryTranslate("BEGIN;\nSELECT 1;\nCOMMIT;\n", "sql", "python")))
      .toContain("sql/transaction");
    expect(constructs(tryTranslate(
      "SELECT * FROM users WHERE id IN (SELECT user_id FROM orders);\n", "sql", "python")))
      .toContain("sql/subquery");
    expect(constructs(tryTranslate("DROP TABLE users;\n", "sql", "python")))
      .toContain("sql/drop");
  });

  test("allowLossy emits with the T2 entry kept", () => {
    const r = translate("WITH x AS (SELECT 1) SELECT * FROM x;\n", "sql", "python",
      { allowLossy: true });
    expect(r.report.tier).toBe("T2");
    expect(r.report.entries.map((e) => e.construct)).toContain("sql/cte");
  });
});
