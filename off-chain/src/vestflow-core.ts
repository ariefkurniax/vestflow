/**
 * VestFlow pure helpers shared by the demo harness, the unit tests, and
 * (mirrored in) the web frontend: treasury change arithmetic, spending
 * limit accounting, vesting schedule validation, and milestone datum
 * encode/decode. No chain access here — everything is deterministic.
 */

import {
  deserializeDatum,
  mConStr0,
  mConStr1,
  type Asset,
  type Data,
} from "@meshsdk/core";
import type { VestingDatum } from "@contracts-library/meshjs";

export const ADA = 1_000_000n;

/** Subtract `lovelace` from an asset list (treasury Spend change math). */
export function minusLovelace(amount: Asset[], lovelace: bigint): Asset[] {
  return amount.map((a) =>
    a.unit === "lovelace"
      ? { unit: "lovelace", quantity: (BigInt(a.quantity) - lovelace).toString() }
      : a,
  );
}

export function lovelaceAmount(amount: Asset[]): bigint {
  const a = amount.find((x) => x.unit === "lovelace");
  return BigInt(a?.quantity ?? "0");
}

/**
 * Wallet continuation for a treasury Spend: input value minus the payout.
 * The continuation must keep the wallet NFT and at least `minLovelace`
 * (min-UTxO headroom); anything else would strand the wallet, so this
 * throws instead of returning a change the validator would reject.
 */
export function computeChangeAmount(
  walletAmount: Asset[],
  payoutLovelace: bigint,
  nftUnit: string,
  minLovelace: bigint = 2_000_000n,
): Asset[] {
  if (payoutLovelace <= 0n) throw new Error("payout must be positive");
  if (!walletAmount.some((a) => a.unit === nftUnit && a.quantity === "1")) {
    throw new Error("wallet UTxO does not carry its NFT");
  }
  const change = minusLovelace(walletAmount, payoutLovelace);
  if (lovelaceAmount(change) < minLovelace) {
    throw new Error(
      `spend would leave ${lovelaceAmount(change)} lovelace, below the ${minLovelace} continuation floor`,
    );
  }
  return change;
}

/**
 * Net lovelace outflow of a spend: what leaves the wallet UTxO. The
 * `lovelace_spending_limit` delegated script approves a spend only when
 * the net outflow stays strictly below its bound.
 */
export function netOutflow(walletAmount: Asset[], changeAmount: Asset[]): bigint {
  return lovelaceAmount(walletAmount) - lovelaceAmount(changeAmount);
}

export function withinSpendingLimit(outflow: bigint, bound: bigint): boolean {
  return outflow > 0n && outflow < bound;
}

export function assertWithinSpendingLimit(outflow: bigint, bound: bigint): void {
  if (!withinSpendingLimit(outflow, bound)) {
    throw new Error(
      `net outflow ${outflow} lovelace is not below the spending limit bound ${bound}`,
    );
  }
}

/** Validate a vesting schedule: start < end < recovery (spec §3). */
export function validateVestingSchedule(d: {
  startTime: number;
  endTime: number;
  recoveryTime: number;
}): void {
  if (!(d.startTime < d.endTime)) {
    throw new Error("vesting startTime must be before endTime");
  }
  if (!(d.endTime < d.recoveryTime)) {
    throw new Error("vesting endTime must be before recoveryTime");
  }
}

/** Milestone escrow datum (mirrors on-chain `MilestoneDatum`). */
export interface MilestoneDatum {
  locker: string;
  beneficiary: string;
  unlockTime: number;
  reclaimTime: number;
}

export function validateMilestoneDatum(d: MilestoneDatum): void {
  if (!/^[0-9a-f]{56}$/.test(d.locker)) throw new Error("locker must be a 28-byte key hash (hex)");
  if (!/^[0-9a-f]{56}$/.test(d.beneficiary)) {
    throw new Error("beneficiary must be a 28-byte key hash (hex)");
  }
  if (!(d.unlockTime < d.reclaimTime)) {
    throw new Error("milestone unlockTime must be before reclaimTime");
  }
}

export function milestoneDatumToData(d: MilestoneDatum): Data {
  validateMilestoneDatum(d);
  return mConStr0([d.locker, d.beneficiary, d.unlockTime, d.reclaimTime]);
}

export function milestoneReleaseRedeemer(): Data {
  return mConStr0([]);
}

export function milestoneReclaimRedeemer(): Data {
  return mConStr1([]);
}

type ConstrData = { alternative: number; fields: Data[] };

/**
 * Normalize Mesh's deserialized Plutus data. `deserializeDatum` yields
 * `{ constructor, fields }` with `{ bytes }` / `{ int }` leaf wrappers
 * (and `{ list }` for lists), while builder-side `Data` uses
 * `{ alternative, fields }` with plain leaves — accept both.
 */
function asConstr(data: Data): ConstrData {
  if (typeof data !== "object" || data === null) {
    throw new Error("expected a Plutus constructor datum");
  }
  const d = data as unknown as Record<string, unknown>;
  const rawAlt = d.alternative ?? d.constructor;
  const alternative =
    typeof rawAlt === "bigint" ? Number(rawAlt) : (rawAlt as number | undefined);
  const fields = d.fields as Data[] | undefined;
  if (typeof alternative !== "number" || !Array.isArray(fields)) {
    throw new Error("expected a Plutus constructor datum");
  }
  return { alternative, fields };
}

function bytesOf(data: Data): string {
  if (typeof data === "string") return data;
  const d = data as unknown as Record<string, unknown>;
  if (typeof d?.bytes === "string") return d.bytes;
  throw new Error("expected Plutus bytes");
}

function intOf(data: Data): bigint {
  if (typeof data === "bigint") return data;
  if (typeof data === "number") return BigInt(data);
  const d = data as unknown as Record<string, unknown>;
  if (typeof d?.int === "bigint" || typeof d?.int === "number") return BigInt(d.int as number);
  throw new Error("expected Plutus int");
}

function listOf(data: Data): Data[] {
  if (Array.isArray(data)) return data as Data[];
  const d = data as unknown as Record<string, unknown>;
  if (Array.isArray(d?.list)) return d.list as Data[];
  throw new Error("expected Plutus list");
}

/** Decode a milestone escrow inline datum (CBOR hex) from the indexer. */
export function decodeMilestoneDatum(cborHex: string): MilestoneDatum {
  const c = asConstr(deserializeDatum(cborHex));
  if (c.alternative !== 0 || c.fields.length !== 4) {
    throw new Error("not a MilestoneDatum");
  }
  const [locker, beneficiary, unlockTime, reclaimTime] = c.fields;
  return {
    locker: bytesOf(locker),
    beneficiary: bytesOf(beneficiary),
    unlockTime: Number(intOf(unlockTime)),
    reclaimTime: Number(intOf(reclaimTime)),
  };
}

function credentialFromData(data: Data): VestingDatum["beneficiary"] {
  const c = asConstr(data);
  const hash = bytesOf(c.fields[0]);
  if (c.alternative === 0) return { kind: "key", hash };
  if (c.alternative === 1) return { kind: "script", hash };
  throw new Error(`unknown credential constructor ${c.alternative}`);
}

/** Decode a ContractsLibrary linear_vesting inline datum (CBOR hex). */
export function decodeVestingDatum(cborHex: string): VestingDatum {
  const c = asConstr(deserializeDatum(cborHex));
  if (c.alternative !== 0 || c.fields.length !== 6) {
    throw new Error("not a VestingDatum");
  }
  const [beneficiary, locker, vesting, startTime, endTime, recoveryTime] = c.fields;
  return {
    beneficiary: credentialFromData(beneficiary),
    locker: credentialFromData(locker),
    vesting: listOf(vesting).map((entry) => {
      const e = asConstr(entry);
      return {
        policyId: bytesOf(e.fields[0]),
        assetName: bytesOf(e.fields[1]),
        total: intOf(e.fields[2]),
      };
    }),
    startTime: Number(intOf(startTime)),
    endTime: Number(intOf(endTime)),
    recoveryTime: Number(intOf(recoveryTime)),
  };
}

/**
 * First slot whose start time is at or after `ms`. Validators read the
 * validity-range lower bound as the slot's start time, so a gate at
 * `ms` needs the first slot starting at or after it — the enclosing
 * slot can start up to one slot-length too early.
 */
export function firstSlotAtOrAfter(
  ms: number,
  slotConfig: { zeroTime: number; zeroSlot: number; slotLength: number },
): number {
  const { zeroTime, zeroSlot, slotLength } = slotConfig;
  const enclosing = zeroSlot + Math.floor((ms - zeroTime) / slotLength);
  const start = zeroTime + (enclosing - zeroSlot) * slotLength;
  return start >= ms ? enclosing : enclosing + 1;
}
