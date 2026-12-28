// Auth for API/MCP surfaces: bearer tokens -> scopes, where scopes ARE
// action effects ("write", "clock", ...) plus "read" for state/manifest.
// One vocabulary: an action declares effects once; hosts grant them as
// capabilities, callers hold them as token scopes. No auth configured =
// local/trusted (previous behaviour, named in API docs); configured =
// fail-closed: missing/unknown token 401, missing scope 403, both named.
import { SurfaceError } from "./registry.ts";

export interface AuthConfig {
  /** token -> scopes ("*" = all). Tokens are secrets: env/secret store,
   *  never .df, never manifest. */
  tokens: Record<string, readonly string[]>;
}

const enc = new TextEncoder();
/** Constant-time-ish equality (length leak only, same as most token checks). */
function tokenEq(a: string, b: string): boolean {
  const x = enc.encode(a), y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

export function scopesFor(auth: AuthConfig | undefined, token: string | null | undefined): readonly string[] | null {
  if (!auth) return ["*"]; // not configured: trusted local caller
  if (!token) return null;
  let found: readonly string[] | null = null;
  for (const [t, scopes] of Object.entries(auth.tokens))
    if (tokenEq(t, token)) found = scopes; // no early exit: timing
  return found;
}

/** Throw SurfaceError unauthorized/forbidden unless token holds every scope. */
export function authorize(
  auth: AuthConfig | undefined,
  token: string | null | undefined,
  required: readonly string[],
  what: string,
): void {
  if (!auth) return;
  const scopes = scopesFor(auth, token);
  if (!scopes) throw new SurfaceError("unauthorized", `${what}: missing or unknown bearer token`);
  const missing = required.filter((r) => !scopes.includes(r) && !scopes.includes("*"));
  if (missing.length)
    throw new SurfaceError("forbidden", `${what}: token lacks scope(s) ${missing.join(", ")}`);
}

/** "Bearer <token>" header / _meta value -> token. */
export function bearerToken(value: string | null | undefined): string | null {
  if (!value) return null;
  const m = /^Bearer\s+(.+)$/i.exec(value.trim());
  return m ? m[1]! : value.trim() || null;
}
