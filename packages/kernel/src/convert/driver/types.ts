// Driver bundle types. The IR itself is defined once in
// packages/kernel/src/ir.ts (slop.ir/1); this file only adds the
// driver document shape around it, deriving loss/tier from there.
import type { Loss, Tier } from "../../ir";
export type { Tier };

/** Canonical Loss, widened to admit T0 records at the driver boundary. */
export type ConvertLoss = Omit<Loss, "tier"> & { tier: Tier };

export type ConvertModule = {
  id: string;
  imports: { name: string; from: string; kind: string }[];
  exports: string[];
  body: unknown[];
  [k: string]: unknown;
};

export type ConvertComponent = {
  id: string;
  module: string;
  name: string;
  props: unknown[];
  hooks: unknown[];
  render: unknown;
  [k: string]: unknown;
};

export type ConvertFunction = {
  id: string;
  module: string;
  name: string;
  params: unknown[];
  body: unknown[];
  async: boolean;
  generator: boolean;
  [k: string]: unknown;
};

export type ConvertProcedure = {
  id: string;
  kind: "query" | "mutation" | "unknown";
  input: unknown;
  auth: string;
  body: string | null; // module:line of the terminal
  effects?: string[];
  description?: string | null;
  file?: string;
  [k: string]: unknown;
};

export type ConvertBundle = {
  schema: "slop.convert/1";
  app: { name: string; sourceHash: string };
  modules: ConvertModule[];
  components: ConvertComponent[];
  functions: ConvertFunction[];
  procedures: ConvertProcedure[];
  styles: Record<string, unknown>;
  losses: ConvertLoss[];
};

export type ScannedFile = {
  /** app-relative, forward slashes, sorted */
  path: string;
  absPath: string;
  ext: string;
  bytes: number;
  lines: number;
  sha256: string;
  source: string;
};

export type ScanResult = {
  appPath: string;
  appName: string;
  files: ScannedFile[];
  counts: { ts: number; tsx: number; css: number; total: number; lines: number };
  /** regex-level estimates, labelled as estimates wherever printed */
  estimates: { components: number; procedures: number };
  sourceHash: string;
};

/** What the frontend track must export (any one of these names). */
export type FrontendAdapter = (input: {
  appPath: string;
  files: ScannedFile[];
}) => Promise<Partial<ConvertBundle>> | Partial<ConvertBundle>;

/** What the server track must export (any one of these names). */
export type ServerAdapter = (input: {
  appPath: string;
  files: ScannedFile[];
}) =>
  | Promise<{ procedures?: ConvertProcedure[]; losses?: ConvertLoss[];
      generated?: Record<string, string>; stats?: Record<string, unknown>;
      router?: { module: string; export: string } } | ConvertProcedure[]>
  | { procedures?: ConvertProcedure[]; losses?: ConvertLoss[];
      generated?: Record<string, string>; stats?: Record<string, unknown>;
      router?: { module: string; export: string } }
  | ConvertProcedure[];

export type ConvertSummary = {
  app: string;
  files: number;
  lines: number;
  modules: number;
  components: number;
  functions: number;
  procedures: number;
  losses: number;
  lossesByTier: Record<Tier, number>;
  lossesByConstruct: Record<string, number>;
  bundleSha256: string | null;
  sourceHash: string;
  stubbed: string[];
  readOnlyVerified: boolean | null;
  dryRun: boolean;
  estimates: { components: number; procedures: number };
};
