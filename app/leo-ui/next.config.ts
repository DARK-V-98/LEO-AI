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
  // serverExternalPackages keeps these out of the JS bundle, but Vercel's
  // file tracer still only uploads files it can see referenced via
  // require()/import — it missed playwright-core's own browsers.json
  // (not required anywhere in code, just read by path at runtime from
  // inside the package), which crashed the real deployed function with
  // "Cannot find module '.../playwright-core/browsers.json'". Forcing
  // both packages in whole, rather than guessing which specific files
  // are needed, since @sparticuz/chromium's own binary could hit the
  // same kind of gap.
  outputFileTracingIncludes: {
    "/api/apeuni-fetch/**": ["./node_modules/playwright-core/**", "./node_modules/@sparticuz/chromium/**"],
  },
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
