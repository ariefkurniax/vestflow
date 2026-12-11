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

function asConstr(data: Data): ConstrData {
  if (typeof data !== "object" || data === null || !("alternative" in data)) {
    throw new Error("expected a Plutus constructor datum");
  }
  return data as ConstrData;
}

function credentialFromData(data: Data): VestingDatum["beneficiary"] {
  const c = asConstr(data);
  const hash = String(c.fields[0]);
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
  if (!Array.isArray(vesting)) throw new Error("vesting bundle must be a list");
  return {
    beneficiary: credentialFromData(beneficiary),
    locker: credentialFromData(locker),
    vesting: vesting.map((entry) => {
      const e = asConstr(entry);
      return {
        policyId: String(e.fields[0]),
        assetName: String(e.fields[1]),
        total: BigInt(String(e.fields[2])),
      };
    }),
    startTime: Number(startTime),
    endTime: Number(endTime),
    recoveryTime: Number(recoveryTime),
  };
}

export function decodeMilestoneDatum(cborHex: string): MilestoneDatum {
  const c = asConstr(deserializeDatum(cborHex));
  if (c.alternative !== 0 || c.fields.length !== 4) {
    throw new Error("not a MilestoneDatum");
  }
  const [locker, beneficiary, unlockTime, reclaimTime] = c.fields;
  return {
    locker: String(locker),
    beneficiary: String(beneficiary),
    unlockTime: Number(unlockTime),
    reclaimTime: Number(reclaimTime),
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
