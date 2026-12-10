import {
  requiredRemainder,
  vestedQuantity,
  type VestingDatum,
} from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

const datum: VestingDatum = {
  beneficiary: { kind: "key", hash: "aa".repeat(28) },
  locker: { kind: "key", hash: "bb".repeat(28) },
  vesting: [{ policyId: "", assetName: "", total: 100_000_000n }],
  startTime: 1_000_000,
  endTime: 1_180_000, // +180s, mirrors the demo window
  recoveryTime: 4_780_000,
};

describe("VestFlow vesting math (ContractsLibrary linear_vesting)", () => {
  it("vests nothing at or before start", () => {
    expect(vestedQuantity(100_000_000n, datum.startTime, datum.endTime, datum.startTime)).toBe(0n);
    expect(vestedQuantity(100_000_000n, datum.startTime, datum.endTime, datum.startTime - 1)).toBe(0n);
  });

  it("vests half at the midpoint (demo partial-claim point)", () => {
    const mid = datum.startTime + 90_000;
    expect(vestedQuantity(100_000_000n, datum.startTime, datum.endTime, mid)).toBe(50_000_000n);
    expect(requiredRemainder(datum, mid)[0].total).toBe(50_000_000n);
  });

  it("vests everything at end; remainder drops to no continuation", () => {
    expect(vestedQuantity(100_000_000n, datum.startTime, datum.endTime, datum.endTime)).toBe(100_000_000n);
    expect(requiredRemainder(datum, datum.endTime)).toEqual([]);
  });

  it("floors partial quantities (never over-vests)", () => {
    const total = 10n;
    const vested = vestedQuantity(total, 0, 3, 1);
    expect(vested).toBe(3n); // floor(10/3), not 4
  });
});
