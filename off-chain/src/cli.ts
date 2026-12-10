// VestFlow CLI: runs the core-loop demo (lock -> partial claim -> full claim)
// against the local Yaci devnet. See vestflow-demo.ts.
import { providerFromEnv } from "./node.js";

providerFromEnv();
await import("./vestflow-demo.js");
