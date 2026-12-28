// HTTP API mode of the v2 registry (fetch handler + Bun.serve wrapper).
//   GET  /                                        {surfaces, components, links}
//   GET  /manifest                                registry manifest
//   GET  /components/:name/state|view|manifest
//   POST /components/:name/actions/:action        body: bare input | {input:{...}}
//                                                 -> {component,action,result,state}
//   POST /components/:name/tests                  run definition tests
// /instances/:id/... is the multi-instance spelling of /components/:name/... (id wins, unambiguous name works).
// Auth (opts.auth): Bearer token, scopes = action effects + "read"; unset = trusted local.
// Errors: JSON {error:{code,message}} — same codes/messages as other
// modes. 400 validation/unknown_action, 404 unknown_component/route,
// 405 wrong method, 500 dispatch. CORS permissive; no auth (localhost).
import { renderHtml, renderText } from "../jsx-runtime.ts";
import { Registry, SurfaceError, asSurfaceError } from "./registry.ts";
import { authorize, bearerToken, type AuthConfig } from "./auth.ts";

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Max-Age": "86400",
};

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status, headers: { "Content-Type": "application/json", ...CORS, ...extra },
  });

function errorResponse(e: unknown): Response {
  const se = asSurfaceError(e);
  const status = se.code === "unknown_component" ? 404
    : se.code === "unauthorized" ? 401
    : se.code === "forbidden" || se.code === "capability" ? 403
    : se.code === "dispatch" ? 500 : 400;
  return json({ error: se.toJSON() }, status);
}

export interface ApiOpts { auth?: AuthConfig }
export function createApiHandlerV2(registry: Registry, opts: ApiOpts = {}): (req: Request) => Promise<Response> {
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

    const token = bearerToken(req.headers.get("authorization"));
    try {
      if (seg.length === 0) {
        if (req.method !== "GET") return methodNotAllowed("GET, OPTIONS");
        const instanceLinks = Object.fromEntries(registry.instances().map(({ id, component }) => {
          const base = id === component ? `/components/${encodeURIComponent(id)}` : `/instances/${encodeURIComponent(id)}`;
          return [id, {
            state: `${base}/state`,
            view: `${base}/view`,
            actions: Object.fromEntries(Object.keys(registry.def(id).actions)
              .map((a) => [a, `${base}/actions/${encodeURIComponent(a)}`])),
          }];
        }));
        return json({
          surfaces: ["cli", "mcp", "api", "tui"],
          components: registry.names(),
          instances: registry.instances(),
          links: { manifest: "/manifest", instances: instanceLinks, components: instanceLinks },
        });
      }
      if (seg.length === 1 && seg[0] === "manifest") {
        if (req.method !== "GET") return methodNotAllowed("GET, OPTIONS");
        authorize(opts.auth, token, ["read"], "GET /manifest");
        return json(registry.manifest());
      }
      if ((seg[0] === "components" || seg[0] === "instances") && seg.length >= 2) {
        const [, name, sub, extra] = seg as [string, string, string?, string?];
        registry.def(name); // unknown_component -> 404, shared message
        if (seg.length === 3 && (sub === "state" || sub === "view" || sub === "manifest")) {
          if (req.method !== "GET") return methodNotAllowed("GET, OPTIONS");
          authorize(opts.auth, token, ["read"], `GET /${seg[0]}/${name}/${sub}`);
          if (sub === "state") return json(registry.state(name));
          if (sub === "manifest")
            return json(registry.manifest().components.find((c) => c.id === registry.instance(name).id));
          const view = registry.instance(name).view();
          return json({ text: renderText(view), html: renderHtml(view) });
        }
        if (seg.length === 3 && sub === "tests") {
          if (req.method !== "POST") return methodNotAllowed("POST, OPTIONS");
          authorize(opts.auth, token, ["read"], `POST /${seg[0]}/${name}/tests`);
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
          const actionDef = registry.def(name).actions[extra!];
          // unknown action falls through to dispatch's shared error
          if (actionDef) authorize(opts.auth, token, actionDef.effects ?? [], `POST /${seg[0]}/${name}/actions/${extra}`);
          else authorize(opts.auth, token, ["read"], `POST /${seg[0]}/${name}/actions/${extra}`);
          return json(await registry.dispatch(name, extra!, input));
        }
      }
      return json({ error: { code: "usage", message: `unknown route ${pathname}` } }, 404);
    } catch (e) { return errorResponse(e); }
  };
}

/** Serve the API mode over real HTTP (Bun.serve). Port 0 = ephemeral. */
export function serveApiV2(registry: Registry, opts: { port?: number; hostname?: string; auth?: AuthConfig } = {}) {
  const Bun = (globalThis as any).Bun;
  if (!Bun) throw new Error("serveApiV2 requires Bun (or use createApiHandlerV2 with any fetch host)");
  return Bun.serve({
    port: opts.port ?? 4321,
    hostname: opts.hostname ?? "127.0.0.1",
    fetch: createApiHandlerV2(registry, { auth: opts.auth }),
  });
}
