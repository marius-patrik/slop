// Built-in presets live at the bottom of frameworks.ts (avoids import cycles):
// 498 base frameworks/libs in 64 category concept tables (frontend, meta,
// backend, orm, testing, e2e, state, css-utility, css-preprocessor, build,
// mobile, http, validation, dates, cli, charts, ui, routing, forms, query,
// utility, data, css-in-js, auth, i18n, animation, graphics, maps,
// realtime, queue, cache, search, payments, email, logging, storage,
// sms, analytics, errortracking, pdf, image, templating, llm, vectordb,
// messaging, editor, spreadsheet, hashing, markdown, idgen, jwt,
// featureflags, terminalui, ml, cron, csv, graphql, dbdriver, mocking,
// di, rpc, serialization, compression, decimal)
// deriving 4552 ordered pair mappings (frameworkPairCoverage()
// generates the accounting), plus
// hand-written pairs merged over the derived ones. See docs/FRAMEWORKS.md.
// Concept honesty: an identity alias is same spelling in the target,
// not T0 equivalence; a shared concept is a T1 rename for review; a
// concept only the source has stays verbatim, reported unmapped with
// its T2 note. validateFrameworkRegistry() checks the accounting and
// alias-collision invariants; frameworkAliasCollisions() inventories
// deliberate many-to-one synonym collapses.
// Add custom ones anywhere: defineFramework({...});
// definePair("a","b",{calls},{imports},{aliases},{notes});
export {};
