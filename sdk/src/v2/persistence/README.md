# v2 persistence

Append-only JSONL event log for a v2 `Instance` (`../core.ts` untouched).
State is a pure function of (initial, events), so persistence = replay.

```ts
import { openPersistentInstance, restoreInstance, compactLog }
  from "./index.ts"; // sdk/src/v2/persistence

const store = await openPersistentInstance(Counter, host, "counter.jsonl", {
  id: "c1", props: { label: "Hits", initial: 10 },
});
await store.dispatch("increment", { amount: 2 }); // appends + fsyncs, then returns
await store.snapshot();                            // snapshot record at head
await store.compact();                             // atomic rewrite: header + snapshot
store.close();                                     // releases writer lock

const { instance, meta } = await restoreInstance(Counter, host, "counter.jsonl");
await compactLog(Counter, host, "counter.jsonl", { throughSeq: 100 }); // keep tail
```

## Format

One JSON object per line, hash-chained
(`checksum = sha256(prev + "\n" + canonical(record without checksum))`,
canonical = sorted-key JSON, non-JSON values rejected):

- `header` — format `slop-v2-eventlog`, `v`, component, id, props,
  params, initialState, `baseSeq` (-1, or the compacted-through seq)
- `event` — `seq`, action, input, result, at (mirrors core `Event`)
- `snapshot` — `throughSeq`, state

## Rules (fail-closed, named errors)

- Corruption never gets skipped or guessed at: invalid/torn JSON,
  checksum/prev mismatch, seq gap/duplicate, unknown kind/action/field,
  schema-invalid props/params/state/input/result, and snapshot state ≠
  replayed state all throw `PersistenceCorruptionError {code, line}`.
  A torn final line is corruption, not a silent truncation.
- Versions: current `v:1`. Older records need a migration hook
  (`migrations: {0: rec => ({...rec, v:1, ...})}`), applied stepwise
  after raw checksum verification; otherwise `UnsupportedVersionError`.
- Single writer: `<path>.lock` held until `close()`; second opener gets
  `StoreLockedError`. A crashed writer's lock stays until explicitly
  broken with `{breakLock:true}` (only when that writer is known dead).
- `dispatch` appends + fsyncs (default) before returning. On append
  failure, in-memory state/events roll back and the instance is
  poisoned (`PersistenceAppendError`) until reopened — memory and log
  never silently diverge. Note `instance.version` already bumped and
  subscribers may have seen the transient state.
- Reopening with props/params/id differing from the header fails closed.
- Compaction is atomic (tmp + fsync + rename + dir fsync).

## Replay modes

- `result` (default): apply logged results via `applyTo`, validating
  input/result/state against the schemas. No host call — restart works
  without the Rust artifact and is deterministic.
- `dispatch`: re-execute through the host and require each fresh result
  to equal the logged one (`replay-divergence` otherwise). Host parity
  check, not the restart path.

## Limits

- After restoring a compacted log, pre-snapshot events are explicit
  placeholders (`action:"__snapshot__"`) because core derives the next
  seq from `events.length` and core is untouched by this track.
  Compaction intentionally cuts audit history; placeholders are not it.
- JSON values only (inputs/results/state must be JSON). No encryption,
  no multi-writer/merge, no query index — replay is O(log length),
  snapshot/compaction bound it. Lock is advisory (cooperating writers).
- `restoreInstance` is read-only and lock-free; reading while a writer
  appends may hit a torn line and fail closed (retry).
