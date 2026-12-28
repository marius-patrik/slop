// v2-tui.test.ts — raw-terminal TUI: key parser, arrow/enter/esc/
// ctrl-c session semantics, and runTuiV2 against fake streams
// (raw-mode restore, alternate screen, resize, EOF/abort/error paths).
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { defineComponent, s, tsHost } from "../src/v2/core.ts";
import {
  Registry, TuiKeyParser, createTuiSession, parseTuiKeys, runTuiSession, runTuiV2,
} from "../src/v2/surfaces/index.ts";
import { Counter } from "../examples/counter-v2/Counter.tsx";

function freshRegistry() {
  const registry = new Registry();
  registry.register(Counter, tsHost([Counter]), { props: { label: "Hits", initial: 10 } });
  return registry;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean, ms = 2000) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error("until: timeout");
    await sleep(2);
  }
}

class FakeInput extends EventEmitter {
  isTTY = true;
  isRaw = false;
  rawCalls: boolean[] = [];
  resumed = 0;
  paused = 0;
  setRawMode(mode: boolean) { this.rawCalls.push(mode); this.isRaw = mode; return this; }
  resume() { this.resumed++; return this; }
  pause() { this.paused++; return this; }
}
class FakeOutput extends EventEmitter {
  isTTY = true;
  columns: number | undefined = 80;
  rows: number | undefined = 24;
  chunks: string[] = [];
  write(chunk: string) { this.chunks.push(chunk); return true; }
  get text() { return this.chunks.join(""); }
}

describe("key parser", () => {
  test("arrows (CSI + SS3 + modified), enter, esc, ctrl-c, editing keys", () => {
    const names = (x: string) => parseTuiKeys(x).map((e) => e.name);
    expect(names("\x1b[A\x1b[B\x1b[C\x1b[D")).toEqual(["ArrowUp", "ArrowDown", "ArrowRight", "ArrowLeft"]);
    expect(names("\x1bOA\x1bOB")).toEqual(["ArrowUp", "ArrowDown"]);
    expect(names("\r")).toEqual(["Enter"]);
    expect(names("\r\n")).toEqual(["Enter"]); // CRLF is one Enter
    expect(names("\n")).toEqual(["Enter"]);
    expect(names("\x1b")).toEqual(["Escape"]);
    expect(names("\x03\x04")).toEqual(["CtrlC", "CtrlD"]);
    expect(names("\x7f\x1b[3~\x1b[H\x1b[F\x1b[5~\x1b[6~"))
      .toEqual(["Backspace", "Delete", "Home", "End", "PageUp", "PageDown"]);
    expect(names("\t\x1b[Z")).toEqual(["Tab", "ShiftTab"]);
    const ctrlUp = parseTuiKeys("\x1b[1;5A")[0]!;
    expect(ctrlUp.name).toBe("ArrowUp");
    expect(ctrlUp.ctrl).toBe(true);
    const alt = parseTuiKeys("\x1bx")[0]!;
    expect(alt).toMatchObject({ name: "x", char: "x", alt: true });
    expect(names("a1é")).toEqual(["a", "1", "é"]); // paste = key stream
  });

  test("sequences split across chunks are held; lone Esc flushes", () => {
    const p = new TuiKeyParser();
    expect(p.push("\x1b")).toEqual([]);
    expect(p.hasPending).toBe(true);
    expect(p.push("[")).toEqual([]);
    expect(p.push("B").map((e) => e.name)).toEqual(["ArrowDown"]);
    expect(p.hasPending).toBe(false);

    const lone = new TuiKeyParser();
    expect(lone.push("\x1b")).toEqual([]);
    expect(lone.flush().map((e) => e.name)).toEqual(["Escape"]);

    const partial = new TuiKeyParser();
    partial.push("\x1b[1;");
    expect(partial.flush().map((e) => e.name)).toEqual(["Unknown"]); // never a phantom Escape

    const crlf = new TuiKeyParser();
    expect(crlf.push("\r").map((e) => e.name)).toEqual(["Enter"]);
    expect(crlf.push("\n5").map((e) => e.name)).toEqual(["5"]); // split CRLF: LF swallowed
  });

  test("utf8 split across byte chunks", () => {
    const bytes = new TextEncoder().encode("é");
    const p = new TuiKeyParser();
    expect(p.push(bytes.slice(0, 1))).toEqual([]);
    expect(p.push(bytes.slice(1)).map((e) => e.name)).toEqual(["é"]);
  });
});

describe("session keys (compat + arrows/enter/esc/ctrl-c)", () => {
  test("digit flow unchanged; selection marker follows", async () => {
    const tui = createTuiSession(freshRegistry(), "Counter");
    expect(tui.render()).toContain("> [1] increment");
    expect(tui.render()).toContain("  [2] add");
    const res = await tui.sendKeys("15\n");
    expect(res.dispatched).toMatchObject({ action: "increment", result: 15, state: { count: 15 } });
    expect((await tui.handleKey("3")).dispatched).toMatchObject({ action: "reset", state: { count: 0 } });
    expect(tui.selectedAction).toBe("reset");
    expect((await tui.handleKey("q")).quit).toBe(true);
  });

  test("arrows move + wrap, Enter starts selected, named/raw keys equal", async () => {
    const r = freshRegistry();
    const tui = createTuiSession(r, "Counter");
    await tui.handleKey("\x1b[B"); // raw sequence
    expect(tui.selectedAction).toBe("add");
    await tui.handleKey("ArrowDown");
    expect(tui.selectedAction).toBe("reset");
    await tui.handleKey("ArrowDown"); // wraps
    expect(tui.selectedAction).toBe("increment");
    await tui.handleKey("\x1b[A"); // wraps back
    expect(tui.selectedAction).toBe("reset");
    const res = await tui.handleKey("Enter"); // reset: no fields, dispatch at once
    expect(res.dispatched).toMatchObject({ action: "reset", state: { count: 0 } });
    await tui.sendKeys("\x1b[A\x1b[A"); // reset -> add -> increment
    expect(tui.selectedAction).toBe("increment");
    const inc = await tui.sendKeys("\r5\r"); // Enter prompts amount, 5, Enter
    expect(inc.dispatched).toMatchObject({ action: "increment", result: 5, state: { count: 5 } });
    expect(r.state("Counter")).toEqual({ count: 5 });
  });

  test("esc cancels prompt, esc quits idle, ctrl-c quits anywhere", async () => {
    const r = freshRegistry();
    const tui = createTuiSession(r, "Counter");
    await tui.handleKey("2");
    expect((await tui.handleKey("\x1b")).output).toContain("cancelled");
    expect(r.state("Counter")).toEqual({ count: 10 });
    expect((await tui.handleKey("Escape")).quit).toBe(true);

    const tui2 = createTuiSession(r, "Counter");
    await tui2.handleKey("2"); // mid-prompt
    expect((await tui2.handleKey("\x03")).quit).toBe(true);
    expect(r.state("Counter")).toEqual({ count: 10 }); // nothing dispatched
    expect((await createTuiSession(r, "Counter").handleKey("CtrlC")).quit).toBe(true);
  });

  test("cursor editing: left/insert/backspace/delete/home/end/ctrl-u", async () => {
    const tui = createTuiSession(freshRegistry(), "Counter");
    await tui.handleKey("2"); // add <amount>
    await tui.sendKeys("13");
    await tui.handleKey("ArrowLeft");
    expect(tui.render()).toContain("> 1▌3");
    await tui.handleKey("2"); // insert at cursor -> 123
    expect(tui.render()).toContain("> 12▌3");
    await tui.handleKey("Backspace"); // -> 13
    await tui.handleKey("Delete"); // -> 1
    expect(tui.render()).toContain("> 1▌");
    await tui.sendKeys("0"); // 10
    const res = await tui.handleKey("Enter");
    expect(res.dispatched).toMatchObject({ action: "add", result: 20, state: { count: 20 } });

    const tui2 = createTuiSession(freshRegistry(), "Counter");
    await tui2.sendKeys("299");
    await tui2.handleKey("CtrlU");
    expect(tui2.render()).toContain("> ▌");
    const res2 = await tui2.sendKeys("4\n");
    expect(res2.dispatched).toMatchObject({ action: "add", state: { count: 14 } });
  });

  test("resize truncates/clips the box, adjustable back", async () => {
    const tui = createTuiSession(freshRegistry(), "Counter");
    const full = tui.render().split("\n");
    tui.resize(24, 8);
    const small = tui.render().split("\n");
    expect(small.length).toBeLessThanOrEqual(8);
    for (const line of small) expect([...line].length).toBeLessThanOrEqual(24);
    expect(small.join("\n")).toContain("press 1-9"); // footer kept
    expect(small.join("\n")).toContain("…");
    tui.resize(undefined, undefined);
    expect(tui.render().split("\n").length).toBe(full.length);
    const sized = createTuiSession(freshRegistry(), "Counter", { width: 30, height: 10 });
    expect(sized.width).toBe(30);
    for (const line of sized.render().split("\n")) expect([...line].length).toBeLessThanOrEqual(30);
  });

  test("unknown + alt keys do not dispatch; F-keys ignored while editing", async () => {
    const r = freshRegistry();
    const tui = createTuiSession(r, "Counter");
    expect((await tui.handleKey("x")).output).toContain("unknown key");
    expect((await tui.handleKey("\x1bOP")).output).toContain("unknown key"); // F1 idle
    await tui.sendKeys("2");
    await tui.handleKey("\x1bOP"); // F1 editing: no-op, buffer intact
    const res = await tui.sendKeys("3\n");
    expect(res.dispatched).toMatchObject({ action: "add", state: { count: 13 } });
  });
});

describe("runTuiV2 on fake streams", () => {
  test("raw + alternate screen lifecycle, dispatch, q restores everything", async () => {
    const r = freshRegistry();
    const input = new FakeInput(), output = new FakeOutput();
    const run = runTuiV2(r, "Counter", { input, output });
    await until(() => output.text.includes("[1] increment"));
    expect(input.rawCalls).toEqual([true]);
    expect(input.resumed).toBe(1);
    expect(output.text.startsWith("\x1b[?1049h\x1b[?25l")).toBe(true);
    expect(output.text).toContain("\r\n"); // raw-mode line endings
    expect(output.text).toContain("\x1b[H\x1b[2J"); // in-place redraw

    input.emit("data", "\x1b[B"); // select add
    input.emit("data", "\r"); // Enter: prompt amount
    input.emit("data", "5\r"); // type + commit
    await until(() => r.state("Counter").count === 15);
    input.emit("data", "q");
    const res = await run;
    expect(res).toMatchObject({ quit: true, reason: "quit", dispatched: 1 });
    expect(res.keys).toBe(5); // down, enter, 5, enter, q
    expect(input.rawCalls).toEqual([true, false]); // restored
    expect(input.isRaw).toBe(false);
    expect(input.paused).toBe(1);
    expect(output.text).toContain("\x1b[?25h\x1b[?1049l"); // cursor back, alt exited
    expect(output.text.endsWith("bye\n")).toBe(true); // trace outside alt screen
    expect(input.listenerCount("data")).toBe(0);
    expect(output.listenerCount("resize")).toBe(0);
  });

  test("alternateScreen/hideCursor/rawMode are adjustable off", async () => {
    const input = new FakeInput(), output = new FakeOutput();
    const run = runTuiV2(freshRegistry(), "Counter",
      { input, output, alternateScreen: false, hideCursor: false, rawMode: false });
    await until(() => output.text.includes("[1] increment"));
    input.emit("data", "q");
    const res = await run;
    expect(res.reason).toBe("quit");
    expect(input.rawCalls).toEqual([]); // never touched
    expect(output.text).not.toContain("\x1b[?1049");
    expect(output.text).not.toContain("\x1b[?25");
    expect(output.text.endsWith("bye\r\n")).toBe(true); // final frame only, no duplicate
  });

  test("ctrl-c mid-prompt quits + restores; prior raw state restored as-is", async () => {
    const r = freshRegistry();
    const input = new FakeInput(), output = new FakeOutput();
    input.isRaw = true; // caller already raw: restore to true, not false
    const run = runTuiV2(r, "Counter", { input, output });
    await until(() => output.text.includes("[1] increment"));
    input.emit("data", "2"); // prompt
    input.emit("data", Buffer.from([0x03])); // ctrl-c as bytes
    const res = await run;
    expect(res).toMatchObject({ quit: true, reason: "ctrl-c", dispatched: 0 });
    expect(r.state("Counter")).toEqual({ count: 10 });
    expect(input.rawCalls).toEqual([true, true]);
    expect(output.text).toContain("\x1b[?1049l");
  });

  test("resize event re-renders at new size", async () => {
    const input = new FakeInput(), output = new FakeOutput();
    const seen: [unknown, unknown][] = [];
    const run = runTuiV2(freshRegistry(), "Counter",
      { input, output, onResize: (c, r) => seen.push([c, r]) });
    await until(() => output.text.includes("[1] increment"));
    const before = output.chunks.length;
    output.columns = 24; output.rows = 8;
    output.emit("resize");
    await until(() => output.chunks.length > before);
    const frame = output.chunks.at(-1)!.replace("\x1b[H\x1b[2J", "");
    for (const line of frame.split("\r\n")) expect([...line].length).toBeLessThanOrEqual(24);
    expect(frame.split("\r\n").filter(Boolean).length).toBeLessThanOrEqual(8);
    expect(seen).toEqual([[24, 8]]);
    input.emit("data", "q");
    await run;
  });

  test("split escape sequence across chunks; lone Esc quits after timeout", async () => {
    const input = new FakeInput(), output = new FakeOutput();
    const keys: string[] = [];
    const run = runTuiV2(freshRegistry(), "Counter",
      { input, output, escapeTimeoutMs: 10, onKey: (e) => keys.push(e.name) });
    await until(() => output.text.includes("[1] increment"));
    input.emit("data", "\x1b");
    input.emit("data", "[B"); // completes ArrowDown, not Escape
    await until(() => keys.includes("ArrowDown"));
    expect(keys).not.toContain("Escape");
    input.emit("data", "\x1b"); // lone: flushes after timeout -> quit
    const res = await run;
    expect(res).toMatchObject({ quit: true, reason: "quit" });
    expect(keys).toEqual(["ArrowDown", "Escape"]);
    expect(input.rawCalls).toEqual([true, false]);
  });

  test("EOF ends + restores; EOF flushes a held Esc first", async () => {
    const input = new FakeInput(), output = new FakeOutput();
    const run = runTuiV2(freshRegistry(), "Counter", { input, output, escapeTimeoutMs: 0 });
    await until(() => output.text.includes("[1] increment"));
    input.emit("data", "3"); // reset dispatch
    input.emit("end");
    const res = await run;
    expect(res).toMatchObject({ quit: false, reason: "eof", dispatched: 1 });
    expect(input.rawCalls).toEqual([true, false]);
    expect(output.text).toContain("\x1b[?1049l");

    const input2 = new FakeInput(), output2 = new FakeOutput();
    const run2 = runTuiV2(freshRegistry(), "Counter", { input: input2, output: output2, escapeTimeoutMs: 0 });
    await until(() => output2.text.includes("[1] increment"));
    input2.emit("data", "\x1b"); // held...
    input2.emit("end"); // ...flushed on EOF -> Escape quits
    expect(await run2).toMatchObject({ quit: true, reason: "quit" });
  });

  test("piped (non-TTY) streams: no raw/alt, keys still work; requireTty refuses clean", async () => {
    const r = freshRegistry();
    const input = new FakeInput(), output = new FakeOutput();
    input.isTTY = false; output.isTTY = false;
    output.columns = undefined; output.rows = undefined;
    const run = runTuiV2(r, "Counter", { input, output });
    await until(() => output.text.includes("[1] increment"));
    input.emit("data", "15\n");
    input.emit("end");
    const res = await run;
    expect(res).toMatchObject({ reason: "eof", dispatched: 1 });
    expect(r.state("Counter")).toEqual({ count: 15 });
    expect(input.rawCalls).toEqual([]);
    expect(output.text).not.toContain("\x1b[?1049");

    const input2 = new FakeInput(), output2 = new FakeOutput();
    input2.isTTY = false;
    await expect(runTuiV2(r, "Counter", { input: input2, output: output2, requireTty: true }))
      .rejects.toThrow("not a TTY");
    expect(input2.rawCalls).toEqual([]);
    expect(output2.text).toBe("");
  });

  test("abort mid-run restores; pre-aborted touches nothing", async () => {
    const input = new FakeInput(), output = new FakeOutput();
    const ac = new AbortController();
    const run = runTuiV2(freshRegistry(), "Counter", { input, output, signal: ac.signal });
    await until(() => output.text.includes("[1] increment"));
    ac.abort();
    expect(await run).toMatchObject({ quit: false, reason: "aborted" });
    expect(input.rawCalls).toEqual([true, false]);
    expect(output.text).toContain("\x1b[?1049l");
    expect(input.listenerCount("data")).toBe(0);

    const input2 = new FakeInput(), output2 = new FakeOutput();
    const ac2 = new AbortController();
    ac2.abort();
    expect(await runTuiV2(freshRegistry(), "Counter", { input: input2, output: output2, signal: ac2.signal }))
      .toMatchObject({ reason: "aborted", keys: 0 });
    expect(input2.rawCalls).toEqual([]);
    expect(output2.text).toBe("");
  });

  test("error paths restore: input error, render/write throw", async () => {
    const input = new FakeInput(), output = new FakeOutput();
    const run = runTuiV2(freshRegistry(), "Counter", { input, output });
    await until(() => output.text.includes("[1] increment"));
    input.emit("error", new Error("stdin died"));
    await expect(run).rejects.toThrow("stdin died");
    expect(input.rawCalls).toEqual([true, false]);
    expect(output.text).toContain("\x1b[?1049l");

    // session whose handleKey throws (dispatch/render failure shape)
    const input2 = new FakeInput(), output2 = new FakeOutput();
    const boom = {
      width: undefined, height: undefined,
      resize() {}, render: () => "frame",
      handleKey: async () => { throw new Error("boom"); },
    } as any;
    const run2 = runTuiSession(boom, { input: input2, output: output2 });
    await until(() => output2.text.includes("frame"));
    input2.emit("data", "1");
    await expect(run2).rejects.toThrow("boom");
    expect(input2.rawCalls).toEqual([true, false]);
    expect(output2.text).toContain("\x1b[?25h\x1b[?1049l");

    // output.write throws on first frame: still restores raw + exits alt
    const input3 = new FakeInput();
    const output3 = new FakeOutput();
    let writes = 0;
    output3.write = (chunk: string) => {
      writes++;
      if (writes === 2) throw new Error("EPIPE"); // alt-enter ok, frame dies
      output3.chunks.push(chunk);
      return true;
    };
    await expect(runTuiV2(freshRegistry(), "Counter", { input: input3, output: output3 }))
      .rejects.toThrow("EPIPE");
    expect(input3.rawCalls).toEqual([true, false]);
    expect(output3.text).toContain("\x1b[?1049l");
  });

  test("keys in one chunk process sequentially even with slow dispatch", async () => {
    const Slow = defineComponent({
      name: "Slow", props: s.object({}), params: s.object({}),
      state: s.object({ log: s.string() }), initial: () => ({ log: "" }),
      actions: { push: {
        input: s.object({ ch: s.string() }), rust: "slow_push",
        args: { log: { from: "state", path: "log" }, ch: { from: "input", path: "ch" } },
        applyTo: "log",
        returns: s.string(),
        ts: async ({ log, ch }: any) => { await sleep(15); return log + ch; },
      } },
      view: () => ({ tag: "div", props: {}, children: [] }),
    });
    const r = new Registry();
    r.register(Slow, tsHost([Slow]));
    const input = new FakeInput(), output = new FakeOutput();
    const order: string[] = [];
    const run = runTuiV2(r, "Slow", { input, output, onKey: (e) => order.push(e.name) });
    await until(() => output.text.includes("[1] push"));
    input.emit("data", "1a\n1b\nq"); // whole script in one chunk
    const res = await run;
    expect(res).toMatchObject({ reason: "quit", dispatched: 2 });
    expect(order).toEqual(["1", "a", "Enter", "1", "b", "Enter", "q"]);
    expect(r.state("Slow")).toEqual({ log: "ab" }); // not "ba": queue held
  });
});
