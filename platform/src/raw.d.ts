/**
 * A Markdown file imported as its text: `import text from '../../CHANGELOG.md?raw'`. Vite (the Workers build, Vitest)
 * reads `?raw` itself; `next.config.ts` has the rule for Turbopack (`next dev`, `next build`).
 */
declare module '*.md?raw' {
  const text: string;
  export default text;
}
