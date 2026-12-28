// Built-in presets live at the bottom of frameworks.ts (avoids import cycles):
// 364 base frameworks/libs in 48 category concept tables (frontend, meta,
// backend, orm, testing, e2e, state, css-utility, css-preprocessor, build,
// mobile, http, validation, dates, cli, charts, ui, routing, forms, query,
// utility, data, css-in-js, auth, i18n, animation, graphics, maps,
// realtime, queue, cache, search, payments, email, logging, storage,
// sms, analytics, errortracking, pdf, image, templating, llm, vectordb,
// messaging, editor, spreadsheet, hashing)
// deriving 3370 ordered pair mappings (frameworkPairCoverage()
// generates the accounting), plus
// hand-written pairs merged over the derived ones. See docs/FRAMEWORKS.md.
// Add custom ones anywhere: defineFramework({...});
// definePair("a","b",{calls},{imports},{aliases},{notes});
export {};
