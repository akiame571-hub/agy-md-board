import { isBuiltin } from "node:module";
import { build } from "esbuild";

const { metafile } = await build({
  entryPoints: ["src/server.mjs"],
  outfile: "dist/server.mjs",
  platform: "node",
  format: "esm",
  target: "node22",
  bundle: true,
  minify: true,
  charset: "utf8",
  metafile: true,
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
});

const output = metafile.outputs["dist/server.mjs"];
for (const dependency of output.imports) {
  if (!isBuiltin(dependency.path)) throw new Error(`Unbundled dependency: ${dependency.path}`);
}
console.log(`dist/server.mjs  ${output.bytes.toLocaleString("en-US")} bytes`);
