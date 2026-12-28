// HTTP API mode of the v2 registry (fetch handler + Bun.serve wrapper).
//   GET  /                                        {surfaces, components, links}
//   GET  /manifest                                registry manifest
//   GET  /components/:name/state|view|manifest
//   POST /components/:name/actions/:action        body: bare input | {input:{...}}
//                                                 -> {component,action,result,state}
//   POST /components/:name/tests                  run definition tests
// Errors: JSON {error:{code,message}} — same codes/messages as other
// modes. 400 validation/unknown_action, 404 unknown_component/route,
// 405 wrong method, 500 dispatch. CORS permissive.
//
// Auth (additive, opt-in): default is API_NO_AUTH_LOCALHOST — no auth,
// exactly the historical localhost behaviour. Pass {auth:{token}} or
// {auth:{envVar:"SLOP_API_TOKEN", env}} (see apiAuthFromEnv) to require
// `Authorization: Bearer <token>` (or `X-Api-Key: <token>`) on every
// route except CORS preflight: missing/invalid -> 401 "unauthorized",
// per-action policy hook returning false/throwing -> 403 "forbidden".
// Tokens are compared in constant time and never logged or echoed.
import { renderHtml, renderText } from "../jsx-runtime.ts";
import { Registry, SurfaceError, asSurfaceError } from "./registry.ts";

/** Explicit name of the default: no auth, trusted localhost only. */
export const API_NO_AUTH_LOCALHOST = "no-auth-localhost" as const;
export const DEFAULT_API_TOKEN_ENV_VAR = "SLOP_API_TOKEN";

export type ApiAuthErrorCode = "unauthorized" | "forbidden";

/** Named 401/403 error; message never contains the presented/expected token. */
export class ApiAuthError extends Error {
  readonly status: 401 | 403;
  constructor(public code: ApiAuthErrorCode, message: string) {
    super(message);
    this.name = "ApiAuthError";
    this.status = code === "unauthorized" ? 401 : 403;
  }
  toJSON() { return { code: this.code, message: this.message, status: this.status }; }
}

export interface ApiPolicyContext {
  surface: "api";
  /** "root" | "manifest" | "state" | "view" | "component-manifest" | "tests" | "action" | "unknown-route" */
  operation: string;
  component?: string;
  action?: string;
  method: string;
  pathname: string;
  /** True only when a configured token was presented and matched. */
  authenticated: boolean;
}

/**
 * Per-action authorization hook, run after authentication (401 first).
 * Return false (or throw) to deny with 403 "forbidden"; return
 * true/undefined to allow. A thrown ApiAuthError is preserved; any other
 * throw fails closed as a generic 403 (its message is not leaked).
 * The context never carries the token.
 */
export type ApiPolicyHook = (
  ctx: ApiPolicyContext,
) => boolean | void | Promise<boolean | void>;

export interface ApiAuthOptions {
  /** "no-auth-localhost" (default) or "token". Token mode with no token
   *  and no envVar is a construction-time config error, never open. */
  mode?: typeof API_NO_AUTH_LOCALHOST | "token";
  /** Expected token(s), injected by config. Empty strings are ignored. */
  token?: string | readonly string[];
  /** Name of the env var holding the expected token. When set, auth is
   *  required even if the var is currently unset (fail closed, 401). */
  envVar?: string;
  /** Injected environment (defaults to process.env when envVar is set).
   *  Read per request, so rotation in the object takes effect live. */
  env?: Record<string, string | undefined>;
  policy?: ApiPolicyHook;
}

export interface ApiOptions {
  auth?: ApiAuthOptions | typeof API_NO_AUTH_LOCALHOST;
}

/** Auth options reading the expected token from an injected environment. */
export function apiAuthFromEnv(
  env: Record<string, string | undefined> =
    (globalThis as any).process?.env ?? {},
  envVar: string = DEFAULT_API_TOKEN_ENV_VAR,
  policy?: ApiPolicyHook,
): ApiAuthOptions {
  return { mode: "token", env, envVar, ...(policy ? { policy } : {}) };
}

/**
 * Constant-time token equality: both sides are SHA-256 digested first
 * (when WebCrypto is available, hiding length), then compared with no
 * early exit. Falls back to a no-early-exit byte compare.
 */
export async function apiConstantTimeTokenEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const subtle = (globalThis as any).crypto?.subtle;
  let x: Uint8Array, y: Uint8Array;
  if (subtle?.digest) {
    [x, y] = await Promise.all([
      subtle.digest("SHA-256", enc.encode(a)).then((d: ArrayBuffer) => new Uint8Array(d)),
      subtle.digest("SHA-256", enc.encode(b)).then((d: ArrayBuffer) => new Uint8Array(d)),
    ]);
  } else { x = enc.encode(a); y = enc.encode(b); }
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

function normalizeAuth(auth: ApiOptions["auth"]): ApiAuthOptions {
  if (auth === undefined || auth === API_NO_AUTH_LOCALHOST) return {};
  const hasToken = (Array.isArray(auth.token) ? auth.token : [auth.token])
    .some((t) => typeof t === "string" && t.length > 0);
  if (auth.mode === API_NO_AUTH_LOCALHOST && (hasToken || auth.envVar))
    throw new Error("api auth: mode no-auth-localhost conflicts with token/envVar");
  if (auth.mode === "token" && !hasToken && !auth.envVar)
    throw new Error("api auth: mode token requires token or envVar (refusing to serve unauthenticated)");
  return auth;
}

function expectedTokens(auth: ApiAuthOptions): string[] {
  const out: string[] = [];
  for (const t of Array.isArray(auth.token) ? auth.token : [auth.token])
    if (typeof t === "string" && t.length > 0 && !out.includes(t)) out.push(t);
  if (auth.envVar) {
    const env = auth.env ?? (globalThis as any).process?.env ?? {};
    const v = env[auth.envVar];
    if (typeof v === "string" && v.length > 0 && !out.includes(v)) out.push(v);
  }
  return out;
}

function presentedToken(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (header !== null) {
    const m = /^Bearer[ \t]+(.+)$/i.exec(header.trim());
    return m ? m[1]!.trim() : ""; // present but malformed: never fall back
  }
  const key = req.headers.get("x-api-key");
  return key !== null ? key.trim() : null;
}

async function authorizeApi(
  auth: ApiAuthOptions, req: Request, ctx: Omit<ApiPolicyContext, "authenticated">,
): Promise<void> {
  const expected = expectedTokens(auth);
  const authRequired = auth.mode === "token" || auth.envVar !== undefined || expected.length > 0;
  let authenticated = false;
  if (authRequired) {
    const presented = presentedToken(req);
    if (presented) {
      // Compare against every configured token, no early exit on match.
      const matches = await Promise.all(
        expected.map((t) => apiConstantTimeTokenEqual(presented, t)));
      authenticated = matches.some(Boolean);
    }
    if (!authenticated)
      throw new ApiAuthError("unauthorized",
        "unauthorized: missing or invalid bearer token");
  }
  if (auth.policy) {
    let allowed: boolean | void;
    try { allowed = await auth.policy({ ...ctx, authenticated }); }
    catch (e) {
      if (e instanceof ApiAuthError) throw e;
      throw new ApiAuthError("forbidden", forbiddenMessage(ctx));
    }
    if (allowed === false) throw new ApiAuthError("forbidden", forbiddenMessage(ctx));
  }
}

const forbiddenMessage = (ctx: Omit<ApiPolicyContext, "authenticated">) =>
  `forbidden: policy denies ${ctx.operation}` +
  (ctx.component ? ` on ${ctx.component}${ctx.action ? `.${ctx.action}` : ""}` : "");

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Api-Key",
  "Access-Control-Max-Age": "86400",
};

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status, headers: { "Content-Type": "application/json", ...CORS, ...extra },
  });

function errorResponse(e: unknown): Response {
  if (e instanceof ApiAuthError)
    return json({ error: e.toJSON() }, e.status,
      e.status === 401 ? { "WWW-Authenticate": "Bearer" } : {});
  const se = asSurfaceError(e);
  const status = se.code === "unknown_component" ? 404
    : se.code === "dispatch" ? 500 : 400;
  return json({ error: se.toJSON() }, status);
}

export function createApiHandlerV2(
  registry: Registry, opts: ApiOptions = {},
): (req: Request) => Promise<Response> {
  const auth = normalizeAuth(opts.auth);
  return async (req) => {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    let pathname: string;
    try { pathname = new URL(req.url).pathname; }
    catch { return json({ error: { code: "usage", message: "invalid URL" } }, 400); }
    if (pathname.length > 1 && pathname.endsWith("/")) pathname = pathname.slice(0, -1);
    const seg = pathname.split("/").filter(Boolean).map((s) => {
      try { return decodeURIComponent(s); } catch { return s; }
    });
    const methodNotAllowed = (allow: string) => json(
      { error: { code: "usage", message: `method ${req.method} not allowed on ${pathname}` } },
      405, { Allow: allow });

    try {
      // Auth before routing/component lookup: no existence leak, and the
      // policy hook sees the requested component/action from the route.
      const operation = seg.length === 0 ? "root"
        : seg.length === 1 && seg[0] === "manifest" ? "manifest"
        : seg[0] === "components" && seg.length === 4 && seg[2] === "actions" ? "action"
        : seg[0] === "components" && seg.length === 3 && seg[2] === "tests" ? "tests"
        : seg[0] === "components" && seg.length === 3 && seg[2] === "manifest" ? "component-manifest"
        : seg[0] === "components" && seg.length === 3 && (seg[2] === "state" || seg[2] === "view") ? seg[2]
        : "unknown-route";
      await authorizeApi(auth, req, {
        surface: "api", operation, method: req.method, pathname,
        ...(seg[0] === "components" && seg[1] ? { component: seg[1] } : {}),
        ...(operation === "action" && seg[3] ? { action: seg[3] } : {}),
      });

      if (seg.length === 0) {
        if (req.method !== "GET") return methodNotAllowed("GET, OPTIONS");
        return json({
          surfaces: ["cli", "mcp", "api", "tui"],
          components: registry.names(),
          links: {
            manifest: "/manifest",
            components: Object.fromEntries(registry.names().map((n) => [n, {
              state: `/components/${encodeURIComponent(n)}/state`,
              view: `/components/${encodeURIComponent(n)}/view`,
              actions: Object.fromEntries(Object.keys(registry.def(n).actions)
                .map((a) => [a, `/components/${encodeURIComponent(n)}/actions/${encodeURIComponent(a)}`])),
            }])),
          },
        });
      }
      if (seg.length === 1 && seg[0] === "manifest") {
        if (req.method !== "GET") return methodNotAllowed("GET, OPTIONS");
        return json(registry.manifest());
      }
      if (seg[0] === "components" && seg.length >= 2) {
        const [, name, sub, extra] = seg as [string, string, string?, string?];
        registry.def(name); // unknown_component -> 404, shared message
        if (seg.length === 3 && (sub === "state" || sub === "view" || sub === "manifest")) {
          if (req.method !== "GET") return methodNotAllowed("GET, OPTIONS");
          if (sub === "state") return json(registry.state(name));
          if (sub === "manifest")
            return json(registry.manifest().components.find((c) => c.name === registry.def(name).name));
          const view = registry.instance(name).view();
          return json({ text: renderText(view), html: renderHtml(view) });
        }
        if (seg.length === 3 && sub === "tests") {
          if (req.method !== "POST") return methodNotAllowed("POST, OPTIONS");
          const results = await registry.runDefinitionTests(name);
          return json({ results }, results.every((r) => r.ok) ? 200 : 500);
        }
        if (seg.length === 4 && sub === "actions") {
          if (req.method !== "POST") return methodNotAllowed("POST, OPTIONS");
          const text = await req.text();
          let body: unknown = {};
          if (text.trim()) {
            try { body = JSON.parse(text); }
            catch { throw new SurfaceError("validation", "request body must be valid JSON"); }
          }
          if (!body || typeof body !== "object" || Array.isArray(body))
            throw new SurfaceError("validation", "request body must be a JSON object of input fields");
          const record = body as Record<string, unknown>;
          const input = Object.keys(record).length === 1 &&
              record.input !== null && typeof record.input === "object" && !Array.isArray(record.input)
            ? record.input : record;
          return json(await registry.dispatch(name, extra!, input));
        }
      }
      return json({ error: { code: "usage", message: `unknown route ${pathname}` } }, 404);
    } catch (e) { return errorResponse(e); }
  };
}

/** Serve the API mode over real HTTP (Bun.serve). Port 0 = ephemeral.
 *  Default hostname stays 127.0.0.1 and default auth no-auth-localhost;
 *  pass auth (and a non-loopback hostname) explicitly to expose it. */
export function serveApiV2(
  registry: Registry,
  opts: { port?: number; hostname?: string } & ApiOptions = {},
) {
  const Bun = (globalThis as any).Bun;
  if (!Bun) throw new Error("serveApiV2 requires Bun (or use createApiHandlerV2 with any fetch host)");
  return Bun.serve({
    port: opts.port ?? 4321,
    hostname: opts.hostname ?? "127.0.0.1",
    fetch: createApiHandlerV2(registry, opts),
  });
}
