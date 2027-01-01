// Canonical server registry types for the one conversion.
// Source of truth for shape: docs/ONE-CONVERSION.md `procedures[]`.
// Everything here is derived from DockFlow source by extract.ts;
// generators (generate.ts) are pure: registry in, text out.

export type AuthClass = "public" | "protected" | "host";
export type ProcedureKind = "query" | "mutation";

export interface Loss {
  tier: "T1" | "T2";
  construct: string;
  file: string;
  line: number;
  message: string;
}

export type JsonSchema = Record<string, unknown>;

export interface Procedure {
  /** Router path, e.g. "files.list" or "integrations.githubRepos". */
  id: string;
  kind: ProcedureKind;
  auth: AuthClass;
  /** JSON Schema derived from the Zod input; null when no .input(). */
  inputSchema: JsonSchema | null;
  /** True when the schema conversion lost nothing (no T1/T2 on input). */
  inputExact: boolean;
  /** Source of the procedure definition, repo-relative. */
  file: string;
  line: number;
  /** Body reference for the frontend track: module path + terminal line.
   *  The IR function id is assigned by the frontend; this is the join key. */
  bodyRef: { module: string; line: number };
  /** Doc comment immediately above the entry, when present. */
  description?: string;
}

export interface Registry {
  schema: "slop.convert/1";
  procedures: Procedure[];
  losses: Loss[];
  stats: {
    /** Procedures reachable from appRouter (aliases counted per path). */
    reachable: number;
    queries: number;
    mutations: number;
    byAuth: Record<AuthClass, number>;
    withInput: number;
    inputExact: number;
    /** inputExact / withInput, percent, 1 decimal. */
    schemaCoveragePct: number;
    /** Procedure-chain definitions found anywhere in the scanned tree. */
    definitionsFound: number;
    /** Definitions not reachable from appRouter (file:line listed). */
    unreachable: { file: string; line: number }[];
    /** z.* constructor frequency inside procedure inputs, ranked. */
    zodConstructors: [string, number][];
    /** Zod chain-method frequency inside procedure inputs, ranked. */
    zodChainMethods: [string, number][];
    filesScanned: number;
  };
}
