// Auth for API/MCP surfaces: bearer tokens -> scopes, where scopes ARE
// action effects ("write", "clock", ...) plus "read" for state/manifest.
// One vocabulary: an action declares effects once; hosts grant them as
// capabilities, callers hold them as token scopes. No auth configured =
// NO_AUTH_LOCALHOST (trusted local, previous behaviour); configured =
// fail-closed: missing/unknown token 401, missing scope/policy 403,
// both named (AuthError). Tokens are compared in constant time (SHA-256
// digested first when WebCrypto is available, hiding length; no early
// exit across configured tokens) and never logged or echoed.
import { SurfaceError } from "./registry.ts";

/** Explicit name of the default: no auth, trusted localhost/stdio only. */
export const NO_AUTH_LOCALHOST = "no-auth-localhost" as const;

export type AuthErrorCode = "unauthorized" | "forbidden";

/** Named 401/403 error; message never contains a presented/expected token. */
export class AuthError extends SurfaceError {
  readonly status: 401 | 403;
  constructor(code: AuthErrorCode, message: string) {
    super(code, message);
    this.name = "AuthError";
    this.status = code === "unauthorized" ? 401 : 403;
  }
  override toJSON() { return { code: this.code, message: this.message, status: this.status }; }
}

export interface AuthPolicyContext {
  surface: "api" | "mcp" | "unknown";
  /** API route kind ("root"|"manifest"|"state"|"action"|...) or MCP method. */
  operation: string;
  component?: string;
  action?: string;
  method?: string;
  pathname?: string;
  /** True only when a configured token matched (or a session presented one). */
  authenticated: boolean;
  scopes: readonly string[];
}

/**
 * Per-action authorization hook, run after authentication (401 first)
 * and the scope check. Return false (or throw) to deny with 403
 * "forbidden"; return true/undefined to allow. A thrown AuthError is
 * preserved; any other throw fails closed as a generic 403 (its message
 * is not leaked). The context never carries the token.
 */
export type AuthPolicyHook = (
  ctx: AuthPolicyContext,
) => boolean | void | Promise<boolean | void>;

export interface AuthConfig {
  /** token -> scopes ("*" = all). Tokens are secrets: env/secret store,
   *  never .df, never manifest. `{}` is explicit fail-closed (all 401). */
  tokens?: Record<string, readonly string[]>;
  /** Token read live from an environment variable per request, so
   *  rotation takes effect without rebuild. Var unset/empty = fail
   *  closed (401), never open. See authFromEnv. */
  env?: {
    var: string;
    scopes?: readonly string[];
    source?: Record<string, string | undefined>;
  };
  /** Policy-only config (`{policy}` with no tokens/env) gates every
   *  request with authenticated=false; combined with tokens it runs
   *  after the 401/scope checks. */
  policy?: AuthPolicyHook;
}

/** Auth config reading the expected token from an injected environment. */
export function authFromEnv(
  source: Record<string, string | undefined> =
    (globalThis as any).process?.env ?? {},
  varName = "SLOP_API_TOKEN",
  scopes: readonly string[] = ["*"],
  policy?: AuthPolicyHook,
): AuthConfig {
  return { env: { var: varName, scopes, source }, ...(policy ? { policy } : {}) };
}

/** `undefined`/`NO_AUTH_LOCALHOST` -> undefined; `{}` (no tokens, env, or
 *  policy) is a config error, never silently open. Throws by name. */
export function normalizeAuth(
  auth: AuthConfig | typeof NO_AUTH_LOCALHOST | undefined,
): AuthConfig | undefined {
  if (auth === undefined || auth === NO_AUTH_LOCALHOST) return undefined;
  if (auth.tokens === undefined && auth.env === undefined && !auth.policy)
    throw new Error(
      "auth: config requires tokens, env, or policy (refusing to serve unauthenticated; " +
      "use NO_AUTH_LOCALHOST for trusted local)");
  return auth;
}

const enc = new TextEncoder();
/** No-early-exit equality (length leak only); sync fallback path. */
function tokenEq(a: string, b: string): boolean {
  const x = enc.encode(a), y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/**
 * Constant-time token equality: both sides are SHA-256 digested first
 * (when WebCrypto is available, hiding length), then compared with no
 * early exit. Falls back to a no-early-exit byte compare.
 */
export async function constantTimeTokenEqual(a: string, b: string): Promise<boolean> {
  const subtle = (globalThis as any).crypto?.subtle;
  let x: Uint8Array, y: Uint8Array;
  if (subtle?.digest) {
    [x, y] = await Promise.all([
      subtle.digest("SHA-256", enc.encode(a)).then((d: ArrayBuffer) => new Uint8Array(d)),
      subtle.digest("SHA-256", enc.encode(b)).then((d: ArrayBuffer) => new Uint8Array(d)),
    ]);
  } else { x = enc.encode(a); y = enc.encode(b); }
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

interface TokenEntry { token: string; scopes: readonly string[] }
function tokenEntries(auth: AuthConfig): TokenEntry[] {
  const out: TokenEntry[] = [];
  for (const [token, scopes] of Object.entries(auth.tokens ?? {}))
    if (token.length > 0) out.push({ token, scopes });
  if (auth.env) {
    const source = auth.env.source ?? (globalThis as any).process?.env ?? {};
    const value = source[auth.env.var];
    if (typeof value === "string" && value.length > 0)
      out.push({ token: value, scopes: auth.env.scopes ?? ["*"] });
  }
  return out;
}
const tokenAuthRequired = (auth: AuthConfig) =>
  auth.tokens !== undefined || auth.env !== undefined;

export function scopesFor(auth: AuthConfig | undefined, token: string | null | undefined): readonly string[] | null {
  if (!auth) return ["*"]; // not configured: trusted local caller
  if (!tokenAuthRequired(auth)) return ["*"]; // policy-only: policy is the gate
  if (!token) return null;
  let found: readonly string[] | null = null;
  for (const e of tokenEntries(auth))
    if (tokenEq(e.token, token)) found = e.scopes; // no early exit: timing
  return found;
}

export interface Authenticated { authenticated: boolean; scopes: readonly string[] }

/**
 * Authentication only (401), no scope/policy check — surfaces run this
 * before routing/lookup so unauthenticated callers learn nothing about
 * which routes/components exist. `sessionScopes` is a trusted-transport
 * assertion that this session already presented a token with those
 * scopes (MCP stdio); only set it from a transport that verified it.
 */
export async function authenticate(
  auth: AuthConfig | undefined,
  token: string | null | undefined,
  what: string,
  sessionScopes?: readonly string[],
): Promise<Authenticated> {
  if (!auth) return { authenticated: false, scopes: ["*"] };
  if (sessionScopes) return { authenticated: true, scopes: sessionScopes };
  if (!tokenAuthRequired(auth)) return { authenticated: false, scopes: ["*"] };
  let found: readonly string[] | null = null;
  if (token) {
    // Compare against every configured token, no early exit on match.
    const entries = tokenEntries(auth);
    const matches = await Promise.all(
      entries.map((e) => constantTimeTokenEqual(token, e.token)));
    entries.forEach((e, i) => { if (matches[i]) found = e.scopes; });
  }
  if (!found)
    throw new AuthError("unauthorized", `unauthorized: missing or unknown bearer token (${what})`);
  return { authenticated: true, scopes: found };
}

/**
 * Throw AuthError unauthorized/forbidden unless the token holds every
 * required scope and the policy hook (if any) allows. Async because
 * token comparison digests and policy hooks may do I/O.
 */
export async function authorize(
  auth: AuthConfig | undefined,
  token: string | null | undefined,
  required: readonly string[],
  what: string,
  ctx?: Omit<AuthPolicyContext, "authenticated" | "scopes"> & {
    sessionScopes?: readonly string[];
  },
): Promise<Authenticated> {
  if (!auth) return { authenticated: false, scopes: ["*"] };
  const { sessionScopes, ...policyCtx } = ctx ?? { surface: "unknown" as const, operation: what };
  const who = await authenticate(auth, token, what, sessionScopes);
  const missing = required.filter((r) => !who.scopes.includes(r) && !who.scopes.includes("*"));
  if (missing.length)
    throw new AuthError("forbidden", `forbidden: token lacks scope(s) ${missing.join(", ")} (${what})`);
  if (auth.policy) {
    const full: AuthPolicyContext = { ...policyCtx, authenticated: who.authenticated, scopes: who.scopes };
    let allowed: boolean | void;
    try { allowed = await auth.policy(full); }
    catch (e) {
      if (e instanceof AuthError) throw e;
      if (e instanceof SurfaceError && (e.code === "unauthorized" || e.code === "forbidden"))
        throw new AuthError(e.code, e.message);
      throw new AuthError("forbidden", forbiddenMessage(full));
    }
    if (allowed === false) throw new AuthError("forbidden", forbiddenMessage(full));
  }
  return who;
}

const forbiddenMessage = (ctx: AuthPolicyContext) =>
  `forbidden: policy denies ${ctx.operation}` +
  (ctx.component ? ` on ${ctx.component}${ctx.action ? `.${ctx.action}` : ""}` : "");

/** "Bearer <token>" header / _meta value -> token (raw value also accepted,
 *  for MCP _meta; the API surface parses its header strictly itself). */
export function bearerToken(value: string | null | undefined): string | null {
  if (!value) return null;
  const m = /^Bearer\s+(.+)$/i.exec(value.trim());
  return m ? m[1]!.trim() : value.trim() || null;
}
