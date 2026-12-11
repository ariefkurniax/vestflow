// VestFlow off-chain entry point.
//
// VestFlow composes ContractsLibrary primitives (linear_vesting first;
// smart_wallet + settings for the treasury) through the pinned
// @contracts-library/meshjs@0.1.0 builders on @meshsdk/core@1.9.1.
// The cardano-init gift-card example bindings were replaced by this module
// (the on-chain Aiken example remains in ../on-chain as the scaffold's
// worked example; VestFlow's judged logic is the ContractsLibrary
// composition in this package).
export * from "./devnet.js";
export * from "./vestflow-core.js";
export * from "./milestone-escrow.js";
export * from "./treasury.js";

/** Minimal CIP-57 blueprint shape carried by blueprint.generated.ts. */
export interface Blueprint {
  preamble: Record<string, unknown>;
  validators: Array<Record<string, unknown>>;
  definitions?: Record<string, unknown>;
}
