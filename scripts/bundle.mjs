import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "dist");
fs.mkdirSync(outDir, { recursive: true });

const cjsRequireBanner = [
  'import { createRequire as __detiCreateRequire } from "node:module";',
  'const require = __detiCreateRequire(import.meta.url);',
  'const __detiRequire = require;',
].join("\n");

// Resolve playwright-core via createRequire so Deti's NODE_PATH (bundled playwright-core)
// works seamlessly even when the plugin runs from <dataDir>/plugins/<id>/versions/<ver> without node_modules.
const playwrightNodePathPlugin = {
  name: "deti-playwright-node-path",
  setup(build) {
    build.onResolve({ filter: /^playwright-core$/ }, () => ({
      path: "playwright-core",
      namespace: "deti-pw-cjs",
    }));
    build.onLoad({ filter: /.*/, namespace: "deti-pw-cjs" }, () => ({
      contents: [
        'const __pw = __detiRequire("playwright-core");',
        'export const chromium = __pw.chromium;',
        'export const firefox = __pw.firefox;',
        'export const webkit = __pw.webkit;',
        'export const devices = __pw.devices;',
        'export const selectors = __pw.selectors;',
        'export const request = __pw.request;',
        'export const errors = __pw.errors;',
        'export default __pw;',
      ].join("\n"),
      loader: "js",
    }));
  },
};

await esbuild.build({
  entryPoints: [path.join(root, "src", "index.ts")],
  outfile: path.join(outDir, "index.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  plugins: [playwrightNodePathPlugin],
  sourcemap: false,
  legalComments: "none",
  banner: { js: cjsRequireBanner },
});

const bytes = fs.statSync(path.join(outDir, "index.mjs")).size;
console.log(`Bundled dist/index.mjs (${bytes} bytes)`);
