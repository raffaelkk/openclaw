import { build } from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

await build({
  entryPoints: [path.join(__dirname, "src/handler.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  outfile: path.join(__dirname, "dist/handler.mjs"),
  sourcemap: "inline",
  banner: {
    js: "import { createRequire as __createRequire } from 'module'; const require = __createRequire(import.meta.url);",
  },
  external: [
    "aws-sdk",
    "@napi-rs/canvas",
    "@napi-rs/canvas-*",
    "@reflink/reflink",
    "@reflink/reflink-*",
    "@node-llama-cpp/*",
    "chromium-bidi/*",
    "playwright-core",
  ],
  logLevel: "info",
});
