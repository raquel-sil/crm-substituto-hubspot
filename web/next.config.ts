import type { NextConfig } from "next";

// No cacheComponents/partialPrefetching: every page is client-rendered behind Firebase Auth,
// so static shells and partial prefetching add nothing (and broke "/" without a session).
const nextConfig: NextConfig = {
  transpilePackages: ["@crm/shared"],
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
