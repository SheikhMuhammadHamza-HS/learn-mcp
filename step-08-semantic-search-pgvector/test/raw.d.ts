// Vite's ?raw imports give a file's text as a string. The Workers test
// runtime has no file system to read the policies from, so tests import them.
declare module "*.md?raw" {
  const text: string;
  export default text;
}
