import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // The shared package ships TypeScript source.
  transpilePackages: ["@thefridge/shared"],
  serverExternalPackages: ["firebase-admin"],
  rewrites: async () => ({ beforeFiles: [{ source: "/", destination: "/index.html" }], afterFiles: [], fallback: [] }),
  headers: async () => [{ source: "/:path*", headers: [{ key: "Cache-Control", value: "no-cache" }] }],
};

export default nextConfig;
