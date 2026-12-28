import { test, expect } from "bun:test";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineComponent, s, tsHost } from "../src/v2/core.ts";
import {
  CURRENT_VERSION, FORMAT, PersistenceAppendError, PersistenceCorruptionError,
  SNAPSHOT_PLACEHOLDER, StoreLockedError, UnsupportedVersionError, canonical,
  compactLog, encodeRecord, loadLog, openPersistentInstance, restoreInstance,
} from "../src/v2/persistence/index.ts";
import { Counter } from "../examples/counter-v2/Counter.tsx";

const host = () => tsHost([Counter]);
const tmp = () => join(mkdtempSync(join(tmpdir(), "slop-persist-")), "log.jsonl");
const lines = (p: string) => readFileSync(p, "utf8").trimEnd().split("\n");

async function seeded(p: string, n = 3) {
  const store = await openPersistentInstance(Counter, host(), p, {
    id: "c1", props: { label: "Hits", initial: 10 }, params: { step: 2 },
  });
  for (let i = 0; i < n; i++) await store.dispatch("increment", { amount: 2 });
  return store;
}

test("restart parity: state/props/params/events survive close+reopen, seq continues", async () => {
  const p = tmp();
  const a = await seeded(p);
  await a.dispatch("add", { amount: -6 });
  const before = structuredClone(a.instance.snapshot());
  a.close();

  const b = await openPersistentInstance(Counter, host(), p);
  expect(b.instance.snapshot()).toEqual(before);
  expect(b.instance.state).toEqual({ count: 10 });
  expect(b.lastSeq).toBe(3);
  await b.dispatch("increment", {});
  expect(b.instance.events.at(-1)!.seq).toBe(4);
  expect(b.instance.state.count).toBe(11);
  b.close();

  const { instance, meta } = await restoreInstance(Counter, host(), p);
  expect(instance.state.count).toBe(11);
  expect(meta).toMatchObject({ component: "Counter", id: "c1", lastSeq: 4, eventCount: 5, baseSeq: -1 });
});

test("log is append-only JSONL with hash chain; loadLog verifies it", async () => {
  const p = tmp();
  const a = await seeded(p, 2);
  a.close();
  const recs = lines(p).map((l) => JSON.parse(l));
  expect(recs.map((r) => r.kind)).toEqual(["header", "event", "event"]);
  expect(recs[0]).toMatchObject({ format: FORMAT, v: CURRENT_VERSION, component: "Counter", baseSeq: -1 });
  expect(recs[1].prev).toBe(recs[0].checksum);
  expect(recs[2].prev).toBe(recs[1].checksum);
  expect(loadLog(p).events.map((e) => e.seq)).toEqual([0, 1]);
});

test("concurrent dispatches serialize; log seqs are 0..n-1 with no gaps", async () => {
  const p = tmp();
  const a = await openPersistentInstance(Counter, host(), p);
  await Promise.all(Array.from({ length: 20 }, () => a.dispatch("increment", {})));
  a.close();
  expect(loadLog(p).events.map((e) => e.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i));
  const { instance } = await restoreInstance(Counter, host(), p);
  expect(instance.state.count).toBe(20);
});

test("snapshot record mid-log restores; snapshot+compaction cuts history, seq continues", async () => {
  const p = tmp();
  const a = await seeded(p, 5); // count 20
  expect(await a.snapshot()).toEqual({ throughSeq: 4 });
  await a.dispatch("add", { amount: 1 }); // 21, seq 5
  a.close();
  let restored = await restoreInstance(Counter, host(), p);
  expect(restored.instance.state.count).toBe(21);
  expect(restored.meta.snapshotThroughSeq).toBe(4);
  expect(restored.instance.events.length).toBe(6);

  const b = await openPersistentInstance(Counter, host(), p);
  const { throughSeq, bytesBefore, bytesAfter } = await b.compact();
  expect(throughSeq).toBe(5);
  expect(bytesAfter).toBeLessThan(bytesBefore);
  expect(lines(p).length).toBe(2); // header + snapshot
  await b.dispatch("increment", {}); // seq must continue at 6, not restart
  expect(b.instance.events.at(-1)!.seq).toBe(6);
  b.close();

  restored = await restoreInstance(Counter, host(), p);
  expect(restored.instance.state.count).toBe(22);
  expect(restored.meta.baseSeq).toBe(5);
  // compacted prefix = explicit placeholders (core seq = events.length)
  expect(restored.instance.events.slice(0, 6).every((e) => e.action === SNAPSHOT_PLACEHOLDER)).toBe(true);
  expect(restored.instance.events.at(-1)).toMatchObject({ seq: 6, action: "increment" });
});

test("offline compactLog with throughSeq keeps + re-chains the tail", async () => {
  const p = tmp();
  const a = await seeded(p, 5); // count 20
  a.close();
  const out = await compactLog(Counter, host(), p, { throughSeq: 2 });
  expect(out).toMatchObject({ throughSeq: 2, tailEvents: 2 });
  const { instance, meta } = await restoreInstance(Counter, host(), p);
  expect(instance.state.count).toBe(20);
  expect(meta.baseSeq).toBe(2);
  expect(instance.events.filter((e) => e.action === "increment").map((e) => e.seq)).toEqual([3, 4]);
  await expect(compactLog(Counter, host(), p, { throughSeq: 99 })).rejects.toThrow(/outside/);
});

test("corruption is fail-closed and named: checksum, torn line, invalid JSON, empty", async () => {
  const p = tmp();
  const a = await seeded(p, 2);
  a.close();
  const good = readFileSync(p, "utf8");

  const tampered = good.replace('"result":14', '"result":99');
  expect(tampered).not.toBe(good);
  writeFileSync(p, tampered);
  await expect(restoreInstance(Counter, host(), p)).rejects.toThrow(PersistenceCorruptionError);
  await expect(restoreInstance(Counter, host(), p)).rejects.toThrow(/checksum-mismatch|checksum does not match/);
  try { loadLog(p); } catch (e) {
    expect((e as PersistenceCorruptionError).code).toBe("checksum-mismatch");
    expect((e as PersistenceCorruptionError).line).toBe(3);
  }

  writeFileSync(p, good.slice(0, -10)); // torn final line
  try { loadLog(p); expect.unreachable(); } catch (e) {
    expect((e as PersistenceCorruptionError).code).toBe("truncated-line");
  }
  writeFileSync(p, `${good}not json\n`);
  try { loadLog(p); expect.unreachable(); } catch (e) {
    expect((e as PersistenceCorruptionError).code).toBe("invalid-json");
  }
  writeFileSync(p, "");
  try { loadLog(p); expect.unreachable(); } catch (e) {
    expect((e as PersistenceCorruptionError).code).toBe("empty-log");
  }
  await expect(restoreInstance(Counter, host(), `${p}.missing`)).rejects.toThrow(/no event log/);
});

// hand-build a validly-chained log to reach semantic corruption checks
function craft(records: Record<string, unknown>[]): string {
  const p = tmp();
  let prev = "genesis";
  let out = "";
  for (const r of records) {
    const enc = encodeRecord(prev, r);
    out += enc.line;
    prev = enc.checksum;
  }
  writeFileSync(p, out);
  return p;
}
const header = (over: Record<string, unknown> = {}) => ({
  kind: "header", format: FORMAT, v: 1, component: "Counter", id: "c1",
  props: { label: "Hits", initial: 0 }, params: { step: 1, accent: "#a3a3a3" },
  initialState: { count: 0 }, baseSeq: -1, createdAt: 1, ...over,
});
const ev = (seq: number, over: Record<string, unknown> = {}) => ({
  kind: "event", v: 1, seq, action: "increment", input: { amount: 1 }, result: seq + 1, at: 1, ...over,
});

test("semantic corruption with valid chain: seq gap, unknown action/field, schema, snapshot mismatch", async () => {
  try { loadLog(craft([header(), ev(1)])); expect.unreachable(); } catch (e) {
    expect((e as PersistenceCorruptionError).code).toBe("seq-gap");
  }
  try { loadLog(craft([header(), ev(0), ev(0)])); expect.unreachable(); } catch (e) {
    expect((e as PersistenceCorruptionError).code).toBe("seq-duplicate");
  }
  await expect(restoreInstance(Counter, host(), craft([header(), ev(0, { action: "explode" })])))
    .rejects.toThrow(/unknown action "explode"/);
  try { loadLog(craft([header(), ev(0, { bogus: 1 })])); expect.unreachable(); } catch (e) {
    expect((e as PersistenceCorruptionError).code).toBe("unknown-field");
  }
  await expect(restoreInstance(Counter, host(), craft([header(), ev(0, { result: "lots" })])))
    .rejects.toThrow(/schema-invalid|expected integer/);
  await expect(restoreInstance(Counter, host(),
    craft([header(), ev(0), { kind: "snapshot", v: 1, throughSeq: 0, state: { count: 999 }, at: 1 }])))
    .rejects.toThrow(/snapshot state/);
  await expect(restoreInstance(Counter, host(), craft([header({ component: "Other" })])))
    .rejects.toThrow(/log is for "Other"/);
  await expect(restoreInstance(Counter, host(), craft([header()]), { id: "nope" }))
    .rejects.toThrow(/log id "c1"/);
});

test("versioning: v0 migrates via hook, unhooked/future versions fail closed", async () => {
  // v0 shape: event used `name` instead of `action`
  const p = craft([
    header({ v: 0 }),
    { kind: "event", v: 0, seq: 0, name: "increment", input: { amount: 3 }, result: 3, at: 1 },
  ]);
  await expect(restoreInstance(Counter, host(), p)).rejects.toThrow(UnsupportedVersionError);
  const migrations = {
    0: (r: Record<string, unknown>) => {
      const { name, ...rest } = r;
      return { ...rest, v: 1, ...(name !== undefined ? { action: name } : {}) };
    },
  };
  const { instance } = await restoreInstance(Counter, host(), p, { migrations });
  expect(instance.state.count).toBe(3);
  await expect(restoreInstance(Counter, host(), craft([header({ v: 99 })]), { migrations }))
    .rejects.toThrow(UnsupportedVersionError);
});

test("dispatch replay re-executes and catches host divergence; result replay does not need host", async () => {
  const p = tmp();
  const a = await seeded(p, 2);
  a.close();
  const ok = await restoreInstance(Counter, host(), p, { replay: "dispatch" });
  expect(ok.instance.state.count).toBe(14);
  const lyingHost = { kind: "lying", call: async () => 12345 };
  await expect(restoreInstance(Counter, lyingHost, p, { replay: "dispatch" }))
    .rejects.toThrow(/replay-divergence|host returned 12345/);
  const noHost = { kind: "none", call: async () => { throw new Error("no artifact"); } };
  const restored = await restoreInstance(Counter, noHost, p); // result replay
  expect(restored.instance.state.count).toBe(14);
});

test("single writer lock: second open fails, close releases, stale lock needs breakLock", async () => {
  const p = tmp();
  const a = await seeded(p, 1);
  await expect(openPersistentInstance(Counter, host(), p)).rejects.toThrow(StoreLockedError);
  a.close();
  const b = await openPersistentInstance(Counter, host(), p);
  b.close();
  writeFileSync(`${p}.lock`, "99999 stale\n"); // crashed writer
  await expect(openPersistentInstance(Counter, host(), p)).rejects.toThrow(StoreLockedError);
  const c = await openPersistentInstance(Counter, host(), p, { breakLock: true });
  expect(c.instance.state.count).toBe(12);
  c.close();
  expect(existsSync(`${p}.lock`)).toBe(false);
});

test("append failure rolls back state and poisons until reopen", async () => {
  const p = tmp();
  const a = await seeded(p, 1); // count 12
  rmSync(p);
  mkdirSync(p); // append target is now a directory
  await expect(a.dispatch("increment", {})).rejects.toThrow(PersistenceAppendError);
  expect(a.instance.state.count).toBe(12); // rolled back
  expect(a.instance.events.length).toBe(1);
  await expect(a.dispatch("increment", {})).rejects.toThrow(/poisoned/);
  a.close();
});

test("reopen with differing props/params fails closed; matching ones pass", async () => {
  const p = tmp();
  const a = await seeded(p, 1);
  a.close();
  await expect(openPersistentInstance(Counter, host(), p, { props: { label: "Other", initial: 10 } }))
    .rejects.toThrow(/props differ/);
  await expect(openPersistentInstance(Counter, host(), p, { params: { step: 9 } }))
    .rejects.toThrow(/params differ/);
  const b = await openPersistentInstance(Counter, host(), p, {
    props: { label: "Hits", initial: 10 }, params: { step: 2 },
  });
  b.close();
});

test("result-only actions (no applyTo) and nested applyTo replay correctly", async () => {
  const Doc = defineComponent({
    name: "Doc",
    props: s.object({}),
    params: s.object({}),
    state: s.object({ meta: s.object({ title: s.string({ default: "untitled" }) }) }),
    initial: () => ({ meta: { title: "untitled" } }),
    actions: {
      rename: {
        input: s.object({ title: s.string() }), rust: "doc_rename",
        args: { title: { from: "input", path: "title" } },
        applyTo: "meta.title", returns: s.string(),
        ts: ({ title }) => title as string,
      },
      shout: { // result only, state untouched
        input: s.object({}), rust: "doc_shout",
        args: { title: { from: "state", path: "meta.title" } },
        returns: s.string(), ts: ({ title }) => (title as string).toUpperCase(),
      },
    },
    view: ({ state }) => state.meta.title as never,
  });
  const p = tmp();
  const a = await openPersistentInstance(Doc, tsHost([Doc]), p);
  await a.dispatch("rename", { title: "hello" });
  expect(await a.dispatch("shout", {})).toBe("HELLO");
  a.close();
  const { instance } = await restoreInstance(Doc, tsHost([Doc]), p);
  expect(instance.state).toEqual({ meta: { title: "hello" } });
  expect(instance.events.map((e) => e.action)).toEqual(["rename", "shout"]);
});

test("canonical rejects non-JSON; failed dispatch appends nothing", async () => {
  expect(() => canonical({ f: () => 1 })).toThrow(/cannot be persisted/);
  expect(() => canonical({ n: Number.NaN })).toThrow(/non-finite/);
  expect(canonical({ b: 1, a: [2] })).toBe('{"a":[2],"b":1}');
  const p = tmp();
  const a = await seeded(p, 1);
  await expect(a.dispatch("increment", { amount: 0 })).rejects.toThrow(/amount/);
  await expect(a.dispatch("nope", {})).rejects.toThrow(/Unknown action/);
  expect(a.instance.state.count).toBe(12);
  a.close();
  expect(loadLog(p).events.length).toBe(1);
});
