import { fixture } from "../fixture.ts";
export function useToolbarContributions(id: string, contributions: unknown): void {
  fixture.toolbar = { id, contributions };
}
