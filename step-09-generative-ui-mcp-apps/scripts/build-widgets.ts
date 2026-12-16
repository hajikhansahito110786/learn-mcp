// Builds each widget in widgets/ into ONE self-contained HTML file in dist/widgets/, which the
// Worker serves as a ui:// resource (src/widgets.ts imports it as text).
//
// Why one file with everything inlined: the host renders a widget in a sandboxed iframe whose CSP
// blocks every outside origin, so a <script src="https://cdn..."> would leave the widget blank.
// esbuild (already installed with Wrangler) bundles React, the ext-apps runtime and our code
// into one script, and the CSS into one stylesheet; this script puts both inside the HTML.
//
// Run: npm run build:widgets (the dev, test and deploy scripts run it first).
import { build } from "esbuild";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const outDir = join(root, "dist", "widgets");

// One entry per widget: widgets/<name>.tsx becomes dist/widgets/<name>.html.
const WIDGETS = ["orders-table", "sales-chart", "order-form"] as const;

// A script or style containing "</script" or "</style" would end its tag early, so escape it.
// "<\/" means the same thing inside JavaScript strings and CSS.
const safeInline = (code: string, tag: "script" | "style") =>
  code.replace(new RegExp(`</${tag}`, "gi"), `<\\/${tag}`);

async function buildWidget(name: string): Promise<number> {
  const result = await build({
    entryPoints: [join(root, "widgets", `${name}.tsx`)],
    bundle: true,
    minify: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    jsx: "automatic",
    // React's production build: smaller and without development warnings.
    define: { "process.env.NODE_ENV": '"production"' },
    legalComments: "none",
    // Nothing is written by esbuild itself; outdir only names the JS and CSS outputs.
    write: false,
    outdir: outDir,
    logLevel: "warning",
  });

  const js = result.outputFiles.filter((f) => f.path.endsWith(".js"));
  const css = result.outputFiles.filter((f) => f.path.endsWith(".css"));
  if (js.length !== 1 || css.length > 1) {
    throw new Error(`${name}: expected one script and at most one stylesheet, got ${js.length} and ${css.length}`);
  }

  // "<!--" inside an inline script can switch the HTML parser into a mode where a later "<script"
  // string (react-dom has one) stops the real </script> from closing the tag. No safe escape works
  // everywhere in JavaScript, so refuse to build rather than serve a broken page.
  if (js[0].text.includes("<!--")) throw new Error(`${name}: the bundled script contains "<!--"; find what added it`);

  const html =
    "<!doctype html>\n" +
    '<html lang="en">\n<head>\n<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    `<title>${name}</title>\n` +
    (css[0] ? `<style>${safeInline(css[0].text, "style")}</style>\n` : "") +
    "</head>\n<body>\n<div id=\"root\"></div>\n" +
    `<script type="module">${safeInline(js[0].text, "script")}</script>\n` +
    "</body>\n</html>\n";

  await writeFile(join(outDir, `${name}.html`), html);
  return Buffer.byteLength(html);
}

await mkdir(outDir, { recursive: true });
for (const name of WIDGETS) {
  const bytes = await buildWidget(name);
  console.log(`dist/widgets/${name}.html  ${(bytes / 1024).toFixed(1)} KB`);
}
