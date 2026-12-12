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
].join("\n");

await esbuild.build({
  entryPoints: [path.join(root, "src", "index.ts")],
  outfile: path.join(outDir, "index.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  external: ["playwright-core"],
  sourcemap: false,
  legalComments: "none",
  banner: { js: cjsRequireBanner },
});

const bytes = fs.statSync(path.join(outDir, "index.mjs")).size;
console.log(`Bundled dist/index.mjs (${bytes} bytes)`);
