import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// slop v2 views are declared as ViewNode IR data via el()
// (sdk/src/v2/view-ir.ts) — no JSX runtime. The React projection
// (src/renderer.ts) turns that IR tree into real React elements.
const port = Number(process.env.PORT ?? 5174);

export default defineConfig({
  base: "./",
  plugins: [react()],
  // fs.allow: the GUI imports the v2 core + Counter example from
  // sdk/src and sdk/examples, outside the gui root — dev 403s without it.
  server: { host: true, port, fs: { allow: [".."] } },
  preview: { host: true, port: Number(process.env.PREVIEW_PORT ?? 4174) },
  build: { outDir: "dist", sourcemap: true },
});
