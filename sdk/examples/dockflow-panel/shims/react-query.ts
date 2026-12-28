import { fixture } from "../fixture.ts";
export function useQuery(_opts: unknown) {
  return { ...fixture.query, refetch: async () => { fixture.query.refetchCount++; } };
}
