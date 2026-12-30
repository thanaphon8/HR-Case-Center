import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  experimental: {
    agentFeedback: true,
  },
  // แบบฟอร์มตัวอย่างอ่านจากไฟล์ตอนทำงาน ต้องส่งขึ้นไปกับ /api ด้วย
  outputFileTracingIncludes: {
    "/api": ["./samples/**/*"],
  },
  cacheComponents: true,
  partialPrefetching: true,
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
