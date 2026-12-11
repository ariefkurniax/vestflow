import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// Devnet mode talks to the local Yaci devnet through same-origin
// proxies (the Yaci Store and Ogmios do not need CORS exceptions):
//   /yaci/*   -> http://localhost:8080/*   (Blockfrost-compatible store)
//   /ogmios   -> ws://localhost:1337       (script evaluation)
const proxy = {
  "/yaci": {
    target: "http://localhost:8080",
    changeOrigin: true,
    rewrite: (path: string) => path.replace(/^\/yaci/, ""),
  },
  "/ogmios": {
    target: "ws://localhost:1337",
    ws: true,
    rewrite: () => "/",
  },
};

export default defineConfig({
  // MeshJS (@meshsdk/core-cst) expects a few Node built-ins in the
  // browser (crypto for mnemonic derivation, stream/events plumbing).
  plugins: [
    react(),
    nodePolyfills({ include: ["crypto", "stream", "events", "buffer", "util", "process"] }),
  ],
  define: { global: "globalThis" },
  server: { port: 5173, proxy },
  preview: { port: 5173, proxy },
});
