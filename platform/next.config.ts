import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // No `X-Powered-By: Next.js`: it tells a scanner which advisories to try.
  poweredByHeader: false,
  // Not optional: the production image copies .next/standalone and is ~200 MB
  // instead of ~1 GB.
  output: 'standalone',
};

export default nextConfig;
