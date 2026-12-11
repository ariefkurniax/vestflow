import { mConStr0 } from "@meshsdk/core";
import { describe, expect, it } from "vitest";
import {
  assertWithinSpendingLimit,
  computeChangeAmount,
  firstSlotAtOrAfter,
  milestoneDatumToData,
  minusLovelace,
  netOutflow,
  validateMilestoneDatum,
  validateVestingSchedule,
  withinSpendingLimit,
  type MilestoneDatum,
} from "./vestflow-core.js";

const NFT = "ab".repeat(28) + "56455354464c4f57";
const walletAmount = [
  { unit: "lovelace", quantity: "502000000" },
  { unit: NFT, quantity: "1" },
];

describe("treasury change arithmetic", () => {
  it("subtracts the payout and keeps the NFT", () => {
    const change = computeChangeAmount(walletAmount, 100_000_000n, NFT);
    expect(change).toEqual([
      { unit: "lovelace", quantity: "402000000" },
      { unit: NFT, quantity: "1" },
    ]);
    expect(netOutflow(walletAmount, change)).toBe(100_000_000n);
  });

  it("refuses a spend that would strand the wallet below min-UTxO", () => {
    expect(() => computeChangeAmount(walletAmount, 501_000_000n, NFT)).toThrow(
      /continuation floor/,
    );
  });

  it("refuses a wallet UTxO without its NFT", () => {
    expect(() =>
      computeChangeAmount([{ unit: "lovelace", quantity: "5000000" }], 1_000_000n, NFT),
    ).toThrow(/NFT/);
  });

  it("minusLovelace leaves other assets untouched", () => {
    expect(minusLovelace(walletAmount, 2_000_000n)[1]).toEqual({
      unit: NFT,
      quantity: "1",
    });
  });
});

describe("spending limit accounting", () => {
  const bound = 150_000_000n;
  it("approves outflow strictly below the bound", () => {
    expect(withinSpendingLimit(100_000_000n, bound)).toBe(true);
    expect(() => assertWithinSpendingLimit(149_999_999n, bound)).not.toThrow();
  });
  it("rejects outflow at or above the bound (script semantics)", () => {
    expect(withinSpendingLimit(150_000_000n, bound)).toBe(false);
    expect(withinSpendingLimit(400_000_000n, bound)).toBe(false);
    expect(() => assertWithinSpendingLimit(150_000_000n, bound)).toThrow(/not below/);
  });
  it("rejects zero or negative outflow", () => {
    expect(withinSpendingLimit(0n, bound)).toBe(false);
  });
});

describe("schedule validation", () => {
  it("accepts start < end < recovery", () => {
    expect(() =>
      validateVestingSchedule({ startTime: 0, endTime: 10, recoveryTime: 20 }),
    ).not.toThrow();
  });
  it("rejects end before start and recovery before end", () => {
    expect(() =>
      validateVestingSchedule({ startTime: 10, endTime: 10, recoveryTime: 20 }),
    ).toThrow(/startTime/);
    expect(() =>
      validateVestingSchedule({ startTime: 0, endTime: 20, recoveryTime: 20 }),
    ).toThrow(/recoveryTime/);
  });
});

describe("milestone datum", () => {
  const datum: MilestoneDatum = {
    locker: "aa".repeat(28),
    beneficiary: "bb".repeat(28),
    unlockTime: 1_000_000,
    reclaimTime: 4_600_000,
  };
  it("encodes as Constr 0 [locker, beneficiary, unlock, reclaim]", () => {
    expect(milestoneDatumToData(datum)).toEqual(
      mConStr0([datum.locker, datum.beneficiary, 1_000_000, 4_600_000]),
    );
  });
  it("rejects unlock >= reclaim and malformed hashes", () => {
    expect(() => validateMilestoneDatum({ ...datum, unlockTime: 4_600_000 })).toThrow(
      /unlockTime/,
    );
    expect(() => validateMilestoneDatum({ ...datum, locker: "xyz" })).toThrow(/locker/);
  });
});

describe("firstSlotAtOrAfter", () => {
  const cfg = { zeroTime: 1_000_000, zeroSlot: 0, slotLength: 1000 };
  it("returns the enclosing slot when it starts exactly at the gate", () => {
    expect(firstSlotAtOrAfter(1_060_000, cfg)).toBe(60);
  });
  it("advances one slot when the enclosing slot starts before the gate", () => {
    // Slot 60 starts at 1_060_000; a gate at 1_060_500 needs slot 61.
    expect(firstSlotAtOrAfter(1_060_500, cfg)).toBe(61);
    expect(firstSlotAtOrAfter(1_060_001, cfg)).toBe(61);
  });
});

describe("datum decoding from indexer CBOR", () => {
  it("decodes a real preprod milestone escrow datum", async () => {
    const { decodeMilestoneDatum } = await import("./vestflow-core.js");
    // Inline datum of the preprod reclaim escrow (lock tx e4cd936b…).
    const hex =
      "d8799f581c6384c2e4c7bd8bc8aa9930b17874cff75e360073b2b74fbe9df9e370581c394d9d439fc8f935faa63acd2decaa93b4bf534c17036da9ee79f5991b000001a26405c7301b000001a264088650ff";
    const d = decodeMilestoneDatum(hex);
    expect(d.locker).toBe("6384c2e4c7bd8bc8aa9930b17874cff75e360073b2b74fbe9df9e370");
    expect(d.beneficiary).toBe("394d9d439fc8f935faa63acd2decaa93b4bf534c17036da9ee79f599");
    expect(d.unlockTime).toBe(1796974430000);
    expect(d.reclaimTime).toBe(1796974610000);
  });
});
