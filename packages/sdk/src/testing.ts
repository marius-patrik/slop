// Run a component's embedded definition tests against fresh instances.
import { textOf, type ComponentDef } from "./define";
import { Instance } from "./runtime";

/** Canonical JSON (sorted object keys) for deep-equality comparison. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
}

function expectEqual(what: string, actual: unknown, expected: unknown): void {
  if (canonical(actual) !== canonical(expected)) {
    throw new Error(`${what}: expected ${canonical(expected)}, got ${canonical(actual)}`);
  }
}

export async function runDefinitionTests(
  def: ComponentDef,
): Promise<{ name: string; pass: boolean; error?: string }[]> {
  const results: { name: string; pass: boolean; error?: string }[] = [];
  for (const test of def.tests ?? []) {
    try {
      const instance = new Instance(def, test.props);
      for (const [i, step] of test.steps.entries()) {
        const result = await instance.dispatch(step.action, step.params);
        const where = `step ${i + 1} (${step.action})`;
        if (step.expectResult !== undefined) {
          expectEqual(`${where} result`, result, step.expectResult);
        }
        if (step.expectState !== undefined) {
          expectEqual(`${where} state`, instance.state, step.expectState);
        }
        if (step.expectViewContains !== undefined) {
          const text = textOf(instance.view());
          if (!text.includes(step.expectViewContains)) {
            throw new Error(
              `${where} view: expected to contain ${JSON.stringify(step.expectViewContains)}, got ${JSON.stringify(text)}`,
            );
          }
        }
      }
      results.push({ name: test.name, pass: true });
    } catch (err) {
      results.push({
        name: test.name,
        pass: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return results;
}
