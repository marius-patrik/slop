import { test, expect } from "bun:test";
import { s } from "../src/v2/schema.ts";
import type { ComponentDef } from "../src/v2/core.ts";
import {
  collectEnums, diffComponents, diffSchemas, genRustCrateWithEnums, genRustEnum,
  genSignatures, genTsEnum, genTsTypes, isBreaking, rustType, rustVariant,
  summarizeDiff, tsType, tsUnion,
} from "../src/v2/codegen/index.ts";
import { Counter } from "../examples/counter-v2/Counter.tsx";

const status = s.enum(["open", "in-progress", "done"]);

// Fixture exercising every enum position: state, arg, optional, array,
// nested object field, return value. Cast: codegen only reads
// name/props/params/state/actions, view/initial are irrelevant here.
const Task = {
  name: "Task",
  props: s.object({}), params: s.object({}),
  state: s.object({ status, priority: s.integer() }),
  actions: {
    setStatus: {
      input: s.object({ status, note: s.optional(s.string()) }),
      rust: "task_set_status",
      args: {
        current: { from: "state", path: "status" },
        status: { from: "input", path: "status" },
        note: { from: "input", path: "note" },
      },
      returns: status,
    },
    assign: {
      input: s.object({ assignee: s.string(), labels: s.array(s.enum(["bug", "feature"])) }),
      rust: "task_assign",
      args: { assignee: { from: "input" }, labels: { from: "input" } },
      returns: s.object({
        ownerName: s.string(),
        level: s.enum(["low", "high"]),
        history: s.array(s.enum(["open", "done"])),
      }),
    },
  },
} as unknown as ComponentDef;

// --- enum -> Rust enum + TS union -------------------------------------------

test("enum: Rust enum snapshot (serde wire names = schema strings)", () => {
  expect(genRustEnum(status, "TaskStatus")).toBe(`#[derive(serde::Serialize, serde::Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum TaskStatus {
    #[serde(rename = "open")]
    Open,
    #[serde(rename = "in-progress")]
    InProgress,
    #[serde(rename = "done")]
    Done,
}

impl TaskStatus {
    pub const ALL: [TaskStatus; 3] = [TaskStatus::Open, TaskStatus::InProgress, TaskStatus::Done];
    pub fn as_str(&self) -> &'static str {
        match self {
            TaskStatus::Open => "open",
            TaskStatus::InProgress => "in-progress",
            TaskStatus::Done => "done",
        }
    }
}`);
});

test("enum: TS union + named declaration snapshot", () => {
  expect(tsUnion(status)).toBe(`"open" | "in-progress" | "done"`);
  expect(genTsEnum(status, "TaskStatus")).toBe(
    `export type TaskStatus = "open" | "in-progress" | "done";\n` +
    `export const TASK_STATUS_VALUES: readonly TaskStatus[] = ["open", "in-progress", "done"];`);
  expect(tsType(s.array(status))).toBe(`("open" | "in-progress" | "done")[]`);
  expect(rustType(s.optional(s.array(status)), "task_status")).toBe("Option<Vec<TaskStatus>>");
});

test("enum: invalid value sets fail loud, never generate broken Rust", () => {
  expect(rustVariant("2fa")).toBe("V2fa");
  expect(() => genRustEnum(s.enum([]), "Empty")).toThrow("no values");
  expect(() => genRustEnum(s.enum(["a", "a"]), "Dup")).toThrow("duplicate value");
  // distinct wire values, same Rust variant after PascalCase
  expect(() => genRustEnum(s.enum(["in-progress", "in_progress"]), "Clash")).toThrow("both map to Rust variant InProgress");
  expect(() => genRustEnum(s.string(), "Nope")).toThrow("not enum");
  // same generated name, different value sets: hard error, no silent rename
  expect(() => collectEnums(s.object({ a: s.enum(["x"]) }), "t", [{ name: "TA", values: ["y"] }]))
    .toThrow("conflicting value sets");
});

// --- generated signatures: exact snapshots -----------------------------------

test("snapshot: generated Rust + TS signatures (enum fixture)", () => {
  const sig = genSignatures(Task);
  expect(sig.rust).toEqual([
    "pub fn task_set_status(current: TaskSetStatusCurrent, status: TaskSetStatusCurrent, note: Option<String>) -> TaskSetStatusCurrent",
    "pub fn task_assign(assignee: String, labels: Vec<TaskAssignLabels>) -> TaskAssignResult",
  ]);
  expect(sig.ts).toEqual([
    `declare function task_set_status(current: TaskSetStatusCurrent, status: TaskSetStatusCurrent, note: string | undefined): TaskSetStatusCurrent;`,
    `declare function task_assign(assignee: string, labels: TaskAssignLabels[]): TaskAssignResult;`,
  ]);
  // shape-canonical: the same enum value set is ONE type everywhere
  expect(sig.enums.map((e) => e.name)).toEqual([
    "TaskSetStatusCurrent", "TaskAssignLabels", "TaskAssignResultLevel", "TaskAssignResultHistory",
  ]);
  expect(sig.structs).toEqual(["TaskAssignResult"]);
});

test("snapshot: generated signatures (Counter, no enums — regression)", () => {
  const sig = genSignatures(Counter);
  expect(sig.rust).toEqual([
    "pub fn counter_increment(value: i64, amount: i64) -> i64",
    "pub fn counter_add(value: i64, amount: i64) -> i64",
    "pub fn counter_reset(value: i64) -> i64",
  ]);
  expect(sig.ts).toEqual([
    "declare function counter_increment(value: number, amount: number): number;",
    "declare function counter_add(value: number, amount: number): number;",
    "declare function counter_reset(value: number): number;",
  ]);
  expect(sig.enums).toEqual([]);
});

test("snapshot: TS type declarations for generated enums/structs", () => {
  const ts = genTsTypes(Task);
  expect(ts).toContain(`export type TaskAssignLabels = "bug" | "feature";`);
  expect(ts).toContain(`export interface TaskAssignResult {
  ownerName: string;
  level: TaskAssignResultLevel;
  history: TaskAssignResultHistory[];
}`);
});

test("crate: enum-aware lib.rs, serde renames, dispatch arms", () => {
  const { cargoToml, libRs, functionsStub } = genRustCrateWithEnums(Task);
  expect(cargoToml).toContain(`name = "slop-task"`);
  expect(libRs).toContain("pub enum TaskSetStatusCurrent {");
  expect(libRs).toContain(`#[serde(rename = "in-progress")]`);
  // camelCase schema field keeps its wire name over snake_case Rust field
  expect(libRs).toContain(`#[serde(rename = "ownerName")] pub owner_name: String,`);
  expect(libRs).toContain("pub level: TaskAssignResultLevel,");
  expect(libRs).toContain(`"task_set_status" => {`);
  expect(libRs).toContain("dispatch_wasm");
  expect(functionsStub).toContain(
    "pub fn task_assign(assignee: String, labels: Vec<TaskAssignLabels>) -> TaskAssignResult {");
});

// --- schema breaking-change diff ----------------------------------------------

const kinds = (a: Parameters<typeof diffSchemas>[0], b: Parameters<typeof diffSchemas>[1]) =>
  diffSchemas(a, b).map((c) => `${c.path}:${c.kind}:${c.severity}`);

test("diff: additive changes are compatible", () => {
  const before = s.object({ name: s.string(), count: s.integer() });
  expect(diffSchemas(before, before)).toEqual([]);
  expect(kinds(before, s.object({
    name: s.string(), count: s.number(), // widened
    nick: s.optional(s.string()),       // additive optional
    level: s.integer({ default: 1 }),    // additive defaulted
  }))).toEqual([
    "level:field-added:non-breaking",
    "nick:field-added:non-breaking",
    "count:type-widened:non-breaking",
  ]);
  expect(isBreaking(diffSchemas(status, s.enum(["open", "in-progress", "done", "archived"])))).toBe(false);
  expect(isBreaking(diffSchemas(s.integer({ min: 1, max: 9 }), s.integer({ min: 0, max: 10 })))).toBe(false);
  expect(isBreaking(diffSchemas(s.string(), s.optional(s.string())))).toBe(false);
});

test("diff: removed / renamed / required-added are breaking", () => {
  const before = s.object({ name: s.string(), count: s.integer() });
  expect(kinds(before, s.object({ name: s.string() })))
    .toEqual(["count:field-removed:breaking"]);
  // same structure, new name = rename, reported once (not remove+add)
  expect(kinds(before, s.object({ name: s.string(), total: s.integer() })))
    .toEqual(["count:field-renamed:breaking"]);
  expect(kinds(before, s.object({ name: s.string(), count: s.integer(), owner: s.string() })))
    .toEqual(["owner:required-added:breaking"]);
  // optional -> required, and default dropped
  expect(kinds(s.object({ a: s.optional(s.string()) }), s.object({ a: s.string() })))
    .toEqual(["a:required-added:breaking"]);
  expect(kinds(s.object({ a: s.integer({ default: 1 }) }), s.object({ a: s.integer() })))
    .toContain("a:required-added:breaking");
});

test("diff: type narrowing is breaking, incl. nested + enum values", () => {
  expect(kinds(s.number(), s.integer())).toEqual(["<root>:type-narrowed:breaking"]);
  expect(kinds(s.string(), status)).toEqual(["<root>:type-narrowed:breaking"]);
  expect(kinds(status, s.string())).toEqual(["<root>:type-widened:non-breaking"]);
  expect(kinds(status, s.enum(["open", "done"])))
    .toEqual([`<root>:enum-value-removed:breaking`]);
  expect(kinds(s.object({ tags: s.array(s.number()) }), s.object({ tags: s.array(s.integer()) })))
    .toEqual(["tags[]:type-narrowed:breaking"]);
  expect(kinds(s.integer({ min: 0 }), s.integer({ min: 1 })))
    .toEqual(["<root>:bound-narrowed:breaking"]);
  expect(kinds(s.nullable(s.string()), s.string()))
    .toEqual(["<root>:type-narrowed:breaking"]);
  expect(kinds(s.string(), s.boolean())).toEqual(["<root>:type-changed:breaking"]);
  const summary = summarizeDiff(diffSchemas(s.object({ a: s.string() }), s.object({ a: s.string(), b: s.optional(s.string()) })));
  expect(summary.verdict).toBe("compatible");
  expect(summary.nonBreaking).toHaveLength(1);
});

test("diff: component actions removed/renamed/added + input narrowing", () => {
  const renamed = {
    ...Task,
    actions: {
      setState: { ...(Task.actions as any).setStatus },
      assign: { ...(Task.actions as any).assign },
      archive: {
        input: s.object({}), rust: "task_archive", args: {}, returns: s.boolean(),
      },
    },
  } as unknown as ComponentDef;
  const changes = diffComponents(Task, renamed);
  expect(changes.map((c) => `${c.path}:${c.kind}:${c.severity}`)).toEqual([
    "actions.setStatus:action-renamed:breaking",
    "actions.archive:action-added:non-breaking",
  ]);
  expect(isBreaking(changes)).toBe(true);
});

// --- shape-canonical types + const binds (sdk3) ------------------------------
import { Todo } from "../examples/components/Todo.tsx";
import { Timer } from "../examples/components/Timer.tsx";

test("canonical: Todo whole-state in/out is one struct, priority one enum", () => {
  const sig = genSignatures(Todo as never);
  expect(sig.rust[0]).toBe(
    "pub fn todo_add(state: TodoAddState, title: String, priority: TodoAddStateItemsPriority) -> TodoAddState");
  expect(sig.structs).toEqual(["TodoAddState", "TodoAddStateItems"]);
  expect(sig.enums.map((e) => e.name)).toEqual(["TodoAddStateItemsPriority"]);
  const { libRs } = genRustCrateWithEnums(Todo as never);
  expect(libRs).toContain(`#[serde(rename = "nextId")] pub next_id: i64,`);
  expect(libRs).toContain("pub priority: TodoAddStateItemsPriority,");
  expect(libRs).not.toContain("TodoToggleState");
  const timer = genSignatures(Timer as never);
  expect(timer.enums.map((e) => e.values)).toEqual([["idle", "running", "paused"]]);
  expect(timer.rust[0]).toContain("state: TimerStartState, now: i64) -> TimerStartState");
});

test("const binds are generated parameters, not silently dropped", () => {
  const def = {
    name: "Consty", props: s.object({}), params: s.object({}), state: s.object({ n: s.integer() }),
    actions: { bump: {
      input: s.object({}), rust: "consty_bump",
      args: { value: { from: "state", path: "n" }, by: { from: "const", value: 5 }, tag: { from: "const", value: "x" } },
      returns: s.integer(),
    } },
  } as unknown as ComponentDef;
  expect(genSignatures(def).rust).toEqual(["pub fn consty_bump(value: i64, by: i64, tag: String) -> i64"]);
});
