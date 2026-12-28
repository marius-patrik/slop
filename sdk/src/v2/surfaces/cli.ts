// CLI mode of the v2 registry.
//   help | list | manifest | test [Component]
//   state|view <Component>
//   <Component> <action> [--field value | --field=value | --bool | --json '{...}']
// Exit: 0 ok, 2 usage/validation/unknown, 1 dispatch failure.
// Action output is one JSON object {component, action, result, state} —
// the same payload MCP/API return, so sequences compare byte-for-byte.
import { renderText } from "../jsx-runtime.ts";
import {
  Registry, SurfaceError, asSurfaceError, coerceString, fieldUsage, inputFields,
} from "./registry.ts";

export interface CliIo { out?: (s: string) => void; err?: (s: string) => void }

export function cliHelp(registry: Registry): string {
  const lines = [
    "slop v2 registry (cli mode)",
    "",
    "Commands:",
    "  help                  Show this help",
    "  list                  List registered components",
    "  manifest              Registry manifest as JSON",
    "  test [Component]      Run tests declared at the definition",
    "  state <Component>     Print component state as JSON",
    "  view <Component>      Print component view as text",
    "",
    "Actions: <Component> <action> [--field value ... | --json '{...}']",
  ];
  for (const { id, component } of registry.instances()) {
    const def = registry.def(id);
    lines.push("", `${id}${id !== component ? ` (${component})` : ""}${def.description ? ` - ${def.description}` : ""}`);
    for (const [action, a] of Object.entries(def.actions)) {
      lines.push(`  ${id} ${action}${a.description ? ` - ${a.description}` : ""}`);
      for (const [fname, f] of inputFields(def, action))
        lines.push(`      ${fieldUsage(fname, f)}`);
    }
  }
  return lines.join("\n");
}

export async function runCliV2(registry: Registry, argv: string[], io: CliIo = {}): Promise<number> {
  const out = io.out ?? ((s: string) => console.log(s));
  const err = io.err ?? ((s: string) => console.error(s));
  const print = (s: string) => out(s.endsWith("\n") ? s : s + "\n");
  const fail = (e: unknown) => {
    const se = asSurfaceError(e);
    err(`error: ${se.message}\n`);
    return se.code === "dispatch" ? 1 : 2;
  };

  const [command, ...rest] = argv;
  try {
    if (command === undefined) { err(cliHelp(registry) + "\n"); throw new SurfaceError("usage", "no command given"); }
    if (["help", "--help", "-h"].includes(command)) { print(cliHelp(registry)); return 0; }
    if (command === "list") {
      if (rest.length) throw new SurfaceError("usage", `"list" takes no arguments`);
      print(registry.instances().map((i) => i.id === i.component ? i.id : `${i.id} (${i.component})`).join("\n") || "(none)"); return 0;
    }
    if (command === "manifest") {
      if (rest.length) throw new SurfaceError("usage", `"manifest" takes no arguments`);
      print(JSON.stringify(registry.manifest(), null, 2)); return 0;
    }
    if (command === "test") {
      if (rest.length > 1) throw new SurfaceError("usage", `"test" takes at most one component`);
      const results = await registry.runDefinitionTests(rest[0]);
      print(JSON.stringify(results, null, 2));
      return results.every((r) => r.ok) ? 0 : 1;
    }
    if (command === "state" || command === "view") {
      if (rest.length !== 1) throw new SurfaceError("usage", `"${command}" needs exactly one component`);
      print(command === "state"
        ? JSON.stringify(registry.state(rest[0]!), null, 2)
        : renderText(registry.instance(rest[0]!).view()));
      return 0;
    }

    // <Component> <action> [flags]
    const def = registry.def(command); // unknown_component, shared message
    const [action, ...flags] = rest;
    if (!action) throw new SurfaceError("usage",
      `component "${command}" needs an action (known: ${Object.keys(def.actions).join(", ")})`);
    const fields = new Map(inputFields(def, action)); // unknown_action, shared
    const input: Record<string, unknown> = {};
    let jsonInput: Record<string, unknown> | undefined;
    for (let i = 0; i < flags.length; i++) {
      const arg = flags[i]!;
      if (!arg.startsWith("--") || arg === "--")
        throw new SurfaceError("usage", `unexpected argument "${arg}" for ${command} ${action}`);
      const eq = arg.indexOf("=");
      const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      const inline = eq === -1 ? undefined : arg.slice(eq + 1);
      const takeValue = () => {
        if (inline !== undefined) return inline;
        const next = flags[++i];
        if (next === undefined) throw new SurfaceError("usage", `flag "--${key}" needs a value`);
        return next;
      };
      if (key === "json") {
        let parsed: unknown;
        try { parsed = JSON.parse(takeValue()); }
        catch { throw new SurfaceError("validation", `--json: expected a JSON object`); }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
          throw new SurfaceError("validation", `--json: expected a JSON object`);
        jsonInput = parsed as Record<string, unknown>;
        continue;
      }
      const field = fields.get(key);
      if (!field) throw new SurfaceError("validation",
        `unknown field "${key}" for ${command}.${action} (known: ${[...fields.keys()].join(", ") || "none"})`);
      const kind = field.kind === "optional" || field.kind === "nullable" ? field.item!.kind : field.kind;
      if (kind === "boolean" && inline === undefined &&
          !(flags[i + 1] !== undefined && ["true", "false", "1", "0", "yes", "no"].includes(flags[i + 1]!.toLowerCase())))
        input[key] = true;
      else input[key] = coerceString(field, takeValue(), key);
    }
    if (jsonInput && Object.keys(input).length)
      throw new SurfaceError("usage", `--json cannot be combined with field flags`);
    const res = await registry.dispatch(command, action, jsonInput ?? input);
    print(JSON.stringify(res, null, 2));
    return 0;
  } catch (e) { return fail(e); }
}
