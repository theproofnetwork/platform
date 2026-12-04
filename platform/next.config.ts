import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // No `X-Powered-By: Next.js`: it tells a scanner which advisories to try.
  poweredByHeader: false,
  // `import text from './CHANGELOG.md?raw'` gives the file's text, as Vite (the Workers build) does by itself (#221).
  turbopack: { rules: { '*.md': { condition: { query: '?raw' }, type: 'text' } } },
  // Only for the old Docker image, until the cutover removes it: vinext refuses it.
  ...(process.env.DOCKER_BUILD ? { output: 'standalone' as const } : {}),
  // The build checks the app only; `npm run typecheck` covers tests and scripts too.
  typescript: { tsconfigPath: 'tsconfig.build.json' },
  async headers() {
    return [
      {
        // Where a person lets an agent act as them: another site must not frame it and steer the click on Approve.
        source: '/agent/connect/:id',
        headers: [
          { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
          { key: 'X-Frame-Options', value: 'DENY' },
        ],
      },
    ];
  },
};

export default nextConfig;
