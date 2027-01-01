# Host bindings the Rust server needs

Spec only (server track, 2027-01-01). Shapes read from DockFlow
`packages/server/src` read-only: `procedure.ts`, `auth.ts`, `db/index.ts`,
`db/rls-context.ts`, `db/workspace-schema.ts`, `index.ts`, `mcp/*`.
Anything not read there is marked **not verified**.

The generated axum routes (`generate.ts`) call one runtime entry point:

```rust
crate::runtime::dispatch(state, procedure_id, input: Value, headers: &HeaderMap)
    -> Result<Value, ApiError>
```

Everything below is what `dispatch` and the IR runtime must be given by
hand-written Rust host code. Procedure bodies themselves come from the IR
bundle; they call host bindings for DB, auth, fs, network and timers.

## 1. Request context (what every procedure body receives)

From `procedure.ts` `Context`:

```ts
interface Context {
  session: Session | null;   // better-auth session, see §2
  headers: Headers;          // raw request headers
  idempotencyKey?: string | null;  // Idempotency-Key header, HTTP surface only
  requestId?: string;        // x-request-id, validated or minted at boundary
}
```

Bodies destructure `{ ctx, input }` and use `ctx.session.user.id`,
`ctx.session.user.email`, `ctx.headers` (provider token lookups pass
headers through), `ctx.requestId`. The runtime must construct exactly
this shape as an IR value. MCP calls enter with the actor's session and
carry `_idempotencyKey` in the tool arguments instead of the header; a
key must never be claimed twice for one call.

## 2. Auth: better-auth sessions

- Library: `better-auth` + `@better-auth/passkey` + `twoFactor` plugin,
  Drizzle adapter over Postgres, schema in `db/auth-schema.ts`
  (`user`, `session`, `account`, `verification`, passkey/2FA tables).
- Session resolution today: `getAuth().api.getSession({ headers })` on
  every request (`index.ts`). `Session` is better-auth's inferred type:
  `{ session: { id, userId, token, expiresAt, ... }, user: { id, email,
  name, image, emailVerified, ... } }` (exact field set **not verified**
  against the installed better-auth version).
- Signed cookie cache is enabled (`session.cookieCache`, 5 min): most
  requests validate a signed cookie instead of hitting Postgres; the
  trade-off is up to 5 min revocation lag. The Rust server must either
  verify that signed cookie (signing scheme **not verified** — read
  better-auth's cookie-cache implementation before implementing) or
  look the session token up in the `session` table on every request
  (correct, slower, changes revocation semantics to immediate).
- Cookie attributes are config-driven (`cookieSameSite`, `cookieSecure`,
  httpOnly always) because cross-site remote clients need
  `SameSite=None; Secure`. CSRF origin checks live in `cors.ts`.
- Auth endpoints are a separate HTTP surface: `/api/auth/*` is handed to
  `getAuth().handler` in `index.ts` (2 MB body cap). It covers
  email/password (min length 8), GitHub/Google/Apple OAuth, passkey
  ceremonies, TOTP 2FA + backup codes, rate limits per endpoint
  (30/min global, 10/min sign-in/sign-up), sign-up guard (first account
  is machine owner; invite grants admit registration). None of this is
  in the procedure registry. Parity requires reimplementing or
  proxying this surface; password hash format compatibility with
  existing accounts is **not verified** and is a hard requirement if
  reimplemented.
- Provider access tokens: procedures call `providerAccessToken(headers,
  'google')` / `getAuth().api.listUserAccounts({ headers })` — the host
  must expose linked-account token retrieval (OAuth refresh included;
  refresh behaviour **not verified**).

## 3. Middleware semantics per auth class (registry `auth` field)

- `public` (publicProcedure): no session required. An
  `Idempotency-Key` header is refused by name (`BAD_REQUEST`) — keys
  claim a signed-in account's mutation. Two procedures use raw
  `t.procedure` (`workspaces.invitePreview`,
  `workspaces.claimInviteForSignup`); they have neither guard and are
  registered as public with a named T1 loss.
- `protected` (protectedProcedure): no session -> `UNAUTHORIZED`
  "Sign in required". Then, in order: Postgres error mapping
  (SQLSTATE + constraint name -> typed API error, `map-db-error.ts`);
  RLS context established from the verified session (§4); idempotency
  (§5).
- `host` (hostProcedure): protected plus `requireHostAccess(userId)`,
  read fresh from Postgres per call; failure is `FORBIDDEN` with a
  user-facing message. Terminal/files/git/database-write/ACP surfaces
  sit behind this. The registry has 256 host procedures; the MCP
  generator marks host mutations `gated`.

Error shape: bodies throw `TRPCError` with codes (`UNAUTHORIZED`,
`FORBIDDEN`, `BAD_REQUEST`, `CONFLICT`, `PAYLOAD_TOO_LARGE`,
`NOT_FOUND`, ...). `ApiError` must carry code + message (+ optional
cause) and the HTTP layer must map codes to statuses the way tRPC's
fetch adapter does today (exact mapping **not verified** here).

## 4. Database

- Postgres only. `DATABASE_URL` required for auth and protected
  procedures (`requireDb()`); `getDb()` returns null when unset and
  `health` reports `not-configured`. Three pools (`db/index.ts`):
  app pool (RLS-stamped), optional read replica
  (`DATABASE_REPLICA_URL`, read-your-writes falls back to primary),
  raw pool for the database panel (separate, unwrapped, bounded,
  must never inherit a request's RLS principal).
- RLS: every app/read-pool statement runs inside a transaction stamped
  transaction-locally via `set_config(..., true)` with GUCs
  `app.user_id`, `app.workspace_id`, `app.system_actor`,
  `app.share_token_hash` (constants in `db/workspace-schema.ts`).
  Context comes from the verified session or a system-actor job,
  never from request input; explicit `withWorkspace` /
  `withSystemActor` transactions override inside their transaction.
  The Rust pool must reproduce this exactly or tenant policies break.
- Query surface bodies use: Drizzle query builder
  (`db.select/insert/update/delete`, joins, `sql` templates,
  `db.transaction`, `db.execute`) over schema modules in `db/*-schema.ts`
  plus `db/schema.ts`, `db/workspace-schema.ts`, `db/auth-schema.ts`.
  For the IR runtime this is a host-binding family: either a
  Drizzle-shaped builder API in Rust over sqlx/tokio-postgres, or
  lowering of builder chains to SQL at conversion time. Which one is a
  runtime-track decision; the binding must cover transactions,
  `returning`, conflict targets, keyset pagination helpers and raw
  `sql` fragments, because bodies use all of them (**frequency not
  measured** in this track).
- Cache invalidation crosses instances via
  `pg_notify('dockflow_cache_invalidate', ...)`; the Rust server needs
  a LISTEN connection or in-process caches will go stale.
- Migrations live in `db/migrations/*.sql`; the Rust server runs
  against the same database, it does not own schema creation.

## 5. Idempotency

Every protected mutation accepts `Idempotency-Key`: first call executes
and stores the response, identical replay returns the stored response
without re-executing, key reuse for a different request is `CONFLICT`.
Claim scope is (personal workspace, actor, key, request hash of
path+input); store is DB-backed (`create-idempotency-store.ts`,
`db/idempotency-schema.ts`). Blank key and key-on-query are
`BAD_REQUEST`; some paths refuse keys by policy
(`idempotency-refusal-reason.ts`); host-access is re-checked before a
replay. MCP mutations carry `_idempotencyKey` (1–255 chars) claimed in
`mcp/call-tool.ts`, with secret-bearing paths refused there.

## 6. MCP surface

DockFlow already projects the whole router to MCP tools
(`mcp/build-tool-registry.ts`): name `dockflow_<path with . -> _>`,
`mcp.*` excluded, reserved `_confirm` on every tool and
`_idempotencyKey` on mutations, classification read/write/gated
(`mcp/classify-tool.ts`: destructive-name pattern + explicit gated path
list). `generateMcpTools` mirrors name/exclusion/reserved fields;
classification there is an approximation (host auth + destructive
pattern) and does not yet reproduce the explicit gated-path list —
named divergence, fix by porting `classify-tool.ts` verbatim as data.
Transport/auth for MCP (bearer tokens, scopes, workspace denial,
confirmation gate) lives in `mcp/http.ts`, `mcp/call-tool.ts`,
`mcp/mcp-actor.ts` and is host-binding work, not registry work.

## 7. HTTP surfaces outside the registry (parity, not conversion)

`index.ts` also serves: `/api/auth/*`, `/api/oauth/*` + well-known
OAuth metadata, collaboration/diagram/LSP WebSockets (session-gated,
host-gated for LSP), uploads/blob routes, MCP HTTP. The registry
conversion does not cover these; the Rust server needs each one
reimplemented or explicitly refused by name. Listing them here so
"server converted" is never claimed from the registry alone.
