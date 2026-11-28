// Nitro's `raw:` import prefix loads a file's text at build time.
declare module "raw:*" {
  const source: string;
  export default source;
}
