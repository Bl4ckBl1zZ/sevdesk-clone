import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";

// next-intl without locale routing: German is the default (and for now only) locale (04-ui-ux §1).
const withNextIntl = createNextIntlPlugin("./src/i18n/request.ts");

const nextConfig: NextConfig = {
  // Docker image runs the standalone server (02 §1, 08 §3).
  output: "standalone",
  reactStrictMode: true,
  poweredByHeader: false,
  typedRoutes: true,
  // Server-only packages that must not be bundled by Turbopack/webpack.
  serverExternalPackages: ["@react-pdf/renderer", "pdfjs-dist", "@napi-rs/canvas", "pino"],
  // In-memory incremental cache (default 50 MB). The app has no fetch cache, `unstable_cache`/"use cache" or ISR:
  // data comes from Convex and the data pages are force-dynamic, so only the few prerendered static pages land here
  // (misses fall back to the standalone build's .next files on disk). 8 MB keeps them warm at a fraction of the RSS.
  cacheMaxMemorySize: 8 * 1024 * 1024,
};

export default withNextIntl(nextConfig);
