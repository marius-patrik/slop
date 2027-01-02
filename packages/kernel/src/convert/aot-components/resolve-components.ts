// Child-component resolution: JSX tag -> emitted component id.
// Follows default exports, named re-exports (`export {X} from ...`),
// star re-exports / barrel files (`export * from ...`), import-then-export,
// local aliases/wrappers, namespace member tags (<Ns.Foo />) and same-file
// components. One resolver used by every emission path; a tag that does
// not resolve gets a named reason, never a guess.
import type { ComponentIndex, Module } from "../../ir";
import { pascal } from "../aot/expr";
import { resolveSpecifierToModule } from "../frontend/resolve";

export type ResolvedComponent = {
  id: string; module: string; name: string; structName: string;
};

/** Struct names that would shadow support::* / std types in emitted code
 * are renamed consistently at definition and instantiation sites. */
const STRUCT_COLLISIONS = new Set(["Box", "Value", "Node", "Kind", "Style",
  "Color", "Length", "Edges", "Handler", "Rc", "RefCell", "Vec", "String",
  "Option", "Result", "Some", "None", "Ok", "Err"]);
export function structNameFor(comp: { name: string; module: string }): string {
  const base = pascal(comp.name === "default"
    ? comp.module.split("/").pop()!.replace(/\..*$/, "") : comp.name);
  return STRUCT_COLLISIONS.has(base) ? `${base}Component` : base;
}

export type IconFactory = { glyph: string; factory: string };

/** A tag that is an alias chain ending at a host package member:
 *  const Select = SelectPrimitive.Root (from '@base-ui/react/select'). */
export type HostComponentRef = {
  source: string; imported: string; member: string;
};

export type ComponentResolver = {
  resolveTag(fromModule: Module, tag: string): ResolvedComponent | null;
  resolveExport(moduleId: string, exported: string): ResolvedComponent | null;
  /** Why a tag did not resolve, for the named loss message. */
  reason(fromModule: Module, tag: string): string;
  /** Non-component shapes that still render semantically. */
  classifyTag(fromModule: Module, tag: string):
    "icon-factory" | "dynamic" | "provider" | null;
  /** Alias chain to a host package member, if the tag is one. */
  hostComponent(fromModule: Module, tag: string): HostComponentRef | null;
  /** Animated-icon factory identity: canonical glyph + factory name. */
  iconFactory(fromModule: Module, tag: string): IconFactory | null;
};

export function buildComponentResolver(
  modules: Module[], components: ComponentIndex[],
  /** Canonical identity per component key (module#name): aliases of one
   * underlying function share id+struct; distinct collisions renamed. */
  canonical?: Map<string, { id: string; structName: string }>,
): ComponentResolver {
  const modulesById = new Map(modules.map((m) => [m.id, m]));
  const moduleIds = new Set(modulesById.keys());
  const compByKey = new Map<string, ComponentIndex>();
  for (const c of components) compByKey.set(`${c.module}#${c.name}`, c);
  const cache = new Map<string, ResolvedComponent | null>();

  const toResolved = (c: ComponentIndex): ResolvedComponent => {
    const canon = canonical?.get(`${c.module}#${c.name}`);
    return { id: canon?.id ?? c.id, module: c.module, name: c.name,
      structName: canon?.structName ?? structNameFor(c) };
  };

  function resolveLocal(moduleId: string, local: string,
      seen: Set<string>): ResolvedComponent | null {
    const key = `local:${moduleId}#${local}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const direct = compByKey.get(`${moduleId}#${local}`);
    if (direct) return toResolved(direct);
    const mod = modulesById.get(moduleId);
    if (!mod) return null;
    // Imported then used/exported under the local name.
    for (const imp of mod.imports) for (const b of imp.bindings) {
      if (b.local !== local || b.typeOnly) continue;
      if (!imp.resolved || b.imported === "*") return null;
      return resolveExportInner(imp.resolved, b.imported, seen);
    }
    // Local alias / wrapper / destructure: const X = Y, const X = memo(Y),
    // const { X } = ns, const X = ns.Y
    for (const s of mod.body) {
      if (s.k !== "var") continue;
      for (const d of s.decls) {
        if (d.pattern.k === "name" && d.pattern.name === local && d.init) {
          const hit = resolveInit(moduleId, d.init, seen);
          if (hit) return hit;
        }
        if (d.pattern.k === "object" && d.init) {
          for (const p of d.pattern.props) {
            if ("spread" in p) continue;
            const valName = p.value.k === "name" ? p.value.name : null;
            if (valName === local)
              return resolveInitMember(moduleId, d.init, p.key, seen);
          }
        }
      }
    }
    return null;
  }

  function resolveInit(moduleId: string, init: Module["body"][number] extends never ? never : any,
      seen: Set<string>): ResolvedComponent | null {
    if (!init || typeof init !== "object") return null;
    if (init.k === "name") return resolveLocal(moduleId, init.name, seen);
    if (init.k === "member")
      return resolveInitMember(moduleId, init.object, init.name, seen);
    if (init.k === "call")
      for (const a of init.args) {
        const hit = resolveInit(moduleId, a.expr, seen);
        if (hit) return hit;
      }
    return null;
  }

  function resolveInitMember(moduleId: string, object: any, member: string,
      seen: Set<string>): ResolvedComponent | null {
    if (object?.k === "name") {
      const mod = modulesById.get(moduleId);
      for (const imp of mod?.imports ?? []) for (const b of imp.bindings)
        if (b.local === object.name && imp.resolved)
          return resolveExportInner(imp.resolved, member, seen);
      // Local object literal: const Tabs = { Root: RootComp }
      for (const s of mod?.body ?? []) {
        if (s.k !== "var") continue;
        for (const d of s.decls)
          if (d.pattern.k === "name" && d.pattern.name === object.name
              && d.init?.k === "object")
            for (const p of d.init.props)
              if (!("spread" in p) && p.key === member)
                return resolveInit(moduleId, p.value, seen);
      }
    }
    return null;
  }

  function resolveExportInner(moduleId: string, exported: string,
      seen: Set<string>): ResolvedComponent | null {
    const key = `export:${moduleId}#${exported}`;
    if (seen.has(key)) return null;
    seen.add(key);
    if (!modulesById.has(moduleId)) {
      const norm = resolveSpecifierToModule(moduleId, moduleId, moduleIds);
      if (norm && norm !== moduleId)
        return resolveExportInner(norm, exported, seen);
    }
    const mod = modulesById.get(moduleId);
    if (!mod) {
      // Target module not in emission set; a component index entry may
      // still exist (proof subsets) — only trust it if indexed.
      const c = compByKey.get(`${moduleId}#${exported}`);
      return c ? toResolved(c) : null;
    }
    for (const e of mod.exports) {
      if (e.exported !== exported || e.local === "*") continue;
      if (e.from) {
        const target = resolveSpecifierToModule(e.from, moduleId, moduleIds);
        if (target) {
          const hit = resolveExportInner(target, e.local, seen);
          if (hit) return hit;
        }
        continue;
      }
      const hit = resolveLocal(moduleId, e.local, seen);
      if (hit) return hit;
    }
    // Star re-exports (barrels): export * from "..." — never default.
    if (exported !== "default") {
      for (const e of mod.exports) {
        if (e.local !== "*" || e.exported !== "*" || !e.from) continue;
        const target = resolveSpecifierToModule(e.from, moduleId, moduleIds);
        if (!target) continue;
        const hit = resolveExportInner(target, exported, seen);
        if (hit) return hit;
      }
    }
    // Fallback: component defined in the module under that name (exports
    // list incomplete in older bundles / anonymous default).
    const direct = compByKey.get(`${moduleId}#${exported}`);
    if (direct) return toResolved(direct);
    return null;
  }

  function resolveTag(fromModule: Module, tag: string): ResolvedComponent | null {
    const cacheKey = `tag:${fromModule.id}#${tag}`;
    if (cache.has(cacheKey)) return cache.get(cacheKey)!;
    let hit: ResolvedComponent | null = null;
    const dot = tag.indexOf(".");
    if (dot > 0) {
      const root = tag.slice(0, dot), rest = tag.slice(dot + 1);
      const imp = fromModule.imports.find((i) =>
        i.bindings.some((b) => b.local === root && !b.typeOnly));
      if (imp?.resolved)
        hit = resolveExportInner(imp.resolved, rest, new Set())
          ?? resolveExportInner(imp.resolved, rest.split(".").pop()!, new Set());
      if (!hit) hit = resolveInitMember(fromModule.id,
        { k: "name", name: root }, rest, new Set());
    } else {
      const imp = fromModule.imports.find((i) =>
        i.bindings.some((b) => b.local === tag && !b.typeOnly));
      if (imp) {
        const binding = imp.bindings.find((b) => b.local === tag)!;
        if (imp.resolved && binding.imported !== "*")
          hit = resolveExportInner(imp.resolved, binding.imported, new Set());
      } else {
        hit = resolveLocal(fromModule.id, tag, new Set());
      }
    }
    cache.set(cacheKey, hit);
    return hit;
  }

  function reason(fromModule: Module, tag: string): string {
    const root = tag.split(".")[0]!;
    const imp = fromModule.imports.find((i) =>
      i.bindings.some((b) => b.local === root && !b.typeOnly));
    if (!imp) return `<${tag}> is not imported and no same-file component ` +
      `named ${root} is indexed in ${fromModule.id}`;
    if (!imp.resolved)
      return `<${tag}> comes from ${imp.kind} package '${imp.source}'; ` +
        `host component, no emitted Rust component exists`;
    const binding = imp.bindings.find((b) => b.local === root)!;
    const target = modulesById.get(imp.resolved);
    const isClass = target?.body.some((st) =>
      st.k === "classDecl" && st.name === binding.imported);
    if (isClass)
      return `<${tag}> is a class component in ${imp.resolved}; ` +
        `class components are not emitted yet`;
    const declared = target?.body.some((st) =>
      (st.k === "fnDecl" && st.name === binding.imported) ||
      (st.k === "var" && st.decls.some((d) =>
        d.pattern.k === "name" && d.pattern.name === binding.imported)));
    return `<${tag}> imports '${binding.imported}' from ${imp.resolved} ` +
      `(via '${imp.source}') but ${declared
        ? "that export is not an indexed component (factory/provider/value)"
        : "no component with that export was found following " +
          "default/named/star re-exports"}`;
  }

  function findExportDecl(moduleId: string, exported: string,
      seen: Set<string>): { module: string; local: string; init: any } | null {
    const key = `decl:${moduleId}#${exported}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const mod = modulesById.get(moduleId);
    if (!mod) return null;
    for (const e of mod.exports) {
      if (e.exported !== exported || e.local === "*") continue;
      if (e.from) {
        const t = resolveSpecifierToModule(e.from, moduleId, moduleIds);
        if (t) { const hit = findExportDecl(t, e.local, seen); if (hit) return hit; }
        continue;
      }
      for (const st of mod.body)
        if (st.k === "var") for (const d of st.decls)
          if (d.pattern.k === "name" && d.pattern.name === e.local)
            return { module: moduleId, local: e.local, init: d.init };
      return { module: moduleId, local: e.local, init: null };
    }
    if (exported !== "default")
      for (const e of mod.exports)
        if (e.local === "*" && e.exported === "*" && e.from) {
          const t = resolveSpecifierToModule(e.from, moduleId, moduleIds);
          if (t) { const hit = findExportDecl(t, exported, seen); if (hit) return hit; }
        }
    return null;
  }

  function iconFactory(fromModule: Module, tag: string): IconFactory | null {
    const root = tag.split(".")[0]!;
    const imp = fromModule.imports.find((i) =>
      i.bindings.some((b) => b.local === root && !b.typeOnly));
    let init: any = null;
    let exported = root;
    if (imp?.resolved) {
      const binding = imp.bindings.find((b) => b.local === root)!;
      exported = binding.imported === "*" && tag.includes(".")
        ? tag.split(".").slice(1).join(".") : binding.imported;
      init = findExportDecl(imp.resolved, exported, new Set())?.init;
    } else if (!imp) {
      for (const st of fromModule.body)
        if (st.k === "var") for (const d of st.decls)
          if (d.pattern.k === "name" && d.pattern.name === root)
            init = d.init;
    }
    // Object of factories: const Icons = { search: animatedIcon(...) }
    // used as <Icons.search />.
    if (init?.k === "object" && tag.includes(".")) {
      const member = tag.split(".").slice(1).join(".");
      for (const prop of init.props)
        if (!("spread" in prop) && prop.key === member)
          init = prop.value;
    }
    if (init?.k !== "call") return null;
    const callee = init.callee.k === "name" ? init.callee.name
      : init.callee.k === "member" ? init.callee.name : "";
    if (!/icon/i.test(callee)) return null;
    // lazyAnimatedIcon('ArrowDown', StaticArrowDown, 'ArrowDown') /
    // animatedIcon(RawIcon, 'ArrowDown'): string literal names the glyph.
    const lits = init.args.map((a: any) => a.expr)
      .filter((a: any) => a?.k === "lit" && typeof a.value === "string")
      .map((a: any) => a.value as string);
    return { glyph: lits[0] ?? (tag.includes(".")
      ? tag.split(".").pop()! : exported), factory: callee };
  }

  function classifyTag(fromModule: Module, tag: string):
      "icon-factory" | "dynamic" | "provider" | null {
    if (iconFactory(fromModule, tag)) return "icon-factory";
    const root = tag.split(".")[0]!;
    const imp = fromModule.imports.find((i) =>
      i.bindings.some((b) => b.local === root && !b.typeOnly));
    if (imp) {
      if (isFactoryProvider(fromModule, tag)) return "provider";
      // Imported lazy component: export const X = lazy(factory) is
      // a dynamic component value (host lazy), not a missing
      // emission — pending under Suspense until the factory settles.
      if (imp.resolved && !tag.includes(".")) {
        const binding = imp.bindings.find((b) => b.local === root)!;
        const init = findExportDecl(imp.resolved, binding.imported,
          new Set())?.init;
        const callee = init?.k === "call"
          ? init.callee.k === "name" ? init.callee.name
            : init.callee.k === "member" ? init.callee.name : ""
          : "";
        if (callee === "lazy") return "dynamic";
      }
      return null;
    }
    if (isFactoryProvider(fromModule, tag)) return "provider";
    // Local variable holding a component value: const Icon = MAP[id],
    // <action.icon /> — dynamic dispatch, not a missing emission.
    if (tag.includes(".")) return "dynamic";
    for (const st of fromModule.body)
      if (st.k === "var") for (const d of st.decls)
        if (d.pattern.k === "name" && d.pattern.name === tag && d.init
            && d.init.k !== "fn") return "dynamic";
    // Not imported and not a same-file component: the tag is a component
    // value from props or a local assignment (const Icon = MAP[id]).
    // That is dynamic dispatch, not a missing emission.
    return "dynamic";
  }

  function hostComponent(fromModule: Module, tag: string):
      HostComponentRef | null {
    // Follow local aliases: const X = Y, const X = Y.Member,
    // const X = memo(Y) until an imported host binding is reached.
    const follow = (moduleId: string, local: string,
        memberSuffix: string, seen: Set<string>): HostComponentRef | null => {
      const key = `${moduleId}#${local}`;
      if (seen.has(key)) return null;
      seen.add(key);
      const mod = modulesById.get(moduleId);
      if (!mod) return null;
      for (const imp of mod.imports) for (const b of imp.bindings) {
        if (b.local !== local || b.typeOnly) continue;
        if (imp.resolved) {
          // Alias into another local module: follow its export decl.
          const decl = findExportDecl(imp.resolved, b.imported, new Set());
          if (decl?.init)
            return followInit(decl.module, decl.init, memberSuffix, seen);
          return null;
        }
        const member = memberSuffix
          ? (b.imported === "default" || b.imported === "*"
            ? memberSuffix : `${b.imported}.${memberSuffix}`)
          : b.imported;
        return { source: imp.source, imported: member,
          member: member.split(".").pop()! };
      }
      for (const st of mod.body) {
        if (st.k !== "var") continue;
        for (const d of st.decls)
          if (d.pattern.k === "name" && d.pattern.name === local && d.init)
            return followInit(moduleId, d.init, memberSuffix, seen);
      }
      return null;
    };
    const followInit = (moduleId: string, init: any,
        memberSuffix: string, seen: Set<string>): HostComponentRef | null => {
      if (!init || typeof init !== "object") return null;
      if (init.k === "name")
        return follow(moduleId, init.name, memberSuffix, seen);
      if (init.k === "member" && init.object?.k === "name")
        return follow(moduleId, init.object.name,
          memberSuffix ? `${init.name}.${memberSuffix}` : init.name, seen);
      if (init.k === "call")
        for (const a of init.args) {
          const hit = followInit(moduleId, a.expr, memberSuffix, seen);
          if (hit) return hit;
        }
      return null;
    };
    const dot = tag.indexOf(".");
    const root = dot > 0 ? tag.slice(0, dot) : tag;
    const suffix = dot > 0 ? tag.slice(dot + 1) : "";
    return follow(fromModule.id, root, suffix, new Set());
  }

  function isFactoryProvider(fromModule: Module, tag: string): boolean {
    // const { TRPCProvider } = createTRPCContext() and friends: a
    // destructured factory result named *Provider is a context
    // provider (renders children, value in props).
    if (!/(^|\.)[A-Z][\w]*Provider$/.test(tag) || tag.includes("."))
      return false;
    const checkDecls = (mod: Module | undefined, local: string) => {
      for (const st of mod?.body ?? []) {
        if (st.k !== "var") continue;
        for (const d of st.decls) {
          if (d.pattern.k === "object" && d.init?.k === "call")
            for (const prop of d.pattern.props)
              if (!("spread" in prop) && prop.value.k === "name"
                  && prop.value.name === local)
                return true;
          if (d.pattern.k === "name" && d.pattern.name === local
              && d.init?.k === "call")
            return true;
        }
      }
      return false;
    };
    if (checkDecls(fromModule, tag)) return true;
    const imp = fromModule.imports.find((i) =>
      i.bindings.some((b) => b.local === tag && !b.typeOnly));
    if (imp?.resolved) {
      const binding = imp.bindings.find((b) => b.local === tag)!;
      const decl = findExportDecl(imp.resolved, binding.imported, new Set());
      if (decl) return checkDecls(modulesById.get(decl.module), decl.local);
      // Star re-export chain: search target module body directly.
      return checkDecls(modulesById.get(imp.resolved), binding.imported);
    }
    return false;
  }

  return {
    resolveTag,
    hostComponent,
    classifyTag,
    iconFactory,
    resolveExport: (moduleId, exported) =>
      resolveExportInner(moduleId, exported, new Set()),
    reason,
  };
}
