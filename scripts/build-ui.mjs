import { mkdir, readFile, writeFile } from "node:fs/promises";
import { build, transform } from "esbuild";

const [template, styles, logo, bundle] = await Promise.all([
  readFile("ui/panel.html", "utf8"),
  readFile("ui/app.css", "utf8"),
  readFile("assets/logo.svg", "utf8"),
  build({
    entryPoints: ["ui/app.ts"],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2022",
    charset: "utf8",
    minify: true,
    plugins: [{
      // The SDK references Zod's namespace, retaining every locale by default.
      name: "panel-locales",
      setup(builder) {
        builder.onLoad({ filter: /[\\/]zod[\\/]v4[\\/]locales[\\/]index\.js$/ }, () => ({
          contents: 'export { default as en } from "./en.js"; export { default as zhCN } from "./zh-CN.js";',
        }));
      },
    }],
  }),
]);
const css = await transform(styles, { loader: "css", minify: true, charset: "utf8" });
const html = template
  .replace("<!-- logo -->", () => logo.trim())
  .replace("<!-- styles -->", () => `<style>${css.code}</style>`)
  .replace("<!-- app -->", () => `<script>${bundle.outputFiles[0].text}</script>`);

const bytes = Buffer.byteLength(html);
if (bytes >= 500_000 || /<(?:script\b[^>]*\bsrc|link\b[^>]*\bhref)\s*=/i.test(html)) {
  throw new Error("The panel must be self-contained and smaller than 500 KB.");
}
await mkdir("dist", { recursive: true });
await writeFile("dist/panel.html", html);
console.log(`dist/panel.html  ${bytes.toLocaleString("en-US")} bytes`);
