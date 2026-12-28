// slop SDK v2 persistence — append-only JSONL event log for Instance.
//
// core.ts already makes persistence = replay: every dispatch appends
// {seq, action, input, result, at} to instance.events, and state is a
// pure function of (initial, events) via each action's applyTo. This
// module is the file store for that log. It touches no core code.
//
// Format (one JSON object per line, \n-terminated, hash-chained):
//   {"kind":"header","format":"slop-v2-eventlog","v":1,"component":…,
//    "id":…,"props":…,"params":…,"initialState":…,"baseSeq":-1,
//    "createdAt":…,"prev":"genesis","checksum":…}
//   {"kind":"event","v":1,"seq":0,"action":…,"input":…,"result":…,
//    "at":…,"prev":<prev checksum>,"checksum":…}
//   {"kind":"snapshot","v":1,"throughSeq":4,"state":…,"at":…,
//    "prev":…,"checksum":…}
// checksum = sha256(prev + "\n" + canonical(record without checksum)).
// canonical = JSON with sorted keys; non-JSON values are rejected.
//
// Guarantees / fail-closed rules (all named errors, nothing skipped):
//  - any invalid JSON, torn/truncated line, empty line, checksum or
//    prev mismatch, seq gap/duplicate, unknown kind/action, unknown
//    record field, schema-invalid props/params/state/input/result, or
//    snapshot state != replayed state => PersistenceCorruptionError
//    with {code, line}. A torn final line is corruption, NOT silently
//    dropped: the caller decides recovery, the store never guesses.
//  - unsupported format version => UnsupportedVersionError, unless a
//    migration hook upgrades it step by step (see Migrations).
//  - single writer: openPersistentInstance takes an exclusive lock
//    file (<path>.lock); a second opener gets StoreLockedError. A lock
//    left by a crash stays fail-closed until explicitly broken with
//    {breakLock:true} (only safe when the old writer is known dead).
//  - dispatch appends (and fsyncs by default) before returning. If
//    the append fails, in-memory state/events are rolled back and the
//    instance is poisoned: further dispatches throw until reopened,
//    so memory and log can never silently diverge.
//  - compaction rewrites atomically (tmp file + fsync + rename):
//    header(baseSeq=throughSeq, initialState=snapshot state) +
//    snapshot + any tail events after throughSeq (re-chained).
//
// Replay modes:
//  - "result" (default): apply each logged result via applyTo,
//    schema-validating input/result/state. No host call — restart
//    works even if the Rust artifact is absent, and is deterministic.
//  - "dispatch": re-execute every action through the host and require
//    the fresh result to equal the logged result; divergence is
//    corruption (code "replay-divergence"). Proves host parity.
//
// Known limit (core.ts untouched): Instance.dispatch derives the next
// seq from events.length, so after restoring a compacted log the
// pre-snapshot events are represented by explicit placeholder events
// {action:"__snapshot__", input:{throughSeq}, result:null} to keep
// seq allocation correct. They are placeholders, not audit history —
// compaction is the point where audit history is intentionally cut.
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync,
  openSync, readFileSync, renameSync, rmSync, statSync, writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { Instance, type ComponentDef, type Event, type FunctionHost } from "../core.ts";
import { validate, SchemaError } from "../schema.ts";

export const FORMAT = "slop-v2-eventlog";
export const CURRENT_VERSION = 1;
export const SNAPSHOT_PLACEHOLDER = "__snapshot__";
const GENESIS = "genesis";

// --- errors ------------------------------------------------------------------

export class PersistenceError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = "PersistenceError";
  }
}
export class PersistenceCorruptionError extends PersistenceError {
  constructor(code: string, public line: number, message: string) {
    super(code, `line ${line}: ${message}`);
    this.name = "PersistenceCorruptionError";
  }
}
export class UnsupportedVersionError extends PersistenceError {
  constructor(public version: unknown, public line: number) {
    super("unsupported-version",
      `line ${line}: unsupported record version ${JSON.stringify(version)} ` +
      `(current ${CURRENT_VERSION}; supply a migration hook to upgrade)`);
    this.name = "UnsupportedVersionError";
  }
}
export class StoreLockedError extends PersistenceError {
  constructor(path: string) {
    super("store-locked",
      `${path} is locked by another writer (or a crashed one left ${path}.lock); ` +
      `pass {breakLock:true} only if that writer is known dead`);
    this.name = "StoreLockedError";
  }
}
export class PersistenceAppendError extends PersistenceError {
  constructor(message: string, public cause?: unknown) {
    super("append-failed", message);
    this.name = "PersistenceAppendError";
  }
}

// --- canonical JSON + checksum chain ------------------------------------------

export function canonical(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string": return JSON.stringify(value);
    case "boolean": return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value))
        throw new PersistenceError("non-serializable", `non-finite number ${value} cannot be persisted`);
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null)
        throw new PersistenceError("non-serializable", "only plain JSON values can be persisted");
      const keys = Object.keys(value as object).sort();
      return `{${keys.map((k) =>
        `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
    }
    default:
      throw new PersistenceError("non-serializable", `${typeof value} cannot be persisted as JSON`);
  }
}

export function recordChecksum(prev: string, recordWithoutChecksum: Record<string, unknown>): string {
  return createHash("sha256").update(`${prev}\n${canonical(recordWithoutChecksum)}`).digest("hex");
}

/** Build one chained log line. Exported for migration/fixture authors. */
export function encodeRecord(prev: string, record: Record<string, unknown>):
  { record: Record<string, unknown>; line: string; checksum: string } {
  const withPrev = { ...record, prev };
  const checksum = recordChecksum(prev, withPrev);
  const full = { ...withPrev, checksum };
  return { record: full, line: `${canonical(full)}\n`, checksum };
}

// --- record shapes -------------------------------------------------------------

export interface HeaderRecord {
  kind: "header"; format: string; v: number; component: string; id: string;
  props: unknown; params: unknown; initialState: unknown; baseSeq: number;
  createdAt: number; prev: string; checksum: string;
}
export interface EventRecord {
  kind: "event"; v: number; seq: number; action: string;
  input: unknown; result: unknown; at: number; prev: string; checksum: string;
}
export interface SnapshotRecord {
  kind: "snapshot"; v: number; throughSeq: number; state: unknown;
  at: number; prev: string; checksum: string;
}
export type LogRecord = HeaderRecord | EventRecord | SnapshotRecord;

/**
 * Migration hooks keyed by the version they upgrade FROM: migrations[0]
 * turns a v0 record into a v1 record (must set v:1). Applied per record,
 * after checksum verification of the raw record, stepwise until current.
 * A version with no hook (or newer than current) fails closed.
 */
export type Migrations = Record<number, (record: Record<string, unknown>) => Record<string, unknown>>;

export interface LoadedLog {
  header: HeaderRecord;
  records: (EventRecord | SnapshotRecord)[]; // in file order, header excluded
  events: EventRecord[];
  headChecksum: string;
  lastSeq: number;               // header.baseSeq if no events
  snapshotThroughSeq: number | null;
}

const KEYS: Record<string, string[]> = {
  header: ["kind", "format", "v", "component", "id", "props", "params", "initialState", "baseSeq", "createdAt", "prev", "checksum"],
  event: ["kind", "v", "seq", "action", "input", "result", "at", "prev", "checksum"],
  snapshot: ["kind", "v", "throughSeq", "state", "at", "prev", "checksum"],
};

function corrupt(code: string, line: number, msg: string): never {
  throw new PersistenceCorruptionError(code, line, msg);
}

function checkShape(rec: Record<string, unknown>, line: number): void {
  const kind = rec.kind;
  if (kind !== "header" && kind !== "event" && kind !== "snapshot")
    corrupt("unknown-kind", line, `unknown record kind ${JSON.stringify(kind)}`);
  const allowed = KEYS[kind as string]!;
  for (const k of Object.keys(rec))
    if (!allowed.includes(k)) corrupt("unknown-field", line, `${kind} record has unknown field "${k}"`);
  for (const k of allowed)
    if (!(k in rec)) corrupt("missing-field", line, `${kind} record missing field "${k}"`);
  const int = (k: string, min: number) => {
    if (!Number.isInteger(rec[k]) || (rec[k] as number) < min)
      corrupt("bad-field", line, `${kind}.${k} must be an integer >= ${min}, got ${JSON.stringify(rec[k])}`);
  };
  if (kind === "header") {
    if (rec.format !== FORMAT) corrupt("bad-format", line, `format must be "${FORMAT}", got ${JSON.stringify(rec.format)}`);
    if (typeof rec.component !== "string" || !rec.component) corrupt("bad-field", line, "header.component required");
    if (typeof rec.id !== "string" || !rec.id) corrupt("bad-field", line, "header.id required");
    int("baseSeq", -1); int("createdAt", 0);
  } else if (kind === "event") {
    int("seq", 0); int("at", 0);
    if (typeof rec.action !== "string" || !rec.action) corrupt("bad-field", line, "event.action required");
  } else {
    int("throughSeq", -1); int("at", 0);
  }
}

/** Parse + chain/sequence-verify a log file. No schema checks (needs a def). */
export function loadLog(path: string, opts: { migrations?: Migrations } = {}): LoadedLog {
  if (!existsSync(path))
    throw new PersistenceError("not-found", `no event log at ${path}`);
  const text = readFileSync(path, "utf8");
  if (text.length === 0) corrupt("empty-log", 1, "event log is empty (no header)");
  if (!text.endsWith("\n"))
    corrupt("truncated-line", text.split("\n").length,
      "final line is not newline-terminated (torn write?); refusing to guess");
  const lines = text.slice(0, -1).split("\n");

  let header: HeaderRecord | null = null;
  const records: (EventRecord | SnapshotRecord)[] = [];
  const events: EventRecord[] = [];
  let prev = GENESIS;
  let lastSeq = -1;
  let snapshotThroughSeq: number | null = null;

  lines.forEach((raw, i) => {
    const line = i + 1;
    if (raw.trim() === "") corrupt("empty-line", line, "blank line in event log");
    let rec: Record<string, unknown>;
    try { rec = JSON.parse(raw); }
    catch { corrupt("invalid-json", line, "line is not valid JSON"); }
    if (rec === null || typeof rec !== "object" || Array.isArray(rec))
      corrupt("invalid-json", line, "record must be a JSON object");
    // chain verification on the RAW record, before any migration
    if (rec!.prev !== prev)
      corrupt("prev-mismatch", line, `prev ${JSON.stringify(rec!.prev)} != previous checksum ${JSON.stringify(prev)}`);
    const { checksum, ...withoutChecksum } = rec!;
    if (typeof checksum !== "string" || recordChecksum(prev, withoutChecksum) !== checksum)
      corrupt("checksum-mismatch", line, "checksum does not match record contents");
    prev = checksum as string;
    // version / migration
    let migrated = rec!;
    let guard = 0;
    while (migrated.v !== CURRENT_VERSION) {
      const v = migrated.v;
      const hook = typeof v === "number" ? opts.migrations?.[v] : undefined;
      if (!hook || (v as number) > CURRENT_VERSION || ++guard > CURRENT_VERSION + 16)
        throw new UnsupportedVersionError(v, line);
      migrated = hook({ ...migrated });
      if (migrated.v !== (v as number) + 1)
        throw new UnsupportedVersionError(migrated.v, line);
    }
    checkShape(migrated, line);
    if (line === 1) {
      if (migrated.kind !== "header") corrupt("missing-header", line, "first record must be the header");
      header = migrated as unknown as HeaderRecord;
      lastSeq = header.baseSeq;
      return;
    }
    if (migrated.kind === "header") corrupt("duplicate-header", line, "second header record");
    if (migrated.kind === "event") {
      const ev = migrated as unknown as EventRecord;
      if (ev.seq !== lastSeq + 1)
        corrupt(ev.seq <= lastSeq ? "seq-duplicate" : "seq-gap", line,
          `expected seq ${lastSeq + 1}, got ${ev.seq}`);
      lastSeq = ev.seq;
      events.push(ev);
      records.push(ev);
    } else {
      const snap = migrated as unknown as SnapshotRecord;
      if (snap.throughSeq !== lastSeq)
        corrupt("snapshot-seq-mismatch", line,
          `snapshot throughSeq ${snap.throughSeq} != last seq ${lastSeq}`);
      snapshotThroughSeq = snap.throughSeq;
      records.push(snap);
    }
  });
  return { header: header!, records, events, headChecksum: prev, lastSeq, snapshotThroughSeq };
}

// --- replay / restore -----------------------------------------------------------

const getPath = (obj: any, path?: string): unknown =>
  !path ? obj : path.split(".").reduce((o, k) => o?.[k], obj);
function setPath(obj: any, path: string, value: unknown): void {
  const parts = path.split(".");
  let o = obj;
  for (const k of parts.slice(0, -1)) o = o[k] ??= {};
  o[parts.at(-1)!] = value;
}

function schemaValid<T>(what: string, line: number, fn: () => T): T {
  try { return fn(); }
  catch (e) {
    if (e instanceof SchemaError)
      corrupt("schema-invalid", line, `${what}: ${e.message}`);
    throw e;
  }
}

export interface RestoreMeta {
  component: string; id: string; lastSeq: number; eventCount: number;
  snapshotThroughSeq: number | null; baseSeq: number; headChecksum: string;
}
export interface RestoreOpts {
  migrations?: Migrations;
  replay?: "result" | "dispatch";
  /** if set, header id must match */
  id?: string;
}

function placeholders(baseSeq: number): Event[] {
  return Array.from({ length: baseSeq + 1 }, (_, seq) => ({
    seq, action: SNAPSHOT_PLACEHOLDER, input: { throughSeq: baseSeq }, result: null, at: 0,
  }));
}

/** Replay a loaded log into an Instance. Exported for compaction reuse. */
export async function replayLog(
  def: ComponentDef, host: FunctionHost, log: LoadedLog,
  opts: RestoreOpts = {}, throughSeq = log.lastSeq,
): Promise<{ instance: Instance; meta: RestoreMeta }> {
  const h = log.header;
  if (h.component !== def.name)
    corrupt("component-mismatch", 1, `log is for "${h.component}", definition is "${def.name}"`);
  if (opts.id !== undefined && h.id !== opts.id)
    corrupt("id-mismatch", 1, `log id "${h.id}" != expected "${opts.id}"`);
  const props = schemaValid("props", 1, () => validate(def.props, h.props));
  const params = schemaValid("params", 1, () => validate(def.params, h.params));
  let state = schemaValid("initialState", 1, () => validate(def.state, h.initialState));

  const mode = opts.replay ?? "result";
  const instance = new Instance(def, host, { id: h.id, props, params, state });
  const replayed: Event[] = h.baseSeq >= 0 ? placeholders(h.baseSeq) : [];
  instance.events = replayed;

  // line numbers: header=1, records follow in order
  for (let i = 0; i < log.records.length; i++) {
    const rec = log.records[i]!;
    const line = i + 2;
    if (rec.kind === "snapshot") {
      if (rec.throughSeq > throughSeq) break;
      const snapState = schemaValid("snapshot.state", line, () => validate(def.state, rec.state));
      if (canonical(snapState) !== canonical(state))
        corrupt("snapshot-state-mismatch", line,
          `snapshot state ${canonical(snapState)} != replayed state ${canonical(state)}`);
      state = snapState;
      continue;
    }
    if (rec.seq > throughSeq) break;
    const action = def.actions[rec.action];
    if (!action)
      corrupt("unknown-action", line,
        `unknown action "${rec.action}" on ${def.name} (known: ${Object.keys(def.actions).join(", ")})`);
    const input = schemaValid(`event ${rec.seq} input`, line, () => validate(action.input, rec.input));
    const result = schemaValid(`event ${rec.seq} result`, line, () => validate(action.returns, rec.result));
    if (mode === "dispatch") {
      instance.state = state;
      let fresh: unknown;
      try { fresh = await instance.dispatch(rec.action, input); }
      catch (e) {
        corrupt("replay-failed", line, `re-dispatch of seq ${rec.seq} (${rec.action}) failed: ${(e as Error).message}`);
      }
      if (canonical(fresh) !== canonical(result))
        corrupt("replay-divergence", line,
          `seq ${rec.seq} (${rec.action}): host returned ${canonical(fresh)}, log says ${canonical(result)}`);
      state = instance.state;
      // dispatch appended its own event (at=now); keep the logged one
      replayed[replayed.length - 1] = { seq: rec.seq, action: rec.action, input, result, at: rec.at };
    } else {
      if (action.applyTo) {
        const next = structuredClone(state) as any;
        setPath(next, action.applyTo, structuredClone(result));
        state = schemaValid(`event ${rec.seq} state`, line, () => validate(def.state, next));
      }
      replayed.push({ seq: rec.seq, action: rec.action, input, result, at: rec.at });
    }
  }
  instance.state = state;
  instance.version = throughSeq + 1;
  return {
    instance,
    meta: {
      component: h.component, id: h.id, lastSeq: log.lastSeq,
      eventCount: log.events.length, snapshotThroughSeq: log.snapshotThroughSeq,
      baseSeq: h.baseSeq, headChecksum: log.headChecksum,
    },
  };
}

/** Read-only restore: parse, verify, replay. Takes no lock. */
export async function restoreInstance(
  def: ComponentDef, host: FunctionHost, path: string, opts: RestoreOpts = {},
): Promise<{ instance: Instance; meta: RestoreMeta }> {
  return replayLog(def, host, loadLog(path, opts), opts);
}

// --- writer ---------------------------------------------------------------------

function appendLine(path: string, line: string, fsync: boolean): void {
  const fd = openSync(path, "a");
  try {
    writeSync(fd, line);
    if (fsync) fsyncSync(fd);
  } finally { closeSync(fd); }
}

function fsyncDir(path: string): void {
  try {
    const fd = openSync(dirname(path) || ".", "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch { /* best effort: some filesystems refuse directory fsync */ }
}

function atomicRewrite(path: string, content: string, fsync: boolean): void {
  const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, content);
    if (fsync) fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(tmp, path);
  if (fsync) fsyncDir(path);
}

export interface OpenOpts extends RestoreOpts {
  props?: unknown;
  params?: unknown;
  /** fsync after every append (default true) */
  fsync?: boolean;
  /** unlink an existing lock file before acquiring (writer known dead) */
  breakLock?: boolean;
}

export class PersistentInstance {
  #queue: Promise<unknown> = Promise.resolve();
  #poisoned: string | null = null;
  #closed = false;
  #head: string;
  #lastSeq: number;
  #lockToken: string;

  constructor(
    readonly instance: Instance,
    readonly path: string,
    head: string, lastSeq: number, lockToken: string,
    private fsync: boolean,
  ) {
    this.#head = head;
    this.#lastSeq = lastSeq;
    this.#lockToken = lockToken;
  }

  get state() { return this.instance.state; }
  get lastSeq() { return this.#lastSeq; }
  get headChecksum() { return this.#head; }

  #enqueue<T>(run: () => Promise<T>): Promise<T> {
    const p = this.#queue.then(run, run);
    this.#queue = p.catch(() => {});
    return p;
  }

  #append(record: Record<string, unknown>): void {
    const { line, checksum } = encodeRecord(this.#head, record);
    appendLine(this.path, line, this.fsync);
    this.#head = checksum;
  }

  dispatch = (action: string, input?: unknown): Promise<unknown> =>
    this.#enqueue(async () => {
      if (this.#closed) throw new PersistenceError("closed", `${this.path}: persistent instance is closed`);
      if (this.#poisoned) throw new PersistenceAppendError(this.#poisoned);
      const prevState = structuredClone(this.instance.state);
      const prevEventCount = this.instance.events.length;
      const result = await this.instance.dispatch(action, input as never);
      const event = this.instance.events.at(-1)!;
      try {
        if (event.seq !== this.#lastSeq + 1)
          throw new PersistenceError("seq-mismatch",
            `instance produced seq ${event.seq}, log expects ${this.#lastSeq + 1}`);
        canonical(event.input); canonical(event.result); // reject before writing
        this.#append({
          kind: "event", v: CURRENT_VERSION, seq: event.seq, action: event.action,
          input: event.input, result: event.result, at: event.at,
        });
      } catch (e) {
        // roll memory back to the log and poison: never diverge silently.
        // (instance.version already bumped/notified; subscribers may have
        // seen the transient state — reopening is the recovery path.)
        this.instance.state = prevState;
        this.instance.events.length = prevEventCount;
        this.#poisoned =
          `${this.path}: append of seq ${event.seq} failed (${(e as Error).message}); ` +
          `state rolled back, instance poisoned — close and reopen`;
        throw new PersistenceAppendError(this.#poisoned, e);
      }
      this.#lastSeq = event.seq;
      return result;
    });

  /** Append a snapshot record at the current head (log keeps growing). */
  snapshot = (): Promise<{ throughSeq: number }> =>
    this.#enqueue(async () => {
      if (this.#closed) throw new PersistenceError("closed", `${this.path}: persistent instance is closed`);
      if (this.#poisoned) throw new PersistenceAppendError(this.#poisoned);
      try {
        this.#append({
          kind: "snapshot", v: CURRENT_VERSION, throughSeq: this.#lastSeq,
          state: structuredClone(this.instance.state), at: Date.now(),
        });
      } catch (e) {
        this.#poisoned = `${this.path}: snapshot append failed (${(e as Error).message}); close and reopen`;
        throw new PersistenceAppendError(this.#poisoned, e);
      }
      return { throughSeq: this.#lastSeq };
    });

  /**
   * Rewrite the log as header(baseSeq=head) + snapshot. Atomic.
   * In-memory events keep full history; the next restart sees
   * placeholders for the compacted prefix (see module header).
   */
  compact = (): Promise<{ throughSeq: number; bytesBefore: number; bytesAfter: number }> =>
    this.#enqueue(async () => {
      if (this.#closed) throw new PersistenceError("closed", `${this.path}: persistent instance is closed`);
      if (this.#poisoned) throw new PersistenceAppendError(this.#poisoned);
      const bytesBefore = statSync(this.path).size;
      const { content, head } = compactedContent(
        this.instance.def.name, this.instance.id,
        this.instance.props, this.instance.params,
        structuredClone(this.instance.state), this.#lastSeq, [],
      );
      atomicRewrite(this.path, content, this.fsync);
      this.#head = head;
      return { throughSeq: this.#lastSeq, bytesBefore, bytesAfter: Buffer.byteLength(content) };
    });

  close = (): void => {
    if (this.#closed) return;
    this.#closed = true;
    const lockPath = `${this.path}.lock`;
    try {
      if (readFileSync(lockPath, "utf8").includes(this.#lockToken)) rmSync(lockPath);
    } catch { /* lock already gone */ }
  };
}

function compactedContent(
  component: string, id: string, props: unknown, params: unknown,
  state: unknown, throughSeq: number, tail: EventRecord[],
): { content: string; head: string } {
  const header = encodeRecord(GENESIS, {
    kind: "header", format: FORMAT, v: CURRENT_VERSION, component, id,
    props, params, initialState: state, baseSeq: throughSeq, createdAt: Date.now(),
  });
  const snap = encodeRecord(header.checksum, {
    kind: "snapshot", v: CURRENT_VERSION, throughSeq, state, at: Date.now(),
  });
  let content = header.line + snap.line;
  let head = snap.checksum;
  for (const ev of tail) {
    const enc = encodeRecord(head, {
      kind: "event", v: CURRENT_VERSION, seq: ev.seq, action: ev.action,
      input: ev.input, result: ev.result, at: ev.at,
    });
    content += enc.line;
    head = enc.checksum;
  }
  return { content, head };
}

function acquireLock(path: string, breakLock: boolean): string {
  const lockPath = `${path}.lock`;
  if (breakLock) rmSync(lockPath, { force: true });
  const token = randomUUID();
  try {
    const fd = openSync(lockPath, "wx");
    try { writeSync(fd, `${process.pid} ${token}\n`); } finally { closeSync(fd); }
  } catch (e: any) {
    if (e?.code === "EEXIST") throw new StoreLockedError(path);
    throw e;
  }
  return token;
}

/**
 * Open (or create) the persistent instance at `path`, holding the writer
 * lock until close(). Existing log: verified + replayed; caller-supplied
 * props/params/id must match the header or opening fails closed.
 * New log: header written from the fresh instance's validated values.
 */
export async function openPersistentInstance(
  def: ComponentDef, host: FunctionHost, path: string, opts: OpenOpts = {},
): Promise<PersistentInstance> {
  mkdirSync(dirname(path) || ".", { recursive: true });
  const lockToken = acquireLock(path, opts.breakLock ?? false);
  try {
    if (existsSync(path)) {
      const log = loadLog(path, opts);
      const { instance } = await replayLog(def, host, log, opts);
      if (opts.props !== undefined &&
          canonical(validate(def.props, opts.props)) !== canonical(instance.props))
        corrupt("props-mismatch", 1, "supplied props differ from log header");
      if (opts.params !== undefined &&
          canonical(validate(def.params, opts.params)) !== canonical(instance.params))
        corrupt("params-mismatch", 1, "supplied params differ from log header");
      return new PersistentInstance(instance, path, log.headChecksum, log.lastSeq, lockToken, opts.fsync ?? true);
    }
    const instance = new Instance(def, host, { id: opts.id, props: opts.props, params: opts.params });
    const header = encodeRecord(GENESIS, {
      kind: "header", format: FORMAT, v: CURRENT_VERSION,
      component: def.name, id: instance.id, props: instance.props,
      params: instance.params, initialState: instance.state,
      baseSeq: -1, createdAt: Date.now(),
    });
    appendLine(path, header.line, opts.fsync ?? true);
    fsyncDir(path);
    return new PersistentInstance(instance, path, header.checksum, -1, lockToken, opts.fsync ?? true);
  } catch (e) {
    try {
      const lockPath = `${path}.lock`;
      if (readFileSync(lockPath, "utf8").includes(lockToken)) rmSync(lockPath);
    } catch { /* already gone */ }
    throw e;
  }
}

/**
 * Offline compaction of a log file (takes the writer lock): snapshot at
 * `throughSeq` (default head), tail events after it kept and re-chained.
 */
export async function compactLog(
  def: ComponentDef, host: FunctionHost, path: string,
  opts: RestoreOpts & { throughSeq?: number; fsync?: boolean; breakLock?: boolean } = {},
): Promise<{ throughSeq: number; tailEvents: number; bytesBefore: number; bytesAfter: number }> {
  const lockToken = acquireLock(path, opts.breakLock ?? false);
  try {
    const log = loadLog(path, opts);
    const throughSeq = opts.throughSeq ?? log.lastSeq;
    if (throughSeq < log.header.baseSeq || throughSeq > log.lastSeq)
      throw new PersistenceError("bad-through-seq",
        `throughSeq ${throughSeq} outside [${log.header.baseSeq}, ${log.lastSeq}]`);
    const { instance } = await replayLog(def, host, log, { ...opts, replay: "result" }, throughSeq);
    const tail = log.events.filter((e) => e.seq > throughSeq);
    const bytesBefore = statSync(path).size;
    const { content } = compactedContent(
      def.name, instance.id, instance.props, instance.params,
      structuredClone(instance.state), throughSeq, tail,
    );
    atomicRewrite(path, content, opts.fsync ?? true);
    return { throughSeq, tailEvents: tail.length, bytesBefore, bytesAfter: Buffer.byteLength(content) };
  } finally {
    try {
      const lockPath = `${path}.lock`;
      if (readFileSync(lockPath, "utf8").includes(lockToken)) rmSync(lockPath);
    } catch { /* already gone */ }
  }
}
