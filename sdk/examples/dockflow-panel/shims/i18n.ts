import { strings } from "../fixture.ts";
export function useTranslation() {
  return {
    t: (key: string, opts?: { count?: number; defaultValue?: string }) =>
      (strings[key] ?? opts?.defaultValue ?? key).replace("{{count}}", String(opts?.count ?? "")),
  };
}
