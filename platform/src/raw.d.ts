/**
 * A Markdown file imported as its text: `import text from '../../CHANGELOG.md?raw'`. Vite (the Workers build, Vitest)
 * reads `?raw` itself; `next.config.ts` has the rules for Turbopack (`next dev`, `next build`) and webpack.
 */
declare module '*.md?raw' {
  const text: string;
  export default text;
}
