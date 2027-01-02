// Public driver API + CLI entry. See .agents/PRD.md §8.
export { convertApp, formatSummary, ConvertError, sortLosses } from "./convert";
export type { ConvertOptions, ConvertResult } from "./convert";
export { scanApp, gitStatus } from "./scan";
export { validateBundle, verifyOutput, coverage } from "./verify";
export { stableStringify, sha256 } from "./stable";
export type * from "./types";

import { convertApp, formatSummary, ConvertError } from "./convert";

export async function runConvertCli(args: {
  appPath?: string;
  out?: string;
  dryRun?: boolean;
  force?: boolean;
  json?: boolean;
}): Promise<number> {
  if (!args.appPath) {
    console.error("slop: convert needs an app path: bun packages/kernel/src/cli.ts convert <app-path> --out <dir> [--dry-run]");
    return 1;
  }
  try {
    const result = await convertApp({
      appPath: args.appPath,
      outDir: args.out,
      dryRun: args.dryRun,
      force: args.force,
      log: args.json ? undefined : (l) => console.log(l),
    });
    if (args.json)
      console.log(JSON.stringify({ ...result.summary, exitCode: result.exitCode, durationMs: result.durationMs }, null, 2));
    else console.log(formatSummary(result));
    return result.exitCode;
  } catch (e) {
    console.error(`slop: ${e instanceof ConvertError || e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}
