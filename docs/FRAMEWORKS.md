# Framework/lib pairs

**317 base frameworks/libs, 3094 ordered pair mappings** (3411 registry
entries; was 276 / 2888, before that 232 / 2606). Counts are generated
by `frameworkPairCoverage()` and asserted in tests, not hand-maintained. Every pair rewrites
imports and renames aliases at import specifiers and use sites; anything
without a counterpart stays verbatim and is reported
`fw/alias-unmapped` T1. Alias-level only —
semantics (hooks vs signals vs runes, DI, ORM unit-of-work, loader
shapes, chart models) differ and every rename is a T1 entry for review,
never a proof of equivalence.

## How pairs are derived

Hand-written pairs (`definePair` in `src/frameworks.ts`) cover curated
specifics. On top of those, category concept tables declare each member
once — host language, import sources (primary first), and
concept → export name(s) (first = canonical target name, rest = source
synonyms) — and every ordered pair in the category is derived:

- import sources rewrite to the target's primary import (subpath
  imports like `next/link` or `$app/navigation` collapse to it; the
  `fw/import` T1 entry discloses it);
- a concept present on both sides becomes an alias rename (specifier,
  default alias, bare/member references, named types; identity entries
  declare same-name and stay silent);
- a concept present only on the source side has no alias: imported
  names are kept verbatim and reported unmapped T1;
- hand pairs merge over derived ones (hand wins), so curated behaviour
  (`res.json -> return`, chi method casing, `jest -> vi`) is preserved;
- a concept table that would map one source name to two targets throws
  at load time instead of silently picking one, as does one source name
  claimed by two concepts of the same member (alias-collision guard).

### Notes (T1/T2)

Each category carries per-concept notes, stored on every derived pair
and surfaced as `fw/note` T1 entries only for names the module actually
renamed or left unmapped. Note text is prefixed by severity:

- **T1** — bridged by rename, semantics differ, review required
  (lifecycle timing, middleware ordering, format tokens, error shapes);
- **T2** — no name-level equivalent, manual rewrite required (chart
  root models, ORM schema/migrations, cache models, route-tree
  definition, raw SQL, bundler config). The name is still kept verbatim
  and reported, so the report tier stays T1; the T2 prefix marks work
  a rename cannot do.

### Alias collisions

- Many-to-one collapse exercised in one module (`useState` + `useRef`
  both → `ref`) is reported `fw/alias-collision`; the import dedupe no
  longer drops a name silently. Synonyms in the table are fine until
  two are used together. An identity name plus another name renaming
  onto it (`auth` + `getServerSession` → `auth`) is a collapse too.
  `frameworkAliasCollisions()` lists every many-to-one target in the
  registry; `validateFrameworkRegistry()` returns invariant violations
  (empty when valid: endpoints exist, every pair import/alias/notes
  bearing, notes T1/T2-prefixed, category pairs all derived, no
  identity import rewrite, every alias/call/note name well-formed so
  it can actually match, and no name renamed one way as an alias and
  another as a call). A category table redefined or listing a member
  twice throws at load. `frameworkPairCoverage()` generates the
  base/pair/category accounting, including pairs derived by more
  than one category (counted once).
- Orphaned default alias: `import plt` / `import _` whose dotted uses
  renamed (`plt.plot -> LineChart`, `_.map -> map`) but whose binding
  has no alias entry is reported `fw/alias-unmapped` instead of keeping
  a dead import name silently.
- Generic bare names (`state`, `create`, `get`, `type`, `map`, `Model`,
  `Button`, …) rename wherever unbound; locally bound names are
  shadow-protected and reported, never guessed.

| Category | Members | Ordered pairs |
|---|---|---|
| frontend | react, vue, svelte, angular, solid, preact, qwik, lit, ember, mithril | 90 |
| meta | next, nuxt, sveltekit, remix, astro, gatsby, solidstart | 42 |
| backend | express, fastify, koa, hono, nestjs, fastapi, flask, django, gin, echo, fiber, chi, axum, actix, rocket, warp, rails, laravel, spring, aspnet, phoenix, starlette, tornado, slim, ktor, vapor | 650 |
| orm | prisma, drizzle, typeorm, sequelize, mongoose, knex, kysely, sqlalchemy, peewee, gorm, diesel, seaorm, hibernate, efcore, activerecord, ecto, eloquent, mikroorm, tortoise, djangoorm, objection, doctrine, sqlx, sqlmodel | 552 |
| testing | jest, vitest, mocha, pytest, unittest, rspec, junit, xunit, phpunit, exunit, cypress, playwright, ava, jasmine, chai, buntest, nodetest | 272 |
| e2e | cypress, playwright, puppeteer, testinglibrary | 12 |
| state | redux, zustand, mobx, pinia, vuex, ngrx, jotai, xstate, recoil, valtio, nanostores, effector, tanstackstore, preactsignals | 182 |
| css-utility | tailwind, unocss, windicss | 6 |
| css-preprocessor | sass, less, stylus (JS compile APIs; stylesheet syntax goes through the css/scss language presets) | 6 |
| build | vite, webpack, rollup, esbuild, parcel, turbopack, rspack | 42 |
| mobile | reactnative, flutter, swiftui, compose, ionic | 20 |
| http | axios, got, ky, superagent, requests, httpx, aiohttp, reqwest, faraday, guzzle | 90 |
| validation | zod, valibot, yup, joi, arktype, ajv, pydantic, marshmallow | 56 |
| dates | moment, dayjs, datefns, luxon, tempo | 20 |
| cli | click, typer, commander, yargs, argparse, cobra, clap, thor | 56 |
| charts | chartjs, echarts, recharts, d3, plotly, matplotlib, highcharts, apexcharts, victory, nivo, seaborn, altair | 132 |
| ui | mui, antd, chakra, mantine, radix, vuetify, elementplus, primereact | 56 |
| routing | reactrouter, tanstackrouter, vuerouter, wouter, angularrouter, svelterouter | 30 |
| forms | reacthookform, formik, veevalidate, tanstackform, finalform, angularforms, superforms | 42 |
| query | reactquery, swr, apollo, urql | 12 |
| utility | lodash, underscore, ramda, radash | 12 |
| data | numpy, pandas, polars, xarray | 12 |
| css-in-js | styledcomponents, emotion, stitches, pandacss | 12 |
| auth | nextauth, clerk, auth0, betterauth, supabase, firebase, passport, djangoauth, devise | 72 |
| i18n | i18next, reacti18next, vuei18n, nextintl, reactintl, lingui, sveltei18n | 42 |
| animation | framermotion, reactspring, gsap, animejs, motion, lottie | 30 |
| graphics | three, babylon, pixi, playcanvas, konva, fabric | 30 |
| maps | leaflet, maplibre, mapbox, openlayers, googlemaps, deckgl | 30 |
| realtime | socketio, ws, pusher, ably, signalr, sockjs, uwebsockets | 42 |
| queue | bullmq, bull, agenda, pgboss, beequeue, celery, rq, sidekiq | 56 |
| cache | ioredis, noderedis, upstash, keyv, cachemanager, memcached, djangocache, railscache | 56 |
| search | elasticsearch, opensearch, algolia, meilisearch, typesense, lunr, minisearch, fusejs | 56 |
| payments | stripe, paddle, razorpay, square, braintree, mollie | 30 |
| email | resend, sendgrid, mailgun, postmark, nodemailer, ses, djangoemail | 42 |
| logging | winston, pino, bunyan, log4js, loguru, structlog, zap, logrus | 56 |
| storage | s3, gcs, azureblob, minio, cloudinary, boto3 | 30 |
| sms | twilio, vonage, messagebird, plivo, telnyx, sns | 30 |
| analytics | posthog, mixpanel, amplitude, segment, rudderstack | 20 |
| errortracking | sentry, bugsnag, rollbar, airbrake, honeybadger | 20 |
| pdf | jspdf, pdfkit, pdfmake, reactpdf, weasyprint, reportlab | 30 |
| image | sharp, jimp, pillow, nodecanvas, gm | 20 |

Category pairs sum to 3096; cypress↔playwright is counted in both
testing and e2e, and every former hand pair outside the categories
(zod↔valibot, lodash↔underscore, axios/requests/httpx, polars↔pandas,
click↔typer, moment↔dayjs) now lives inside one, so the registry holds
exactly 3096 − 2 = 3094 pairs. Puppeteer is a browser driver, not a
test runner, so it pairs only in e2e — `jest->puppeteer` has no pair
preset and reports `fw/no-pair-preset` T1, as do cross-category pairs
like `express->vue` or `axios->vue`.

Megacook6 categories: logging (sink/format T2, fatal-exit semantics
flagged, loguru has no factory — preconfigured singleton), storage
(bucket/container + presign T2; azureblob SAS and cloudinary
delivery-URL get/presign deliberately unmapped, s3 put is a command
needing client.send), sms (sender/compliance T2, sns PublishCommand
shape, telnyx call unmapped), analytics (identity merge + consent
T2, posthog page unmapped), errortracking (grouping/source-maps/PII
T2), pdf (layout models T2, reactpdf page/text unmapped against
imperative writers, render bridges output generation only), image
(codec/EXIF T2, sharp() is open not factory, nodecanvas shares only
factory/open/buffer).

Megacook5 categories: realtime (self-hosted socket server vs hosted
pub/sub vs SignalR hubs T2; sockjs handlers are property assignments),
queue (broker/delivery/retry T2; bee-queue createJob does not enqueue
until save), cache (backend/eviction T2, TTL units flagged, pub/sub
only on redis clients), search (hosted vs in-memory, query DSL/ranking
T2; algolia names are the v4 surface, lunr index immutable so no
delete), payments (auth/capture/3-D Secure/idempotency/webhook
verification T2; paddle subscription creation and mollie webhook
signatures deliberately unmapped; square names are paymentsApi-era),
email (transport/template/domain-verification T2).

Megacook4 categories: auth (session models T2; passport middleware vs
hosted-IdP helpers are signposts, not equivalence), i18n (message
format T2), animation (declarative vs imperative vs WAAPI vs keyframe
playback T2), graphics (scene graph/renderer/material T2; konva/fabric
are 2D canvas), maps (basemap/style/projection T2; deck.gl is an
overlay, not a basemap). Deepened: routing (angularrouter,
svelterouter), state (effector, tanstackstore, preactsignals), forms
(finalform, angularforms, superforms), testing (chai, buntest,
nodetest), e2e (testinglibrary, query concept only), orm (objection,
doctrine, sqlx, sqlmodel), charts (victory, nivo, seaborn, altair).

Richer concept coverage (megacook3): lifecycle (`mount`/`unmount`/
`update`/`tick`, angular `OnInit`/`OnDestroy`, solid `onCleanup`),
hooks (`suspense`/`lazy`/`resource`, orm `hook`/`afterHook`), routing
(`router`/`group`/`scope`, meta `middleware`, client `link`/`params`/
`outlet`), middleware (`use`/`plug`/`install`, `cors`, `static`,
`errorHandler`, nest guards/interceptors/pipes, fastapi `Depends`).

Deliberate non-mappings (unmapped T1, never faked): preact hooks
(they live in `preact/hooks`, not core), nest/spring route decorators
against express-style routers, turbopack build/dev (no standalone
config API), ORM schema/query models beyond entrypoint/base/type/
relation/hook names, utility class names in markup, shadcn (copy-paste
source, not an importable library), chart data/option shapes, UI props
and theming, form validation timing, query cache keys/invalidation.

Known limits: receiver names are conventional (`app`/`r`/`e`/`c`/`ctx`/
`res`/`reply`/`session`/`chart`/`d`/`schema`/`parser`); a differently
named receiver does not rename. Some language presets lower member
names before alias mapping (e.g. Python `.get`), so dotted renames can
miss while the root/import rename still lands. Dotted targets cannot
rename import specifiers — the specifier is reported unmapped while use
sites rename. Chakra `dialog` maps the v2 `Modal` name (v3 uses
`Dialog.Root` compound components).

## Adding a member

Add one `M(name, lang, imports, concepts)` row to its category in
`src/frameworks.ts`; all ordered pairs against the category derive
automatically. `FRAMEWORK_GROUPS` exports the category membership.
Tests: `tests/frameworks.test.ts`, `tests/frameworks-megacook.test.ts`,
`tests/megacook3-frameworks.test.ts`, `tests/megacook4-frameworks.test.ts`,
`tests/megacook5-frameworks.test.ts`,
`tests/megacook6-frameworks.test.ts`.
