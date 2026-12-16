// Wrangler bundles an imported *.html file as a string (its default Text module rule). The
// widgets are imported this way in src/widgets.ts.
declare module "*.html" {
  const html: string;
  export default html;
}
