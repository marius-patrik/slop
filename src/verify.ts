// Differential verification (V2): run source + translation on same inputs,
// compare stdout. Only for languages with a local runner; others = unverified, said so.
import { translate } from "./translate";

const RUNNERS: Record<string, (file: string) => string[]> = {
  python: (f) => ["python3", f],
  typescript: (f) => ["bun", "run", f],
  javascript: (f) => ["bun", "run", f],
};
const EXT: Record<string, string> = { python: "py", typescript: "ts", javascript: "js" };

export type VerifyResult = {
  verified: boolean;
  reason: string;
  sourceOut?: string; targetOut?: string;
  code: string;
};

export async function verifyTranslation(
  source: string, from: string, to: string,
): Promise<VerifyResult> {
  const { code } = translate(source, from, to, { quietSemantics: true });
  const a = RUNNERS[from.toLowerCase()], b = RUNNERS[to.toLowerCase()];
  if (!a || !b) return { verified: false, reason: `no local runner for ${!a ? from : to}`, code };
  const dir = await mkdtemp();
  const fa = `${dir}/src.${EXT[from.toLowerCase()]}`;
  const fb = `${dir}/dst.${EXT[to.toLowerCase()]}`;
  await Bun.write(fa, source);
  await Bun.write(fb, code);
  const run = async (cmd: string[]) => {
    const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
    const out = await new Response(p.stdout).text();
    await p.exited;
    return out;
  };
  const [sourceOut, targetOut] = [await run(a(fa)), await run(b(fb))];
  return {
    verified: sourceOut === targetOut,
    reason: sourceOut === targetOut ? "stdout identical" : "stdout differs",
    sourceOut, targetOut, code,
  };
}

async function mkdtemp(): Promise<string> {
  const dir = `${process.env.TMPDIR ?? "/tmp"}/slop-verify-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await Bun.$`mkdir -p ${dir}`.quiet();
  return dir;
}
