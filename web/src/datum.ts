/**
 * Datum decoding for the frontend: linear_vesting and milestone_escrow
 * inline datums read back from the indexer. Mirrors
 * off-chain/src/vestflow-core.ts (kept separate so the web bundle does
 * not import Node-only modules).
 */

import { deserializeDatum, type Data } from "@meshsdk/core";
import type { VestingDatum } from "@contracts-library/meshjs";

export interface MilestoneDatum {
  locker: string;
  beneficiary: string;
  unlockTime: number;
  reclaimTime: number;
}

type ConstrData = { alternative: number; fields: Data[] };

/**
 * Normalize Mesh's deserialized Plutus data: `deserializeDatum` yields
 * `{ constructor, fields }` with `{ bytes }` / `{ int }` / `{ list }`
 * wrappers, while builder-side `Data` uses plain leaves — accept both.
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

function credentialFromData(data: Data): VestingDatum["beneficiary"] {
  const c = asConstr(data);
  const hash = bytesOf(c.fields[0]);
  if (c.alternative === 0) return { kind: "key", hash };
  if (c.alternative === 1) return { kind: "script", hash };
  throw new Error(`unknown credential constructor ${c.alternative}`);
}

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

/** First slot whose start time is at or after `ms` (validator time gates). */
export function firstSlotAtOrAfter(
  ms: number,
  slotConfig: { zeroTime: number; zeroSlot: number; slotLength: number },
): number {
  const { zeroTime, zeroSlot, slotLength } = slotConfig;
  const enclosing = zeroSlot + Math.floor((ms - zeroTime) / slotLength);
  const start = zeroTime + (enclosing - zeroSlot) * slotLength;
  return start >= ms ? enclosing : enclosing + 1;
}
