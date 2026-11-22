// Vite `?raw` imports of shader sources (browser-only modules import these).
declare module "*.wgsl?raw" {
  const source: string;
  export default source;
}
