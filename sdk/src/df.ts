// .df parameter files: [section] headers, `key = value` lines, # comments.
// Values: "quoted" / 'quoted' / bare strings, numbers, booleans.
import type { ComponentDef } from "./define";

/** Strip a trailing # comment that is outside any quoted string. */
function stripComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseValue(raw: string, lineNo: number): unknown {
  const value = raw.trim();
  if (value === "") throw new Error(`parseDf: line ${lineNo}: missing value`);
  if (value.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed !== "string") throw new Error("not a string");
      return parsed;
    } catch {
      throw new Error(`parseDf: line ${lineNo}: invalid quoted string ${value}`);
    }
  }
  if (value.startsWith("'")) {
    if (value.length < 2 || !value.endsWith("'")) {
      throw new Error(`parseDf: line ${lineNo}: unterminated quoted string ${value}`);
    }
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(value)) return Number(value);
  return value;
}

export function parseDf(text: string): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  let section: string | null = null;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = stripComment(lines[i]!).trim();
    if (line === "") continue;
    const header = /^\[(.+)\]$/.exec(line);
    if (header) {
      section = header[1]!.trim();
      if (section === "") throw new Error(`parseDf: line ${lineNo}: empty section name`);
      out[section] ??= {};
      continue;
    }
    const eq = line.indexOf("=");
    if (eq === -1) throw new Error(`parseDf: line ${lineNo}: expected "key = value", got ${JSON.stringify(line)}`);
    if (section === null) {
      throw new Error(`parseDf: line ${lineNo}: key outside any [section]`);
    }
    const key = line.slice(0, eq).trim();
    if (key === "") throw new Error(`parseDf: line ${lineNo}: empty key`);
    out[section]![key] = parseValue(line.slice(eq + 1), lineNo);
  }
  return out;
}

/**
 * Keys present in the component's .df section but not declared in def.params.
 * These are dead settings: present in the file, consumed by nothing.
 */
export function checkDeadParams(
  def: ComponentDef,
  df: Record<string, Record<string, unknown>>,
): string[] {
  const section = df[def.name] ?? {};
  const declared = def.params ?? {};
  return Object.keys(section).filter((key) => !(key in declared));
}

/** The component's section of a parsed .df file ({} when absent). */
export function dfParamsFor(
  def: ComponentDef,
  df: Record<string, Record<string, unknown>>,
): Record<string, unknown> {
  return { ...(df[def.name] ?? {}) };
}
