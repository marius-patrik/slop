// Built-in presets live at the bottom of frameworks.ts (avoids import cycles):
// 232 base frameworks/libs in 28 category concept tables (frontend, meta,
// backend, orm, testing, e2e, state, css-utility, css-preprocessor, build,
// mobile, http, validation, dates, cli, charts, ui, routing, forms, query,
// utility, data, css-in-js, auth, i18n, animation, graphics, maps)
// deriving 2606 ordered pair mappings, plus
// hand-written pairs merged over the derived ones. See docs/FRAMEWORKS.md.
// Add custom ones anywhere: defineFramework({...});
// definePair("a","b",{calls},{imports},{aliases},{notes});
export {};
