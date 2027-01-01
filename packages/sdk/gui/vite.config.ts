import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { transformSync } from "esbuild";

/**
 * slop v2 views are authored in TSX but compile to renderer-neutral
 * VNodes via packages/sdk/src/v2/jsx-runtime — NOT React elements. The React
 * renderer (src/renderer.ts) then turns that VNode tree into real
 * React elements. If plugin-react/babel got to Counter.tsx first, its
 * JSX would become react/jsx-runtime calls and the view contract
 * (VNode) would silently break in the browser while bun tests (which
 * honour the @jsxImportSource pragma) stayed green. So transform the
 * v2 example views first, explicitly, with the v2 jsxImportSource.
 */
function slopVNodeJsx(): Plugin {
  return {
    name: "slop-vnode-jsx",
    enforce: "pre",
    transform(code, id) {
      const path = id.split("?")[0] ?? id;
      if (!/examples\/counter-v2\/[^/]+\.tsx$/.test(path)) return null;
      const out = transformSync(code, {
        loader: "tsx",
        jsx: "automatic",
        // Relative to Counter.tsx: sdk/examples/counter-v2 -> packages/sdk/src/v2.
        // esbuild appends /jsx-runtime to this.
        jsxImportSource: "../../src/v2",
        sourcemap: true,
        sourcefile: path,
      });
      return { code: out.code, map: out.map };
    },
  };
}

const port = Number(process.env.PORT ?? 5174);

export default defineConfig({
  base: "./",
  plugins: [slopVNodeJsx(), react()],
  // fs.allow: the GUI imports the v2 core + Counter example from
  // packages/sdk/src and packages/sdk/examples, outside the gui root — dev 403s without it.
  server: { host: true, port, fs: { allow: [".."] } },
  preview: { host: true, port: Number(process.env.PREVIEW_PORT ?? 4174) },
  build: { outDir: "dist", sourcemap: true },
});
