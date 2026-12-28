// Minimal hooks shim: useState backed by fixture overrides (call order),
// useMemo evaluates immediately. Enough to render + drive the panel
// headlessly; NOT a React replacement (no effects/refs/context/re-render).
import { fixture } from "../fixture.ts";
let cursor = 0;
export function beginRender(): void { cursor = 0; }
export function useState<T>(initial: T): [T, (v: T) => void] {
  const idx = cursor++;
  const value = fixture.stateOverrides.has(idx) ? (fixture.stateOverrides.get(idx) as T) : initial;
  return [value, (v: T) => { fixture.stateOverrides.set(idx, v); }];
}
export function useMemo<T>(fn: () => T, _deps?: unknown[]): T { return fn(); }
