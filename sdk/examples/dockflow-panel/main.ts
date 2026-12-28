// Headless proof: DockFlow ProblemsPanel (body byte-identical, only
// import specifiers rewritten to ./shims/*) compiles as TSX against
// the sdk v2 JSX runtime and renders/drives with fixture state.
//
//   bun sdk/examples/dockflow-panel/main.ts
//
// Exit 0 = all assertions pass. Prints HTML + text snapshots.
import { renderHtml, renderText, type VNode } from "../../src/v2/jsx-runtime.ts";
import { fixture, resetFixture, sampleData } from "./fixture.ts";
import { ProblemsPanel } from "./ProblemsPanel.tsx";
import { beginRender } from "./shims/react.ts";

let failures = 0;
function check(name: string, cond: boolean, detail = ""): void {
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!cond) failures++;
}
function render(): VNode {
  beginRender();
  return ProblemsPanel() as VNode;
}
function findAll(node: VNode | string, tag: string, out: VNode[] = []): VNode[] {
  if (typeof node === "string") return out;
  if (node.tag === tag) out.push(node);
  for (const c of node.children) findAll(c, tag, out);
  return out;
}

// 1. default render: both files, all 4 diagnostics, toolbar registered
resetFixture();
let tree = render();
let html = renderHtml(tree);
check("renders file groups", html.includes("ProblemsPanel.tsx") && html.includes("trpc.ts"));
check("renders all 4 diagnostics", findAll(tree, "button").length === 4, `${findAll(tree, "button").length} rows`);
check("severity icons + tailwind classes pass through", html.includes('data-icon="CircleAlert"') && html.includes("text-destructive") && html.includes("hover:bg-accent"));
check("toolbar contributions captured", fixture.toolbar?.id === "problems" && fixture.toolbar.contributions.status[0].label === "4 problems");

// 2. search action: drive the real onChange the panel wired up
const input = findAll(tree, "input")[0];
(input.props.onChange as (e: unknown) => void)({ target: { value: "never read" } });
tree = render();
check("search filters to 1 row", findAll(tree, "button").length === 1 && renderHtml(tree).includes("never read"));

// 3. severity filter action: via the toolbar submenu the panel registered
resetFixture();
render();
const filterMenu = fixture.toolbar!.contributions.actions[1].submenu;
filterMenu.find((m: any) => m.id === "problems.filter.error").onSelect();
tree = render();
check("severity=error filters to 1 row", findAll(tree, "button").length === 1 && renderHtml(tree).includes("Cannot find name"));

// 4. refresh action
fixture.toolbar!.contributions.actions[0].onSelect();
check("toolbar refresh refetches", fixture.query.refetchCount === 1);

// 5. select diagnostic: opens file + reveals line (1-based)
resetFixture();
tree = render();
(findAll(tree, "button")[0].props.onClick as () => void)();
check("click opens file at line", fixture.opened[0] === "src/panels/ProblemsPanel.tsx" && fixture.revealed[0]?.line === 42,
  JSON.stringify({ opened: fixture.opened, revealed: fixture.revealed }));

// 6. empty / loading / error / signed-out states
resetFixture({ total: 0, files: [] });
check("empty state", renderHtml(render()).includes("No problems detected."));
resetFixture(); fixture.query = { ...fixture.query, data: undefined, isPending: true };
check("loading state", renderHtml(render()).includes("Loading problems…"));
resetFixture(); fixture.query = { ...fixture.query, data: undefined, isError: true, error: new Error("LSP host down") };
tree = render();
check("error state", renderHtml(tree).includes("LSP host down"));
(findAll(tree, "button")[0].props.onClick as () => void)();
check("error retry refetches", fixture.query.refetchCount === 1);
resetFixture(); fixture.session = null;
check("signed-out state", renderHtml(render()).includes("Sign in required"));

// snapshot of the default fixture render (evidence, also in snapshot.txt)
resetFixture(sampleData);
tree = render();
console.log("\n--- renderText snapshot ---");
console.log(renderText(tree));
console.log("\n--- renderHtml snapshot ---");
console.log(renderHtml(tree));

if (failures > 0) { console.error(`\n${failures} FAILURES`); process.exit(1); }
console.log("\nall checks passed");
