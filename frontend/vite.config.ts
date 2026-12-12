import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// On a local devnet (VITE_NETWORK=devnet) the app reads Yaci Store's
// Blockfrost-compatible API through this same-origin proxy.
const devnetProxy = {
  "/yaci": {
    target: process.env.YACI_STORE_URL || "http://localhost:8080",
    changeOrigin: true,
    rewrite: (path: string) => path.replace(/^\/yaci/, ""),
  },
};

export default defineConfig({
  plugins: [
    react(),
    // Mesh and its Cardano libraries use a few Node globals (Buffer, process).
    nodePolyfills({ globals: { Buffer: true, process: true, global: true } }),
  ],
  resolve: {
    // Keep the linked client (../off-chain) addressed through node_modules, so
    // its dependencies resolve the polyfill shims this package provides.
    preserveSymlinks: true,
  },
  server: {
    port: 5173,
    fs: {
      // This package, plus deployments/*.json at the repository root. The
      // linked client is reached through node_modules (preserveSymlinks).
      allow: [".", "../deployments"],
      // Vite's defaults, plus the CLI's demo wallets (they hold mnemonics).
      deny: [".env", ".env.*", "*.{crt,pem}", "**/.git/**", "**/.demo-wallets.json"],
    },
    proxy: devnetProxy,
  },
  preview: { proxy: devnetProxy },
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 8000,
    // Evaluate CommonJS dependencies in the order Node would. The CBOR
    // library under Mesh has an import cycle (CborString → Cbor → SubCborRef
    // → CborString) that only works when Cbor loads first; by default the
    // bundler hoists a module that loads CborString first, and the page
    // fails with "Class extends value undefined".
    commonjsOptions: { strictRequires: true },
  },
  optimizeDeps: { esbuildOptions: { target: "es2022" } },
});
