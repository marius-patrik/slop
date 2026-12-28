# Framework/lib pairs

**498 base frameworks/libs, 4552 ordered pair mappings** (5050 registry
entries; was 434 / 4156, before that 317 / 3094). Counts are generated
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
| frontend | react, vue, svelte, angular, solid, preact, qwik, lit, ember, mithril, inferno, stencil | 132 |
| meta | next, nuxt, sveltekit, remix, astro, gatsby, solidstart | 42 |
| backend | express, fastify, koa, hono, nestjs, fastapi, flask, django, gin, echo, fiber, chi, axum, actix, rocket, warp, rails, laravel, spring, aspnet, phoenix, starlette, tornado, slim, ktor, vapor, litestar, sanic, sinatra, symfony | 870 |
| orm | prisma, drizzle, typeorm, sequelize, mongoose, knex, kysely, sqlalchemy, peewee, gorm, diesel, seaorm, hibernate, efcore, activerecord, ecto, eloquent, mikroorm, tortoise, djangoorm, objection, doctrine, sqlx, sqlmodel, bookshelf, ponyorm | 650 |
| testing | jest, vitest, mocha, pytest, unittest, rspec, junit, xunit, phpunit, exunit, cypress, playwright, ava, jasmine, chai, buntest, nodetest | 272 |
| e2e | cypress, playwright, puppeteer, webdriverio, testcafe, testinglibrary | 30 |
| state | redux, zustand, mobx, pinia, vuex, ngrx, jotai, xstate, recoil, valtio, nanostores, effector, tanstackstore, preactsignals | 182 |
| css-utility | tailwind, unocss, windicss | 6 |
| css-preprocessor | sass, less, stylus, postcss, lightningcss | 20 |
| build | vite, webpack, rollup, esbuild, parcel, turbopack, rspack, rolldown, farm, tsup | 90 |
| mobile | reactnative, flutter, swiftui, compose, ionic, nativescript, capacitor | 42 |
| http | axios, got, ky, superagent, requests, httpx, aiohttp, reqwest, faraday, guzzle | 90 |
| validation | zod, valibot, yup, joi, arktype, ajv, pydantic, marshmallow, superstruct, classvalidator, typia | 110 |
| dates | moment, dayjs, datefns, luxon, tempo, spacetime, jsjoda, chrono | 56 |
| cli | click, typer, commander, yargs, argparse, cobra, clap, thor | 56 |
| charts | chartjs, echarts, recharts, d3, plotly, matplotlib, highcharts, apexcharts, victory, nivo, seaborn, altair | 132 |
| ui | mui, antd, chakra, mantine, radix, vuetify, elementplus, primereact | 56 |
| routing | reactrouter, tanstackrouter, vuerouter, wouter, angularrouter, svelterouter | 30 |
| forms | reacthookform, formik, veevalidate, tanstackform, finalform, angularforms, superforms | 42 |
| query | reactquery, swr, apollo, urql, vuequery, sveltequery, relay | 42 |
| utility | lodash, underscore, ramda, radash, estoolkit, remeda | 30 |
| data | numpy, pandas, polars, danfojs, arquero, xarray | 30 |
| css-in-js | styledcomponents, emotion, stitches, vanillaextract, linaria, pandacss | 30 |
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
| analytics | posthog, mixpanel, amplitude, segment, plausible, fathom, rudderstack | 42 |
| errortracking | sentry, bugsnag, rollbar, airbrake, appsignal, newrelic, honeybadger | 42 |
| pdf | jspdf, pdfkit, pdfmake, reactpdf, weasyprint, reportlab | 30 |
| image | sharp, jimp, pillow, nodecanvas, skimage, opencv, gm | 42 |
| templating | ejs, pug, handlebars, nunjucks, mustache, jinja2, twig, erb, liquidjs | 72 |
| llm | openai, anthropic, vercelai, langchain, llamaindex, ollama, cohere | 42 |
| vectordb | pinecone, weaviate, qdrant, chroma, milvus, lancedb | 30 |
| messaging | kafkajs, amqplib, nats, zeromq, pulsar, mqtt | 30 |
| editor | codemirror, monaco, tiptap, quill, lexical, slate, prosemirror | 42 |
| spreadsheet | exceljs, sheetjs, openpyxl, excelize, poi, phpspreadsheet | 30 |
| hashing | bcrypt, bcryptjs, argon2, passlib, hashlib, libsodium | 30 |
| markdown | marked, markdownit, remark, micromark, showdown, pythonmarkdown | 30 |
| idgen | uuid, nanoid, ulid, cuid2, ksuid, shortuuid | 30 |
| jwt | jsonwebtoken, jose, pyjwt, golangjwt, jjwt, firebasejwt | 30 |
| featureflags | launchdarkly, growthbook, unleash, openfeature, splitio, configcat | 30 |
| terminalui | ink, blessed, textual, bubbletea, ratatui, tview | 30 |
| ml | scikitlearn, pytorch, tensorflow, keras, xgboost, lightgbm | 30 |
| cron | nodecron, croner, apscheduler, quartz, robfigcron, schedulepy | 30 |
| csv | papaparse, csvparse, fastcsv, d3dsv, pycsv, encodingcsv | 30 |
| graphql | graphqljs, apolloserver, yogagraphql, mercurius, strawberry, ariadne | 30 |
| dbdriver | pg, mysql2, bettersqlite3, mongodb, psycopg, rusqlite | 30 |
| mocking | sinon, msw, nock, unittestmock, mockito, gomock | 30 |
| di | inversify, tsyringe, awilix, dependencyinjector, guice, phpdi | 30 |
| rpc | trpc, orpc, tsrest, grpcjs, connectrpc, grpcio | 30 |
| serialization | protobufjs, msgpack, avrojs, cborx, flatbuffers, bson | 30 |
| compression | pako, fflate, lzstring, nodezlib, zlibpy, flate2 | 30 |
| decimal | decimaljs, bignumberjs, bigjs, dinero, currencyjs, pydecimal | 30 |

Category pairs sum to 4554; cypress↔playwright is counted in both
testing and e2e, and every former hand pair outside the categories
(zod↔valibot, lodash↔underscore, axios/requests/httpx, polars↔pandas,
click↔typer, moment↔dayjs) now lives inside one, so the registry holds
exactly 4554 − 2 = 4552 pairs. Puppeteer is a browser driver, not a
test runner, so it pairs only in e2e — `jest->puppeteer` has no pair
preset and reports `fw/no-pair-preset` T1, as do cross-category pairs
like `express->vue` or `axios->vue`.

Megacook9 categories: graphql (schema-first vs code-first vs server
framework T2, buildSchema unmapped against apollo), dbdriver (wire
protocol/parameter binding/pooling T2, mongodb find/insert unmapped
against SQL drivers), mocking (function doubles vs module vs HTTP
interception T2, sinon stub unmapped against msw), di (registration/
scope models T2), rpc (transport/schema/codegen T2, ts-rest is
contract-first REST), serialization (wire formats mutually unreadable,
identity encode is same spelling not compatibility), compression
(gzip/zlib/deflate/LZ formats not interchangeable by rename), decimal
(arbitrary-precision vs money-in-minor-units T2 at entry, identity
Decimal is same spelling only). Deepened: e2e (webdriverio,
testcafe), css-preprocessor (postcss plugin pipeline, lightningcss),
mobile (nativescript, capacitor bridge — no widget names), data
(danfojs, arquero), css-in-js (vanillaextract, linaria), analytics
(plausible, fathom), errortracking (appsignal, newrelic), image
(skimage, opencv — BGR/dtype not bridged by rename). New members add
no many-to-one source collapse; +13 collision-inventory entries are
pre-existing synonyms landing on new targets (665 total then; 715 after the idiom deepening below).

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

Idiom deepening (2026-12-28, frontend + backend concept tables only;
base/pairs/categories unchanged at 498/4552/64): alias entries
22987 -> 30100, note entries 32360 -> 65624, call renames 60 -> 58
(express->axum `app.get` now aliases to the axum routing fn `get`
instead of a hand call rename to `Router.route`; the path argument
still has no rename-only home). Real API idioms, not just entrypoints:
react `createPortal`/`useOptimistic`/`useActionState`/`cache`/`use`,
vue `defineModel`/`defineSlots`/`defineExpose`/`useTemplateRef`/
`Teleport`/`KeepAlive`/`onErrorCaptured`, svelte runes as written
(`$state`/`$derived`/`$effect`/`$props`/`$bindable` now rename, plus
`$derived.by`/`$effect.root`/`$state.snapshot` T2 gaps), angular
`model`/`InjectionToken`/`DestroyRef`/`ErrorHandler`/
`bootstrapApplication`, solid `Portal`/`children`/`createUniqueId`;
backend request/response idioms (`req.params`/`request.params`/
`ctx.params`/`c.req.param`/`c.Param`/`c.Params`/`chi.URLParam`,
query/body/headers, `res.status`/`reply.code`/`c.status`/`put_status`,
cookie/session/flash with security-review notes), binding decorators
and extractors (nest `Param`/`Body`/`Query`/`Headers` <-> spring
`PathVariable`/`RequestBody`/`RequestParam`/`RequestHeader` <->
fastapi `Path`/`Query`/`Body`/`Header`/`Cookie`/`Form`/`UploadFile`
<-> axum/actix `Path`/`Query`/`State`/`Data`), guards
(`UseGuards` <-> `PreAuthorize` <-> `login_required`, T2), HTTP errors
(`HTTPException`/`Http404`/`abort`/`NotFoundException`/`NewError`),
`url_for`/`reverse`/`route`, template render, logger middleware
(`middleware.Logger` -> `gin.Logger`). Every shared frontend/backend
concept now carries a named T1/T2 note, as do core unique gaps
(`useOptimistic`, `KeepAlive`, `defineOptions`, `$effect.root`,
`ChangeDetectionStrategy`, `server$`, guards, sessions, CSRF, DI,
transactions): a renamed or unmapped name surfaces its note, never a
silent equivalence. Honest gaps stay unmapped: preact/inferno hooks
(subpath packages, identity rename would hide the import move),
`get_object_or_404` against flask, `UploadFile` against django,
`NotFoundException` against spring, `Show`/`createResource` against
react. Subpath-collapse import decls landing on one target source now
merge (names unioned) instead of emitting a duplicate import;
conflicting default aliases stay separate. A duplicate concept key in
a member table collapses silently in JS, so
`tests/frameworks-idioms-1228.test.ts` checks the table source.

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
`tests/megacook6-frameworks.test.ts`,
`tests/megacook7-frameworks.test.ts`, `tests/megacook8-frameworks.test.ts`,
`tests/megacook9-frameworks.test.ts`,
`tests/frameworks-idioms-1228.test.ts`.
