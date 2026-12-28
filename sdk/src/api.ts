/**
 * HTTP API surface for a slop component instance.
 *
 * Routes:
 *   GET  /                { component, actions, links }
 *   GET  /state           state snapshot
 *   GET  /manifest        component definition (handlers stripped)
 *   GET  /view            view tree as JSON (VNode)
 *   POST /actions/:name   body { params: {...} } or bare params object
 *                         -> { result, state }
 * Errors: 400 validation/unknown action/action failure, 404 unknown route,
 * 405 wrong method — always JSON { error }. CORS is permissive.
 */
import {
  jsonSafe,
  manifestOf,
  stateOf,
  validateParams,
  type SurfaceInstance,
} from "./cli.ts";

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Max-Age": "86400",
};

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS, ...extra },
  });
}

function error(status: number, message: string, extra?: Record<string, string>): Response {
  return json({ error: message }, status, extra);
}

export function createApiHandler(
  instance: SurfaceInstance,
): (req: Request) => Promise<Response> {
  const actions = () => Object.keys(instance.def.actions ?? {});

  return async (req: Request): Promise<Response> => {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    let pathname: string;
    try {
      pathname = new URL(req.url).pathname;
    } catch {
      return error(400, "invalid URL");
    }
    if (pathname.length > 1 && pathname.endsWith("/")) pathname = pathname.slice(0, -1);

    const actionMatch = pathname.match(/^\/actions\/([^/]+)$/);
    const known =
      pathname === "/" ||
      pathname === "/state" ||
      pathname === "/manifest" ||
      pathname === "/view" ||
      actionMatch !== null;
    if (!known) return error(404, `unknown route ${pathname}`);

    if (actionMatch) {
      if (req.method !== "POST") {
        return error(405, `method ${req.method} not allowed on ${pathname}`, {
          Allow: "POST, OPTIONS",
        });
      }
      let action: string;
      try {
        action = decodeURIComponent(actionMatch[1]!);
      } catch {
        return error(400, "invalid action name encoding");
      }
      const def = instance.def.actions?.[action];
      if (!def) return error(400, `unknown action "${action}"`);

      const text = await req.text();
      let body: unknown = {};
      if (text.trim() !== "") {
        try {
          body = JSON.parse(text);
        } catch {
          return error(400, "request body must be valid JSON");
        }
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return error(400, "request body must be a JSON object of params");
      }
      const record = body as Record<string, unknown>;
      // { params: {...} } wrapper, unless other keys make it bare params
      // (an action may itself have a param literally named "params").
      const rawParams =
        Object.keys(record).length === 1 &&
        record.params !== null &&
        typeof record.params === "object" &&
        !Array.isArray(record.params)
          ? (record.params as Record<string, unknown>)
          : record;

      try {
        const params = validateParams(def.params, rawParams);
        const value = await instance.dispatch(action, params);
        return json({ result: jsonSafe(value) ?? null, state: stateOf(instance) });
      } catch (e) {
        return error(400, e instanceof Error ? e.message : String(e));
      }
    }

    if (req.method !== "GET") {
      return error(405, `method ${req.method} not allowed on ${pathname}`, {
        Allow: "GET, OPTIONS",
      });
    }
    switch (pathname) {
      case "/":
        return json({
          component: instance.def.name,
          actions: actions(),
          links: {
            state: "/state",
            manifest: "/manifest",
            view: "/view",
            actions: Object.fromEntries(
              actions().map((a) => [a, `/actions/${encodeURIComponent(a)}`]),
            ),
          },
        });
      case "/state":
        return json(stateOf(instance));
      case "/manifest":
        return json(manifestOf(instance));
      case "/view":
        return json(jsonSafe(instance.view()));
      default:
        return error(404, `unknown route ${pathname}`);
    }
  };
}
