import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  turbopack: {
    resolveAlias: {
      // Its browser build needs `document`, which the worker that parses vault notes does not have.
      "decode-named-character-reference": "./node_modules/decode-named-character-reference/index.js",
    },
  },
};

export default nextConfig;
