// Node-only helpers: provider wiring from the shared ../.env connection seam.
// INDEXER_URL set -> local Yaci devnet; absent -> public preview fallback is
// out of scope for the hackathon demo (devnet-first), so we fail loudly.
import { existsSync } from "node:fs";
import { config as loadDotenv } from "dotenv";
import { makeProvider } from "./devnet.js";
import type { YaciProvider } from "@meshsdk/core";

export function loadChainEnv(envFiles = ["../.env", ".env.local", ".env"]): void {
  for (const path of envFiles) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }
}

export function providerFromEnv(): YaciProvider {
  loadChainEnv();
  return makeProvider();
}
