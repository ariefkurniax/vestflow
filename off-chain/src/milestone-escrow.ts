/**
 * Off-chain bindings for VestFlow's own `milestone_escrow` validator
 * (on-chain/validators/milestone_escrow.ak, spec/milestone-escrow.md).
 *
 * The script bytes come from the bundled CIP-57 blueprint
 * (blueprint/plutus.json via blueprint.generated.ts) — the interface
 * contract between the on-chain and off-chain components.
 */

import {
  applyCborEncoding,
  resolvePlutusScriptAddress,
  resolveScriptHash,
  type MeshTxBuilder,
  type PlutusScript,
  type SlotConfig,
  type UTxO,
} from "@meshsdk/core";
import { bundledBlueprint } from "./blueprint.generated.js";
import {
  firstSlotAtOrAfter,
  milestoneDatumToData,
  milestoneReclaimRedeemer,
  milestoneReleaseRedeemer,
  validateMilestoneDatum,
  type MilestoneDatum,
} from "./vestflow-core.js";

export type { MilestoneDatum };

const VALIDATOR_TITLE = "milestone_escrow.milestone_escrow.spend";

export function milestoneEscrowScript(): PlutusScript {
  const validator = bundledBlueprint?.validators.find(
    (v) => (v as { title?: string }).title === VALIDATOR_TITLE,
  ) as { compiledCode?: string } | undefined;
  if (!validator?.compiledCode) {
    throw new Error(
      `${VALIDATOR_TITLE} not in blueprint — run 'just build' so blueprint/plutus.json exists`,
    );
  }
  return { code: applyCborEncoding(validator.compiledCode), version: "V3" };
}

export function milestoneEscrowScriptHash(): string {
  const s = milestoneEscrowScript();
  return resolveScriptHash(s.code, s.version);
}

export function milestoneEscrowAddress(networkId = 0): string {
  return resolvePlutusScriptAddress(milestoneEscrowScript(), networkId);
}

export interface MilestoneLockParams {
  txBuilder: MeshTxBuilder;
  datum: MilestoneDatum;
  lovelace: bigint;
  utxos: UTxO[];
  changeAddress: string;
  networkId?: number;
}

/** Lock a milestone bonus into the escrow (no script runs). */
export async function buildMilestoneLockTx(p: MilestoneLockParams): Promise<string> {
  validateMilestoneDatum(p.datum);
  if (p.lovelace < 2_000_000n) throw new Error("escrow must hold at least 2 ADA (min-UTxO headroom)");
  return p.txBuilder
    .txOut(milestoneEscrowAddress(p.networkId ?? 0), [
      { unit: "lovelace", quantity: p.lovelace.toString() },
    ])
    .txOutInlineDatumValue(milestoneDatumToData(p.datum))
    .selectUtxosFrom(p.utxos)
    .changeAddress(p.changeAddress)
    .complete();
}

export interface MilestoneSpendParams {
  txBuilder: MeshTxBuilder;
  escrowUtxo: UTxO;
  datum: MilestoneDatum;
  /** Locker wallet UTxOs covering fees (escrow itself is never skimmed). */
  utxos: UTxO[];
  collateralUtxo: UTxO;
  lockerAddress: string;
  beneficiaryAddress: string;
  slotConfig: SlotConfig;
  networkId?: number;
  /**
   * Test hook: force the validity lower bound to this slot instead of
   * the gate slot, to prove the validator rejects early spends at
   * script evaluation. Never set in production flows.
   */
  invalidBeforeSlotOverride?: number;
}

function escrowLovelace(utxo: UTxO): bigint {
  const a = utxo.output.amount.find((x) => x.unit === "lovelace");
  return BigInt(a?.quantity ?? "0");
}

async function buildMilestoneSpendTx(
  p: MilestoneSpendParams,
  action: "release" | "reclaim",
): Promise<string> {
  validateMilestoneDatum(p.datum);
  const script = milestoneEscrowScript();
  const gate = action === "release" ? p.datum.unlockTime : p.datum.reclaimTime;
  const payee = action === "release" ? p.beneficiaryAddress : p.lockerAddress;
  return p.txBuilder
    .spendingPlutusScriptV3()
    .txIn(
      p.escrowUtxo.input.txHash,
      p.escrowUtxo.input.outputIndex,
      p.escrowUtxo.output.amount,
      milestoneEscrowAddress(p.networkId ?? 0),
    )
    .txInInlineDatumPresent()
    .txInRedeemerValue(
      action === "release" ? milestoneReleaseRedeemer() : milestoneReclaimRedeemer(),
    )
    .txInScript(script.code)
    .requiredSignerHash(p.datum.locker)
    .invalidBefore(p.invalidBeforeSlotOverride ?? firstSlotAtOrAfter(gate, p.slotConfig))
    .txOut(payee, [{ unit: "lovelace", quantity: escrowLovelace(p.escrowUtxo).toString() }])
    .txInCollateral(
      p.collateralUtxo.input.txHash,
      p.collateralUtxo.input.outputIndex,
      p.collateralUtxo.output.amount,
      p.collateralUtxo.output.address,
    )
    .selectUtxosFrom(p.utxos)
    .changeAddress(p.lockerAddress)
    .complete();
}

/** Release the bonus to the beneficiary (locker attests by signing). */
export function buildMilestoneReleaseTx(p: MilestoneSpendParams): Promise<string> {
  return buildMilestoneSpendTx(p, "release");
}

/** Reclaim an unreleased escrow back to the locker. */
export function buildMilestoneReclaimTx(p: MilestoneSpendParams): Promise<string> {
  return buildMilestoneSpendTx(p, "reclaim");
}
