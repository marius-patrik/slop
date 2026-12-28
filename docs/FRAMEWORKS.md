# Framework/lib pairs

**101 base frameworks/libs, 1016 ordered pair mappings** (1117 registry
entries). Every pair rewrites imports and renames aliases at import
specifiers and use sites; anything without a counterpart stays verbatim
and is reported `fw/alias-unmapped` T1. Alias-level only — semantics
(hooks vs signals vs runes, DI, ORM unit-of-work, loader shapes) differ
and every rename is a T1 entry for review, never a proof of equivalence.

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
  at load time instead of silently picking one.

| Category | Members | Ordered pairs |
|---|---|---|
| frontend | react, vue, svelte, angular, solid, preact, qwik | 42 |
| meta | next, nuxt, sveltekit, remix, astro | 20 |
| backend | express, fastify, koa, hono, nestjs, fastapi, flask, django, gin, echo, fiber, chi, axum, actix, rocket, warp, rails, laravel, spring, aspnet, phoenix | 420 |
| orm | prisma, drizzle, typeorm, sequelize, mongoose, knex, kysely, sqlalchemy, peewee, gorm, diesel, seaorm, hibernate, efcore, activerecord, ecto, eloquent | 272 |
| testing | jest, vitest, mocha, pytest, unittest, rspec, junit, xunit, phpunit, exunit, cypress, playwright | 132 |
| e2e | cypress, playwright, puppeteer | 6 |
| state | redux, zustand, mobx, pinia, vuex, ngrx, jotai, xstate | 56 |
| css-utility | tailwind, unocss, windicss | 6 |
| css-preprocessor | sass, less, stylus (JS compile APIs; stylesheet syntax goes through the css/scss language presets) | 6 |
| build | vite, webpack, rollup, esbuild, parcel, turbopack | 30 |
| mobile | reactnative, flutter, swiftui, compose | 12 |

Category pairs total 1002 derived (cypress↔playwright in both testing
and e2e); the remaining 16 of the 1016 are hand pairs outside the
categories (zod↔valibot, lodash↔underscore, axios/requests/httpx,
polars↔pandas, click↔typer, moment↔dayjs). Puppeteer is a browser
driver, not a test runner, so it pairs only in e2e — `jest->puppeteer`
has no pair preset and reports `fw/no-pair-preset` T1, as do
cross-category pairs like `express->vue`.

Deliberate non-mappings (unmapped T1, never faked): preact hooks
(they live in `preact/hooks`, not core), nest/spring route decorators
against express-style routers, turbopack build/dev (no standalone
config API), ORM schema/query models beyond entrypoint/base/type/
relation names, utility class names in markup.

## Adding a member

Add one `M(name, lang, imports, concepts)` row to its category in
`src/frameworks.ts`; all ordered pairs against the category derive
automatically. `FRAMEWORK_GROUPS` exports the category membership.
Tests: `tests/frameworks.test.ts`, `tests/frameworks-megacook.test.ts`.
