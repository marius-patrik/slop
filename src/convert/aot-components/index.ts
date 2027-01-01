export { emitComponent, findComponentFn, moduleFile, modulePath,
  type EmittedComponent, type Wf1Ref } from "./component";
export { emitComponents, emitCrate, lossSummary,
  type EmitCrateOptions, type EmitCrateResult } from "./emit";
export { EmitCtx, emitExpr, emitStmt, emitStmts, emitPatternBind,
  rustIdent, rustStr, snake, pascal, patternNames,
  type EmitHooks } from "../aot/expr";
export { buildComponentResolver, structNameFor,
  type ComponentResolver, type ResolvedComponent } from "./resolve-components";
