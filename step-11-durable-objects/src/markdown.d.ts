// wrangler.jsonc's "Text" rule bundles every .md file as a string module, so
// an import of a skill's SKILL.md gives its text. This tells TypeScript so.
declare module "*.md" {
  const text: string;
  export default text;
}
