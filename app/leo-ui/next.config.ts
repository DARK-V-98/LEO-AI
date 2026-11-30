import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  cacheComponents: true,
  partialPrefetching: true,
  // @sparticuz/chromium ships a compressed Chromium binary and
  // playwright-core has its own native bits — both need to stay as real
  // files in the deployed function bundle rather than get pulled into
  // Next's JS bundle, or the headless-browser launch in /api/apeuni-fetch
  // would fail to find them at runtime on Vercel.
  serverExternalPackages: ["@sparticuz/chromium", "playwright-core"],
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          // Explicitly allow this origin to request the microphone —
          // defensive, in case a platform default would otherwise
          // restrict it and silently swallow getUserMedia() calls.
          { key: "Permissions-Policy", value: "microphone=(self)" },
        ],
      },
    ];
  },
};

export default nextConfig;
