/**
 * VestFlow core-loop demo: linear vesting lock -> partial claim -> full claim
 * on a local Yaci devnet, using ContractsLibrary's linear_vesting builders.
 *
 * Run:  npx tsx src/vestflow-demo.ts
 * Env:  VEST_SECONDS (default 180) — compressed vesting window for the demo.
 *
 * Exit criterion for hackathon day 1: the full round-trip lands on-chain with
 * the continuation UTxO holding the unvested remainder after the partial claim.
 */

import {
  buildClaimTx,
  buildLockTx,
  requiredRemainder,
  vestedQuantity,
  type VestingDatum,
  vestingScriptAddress,
} from "@contracts-library/meshjs";
import {
  chainNowMs,
  collateralOf,
  devnetSlotConfig,
  fundedAccount,
  lovelaceOf,
  makeProvider,
  NETWORK_ID,
  newTxBuilder,
  scriptOutputOf,
  signAndSubmit,
  waitForTx,
  waitUntilChainTimeMs,
} from "./devnet.js";

const TOTAL_LOVELACE = 100_000_000n; // 100 tADA
const VEST_SECONDS = Number(process.env.VEST_SECONDS ?? "180");

function log(step: string, detail = "") {
  console.log(`[vestflow] ${step}${detail ? ` — ${detail}` : ""}`);
}

async function main() {
  const provider = makeProvider();
  const slotConfig = await devnetSlotConfig();
  const scriptAddr = vestingScriptAddress(NETWORK_ID);
  log("vesting script address", scriptAddr);

  const locker = await fundedAccount(provider);
  const beneficiary = await fundedAccount(provider);
  log("locker funded", locker.address);
  log("beneficiary funded", beneficiary.address);

  const startMs = await chainNowMs();
  const endMs = startMs + VEST_SECONDS * 1000;
  const recoveryMs = endMs + 3_600_000; // +1h grace (devnet-compressed demo)

  const datum: VestingDatum = {
    beneficiary: { kind: "key", hash: beneficiary.keyHash },
    locker: { kind: "key", hash: locker.keyHash },
    vesting: [{ policyId: "", assetName: "", total: TOTAL_LOVELACE }],
    startTime: startMs,
    endTime: endMs,
    recoveryTime: recoveryMs,
  };

  // 1) Lock 100 tADA
  const lockTx = await buildLockTx({
    txBuilder: newTxBuilder(provider),
    datum,
    utxos: await locker.wallet.getUtxos(),
    changeAddress: locker.address,
    networkId: NETWORK_ID,
  });
  const lockHash = await signAndSubmit(locker, lockTx);
  await waitForTx(provider, lockHash);
  const vestingUtxo = await scriptOutputOf(provider, lockHash, scriptAddr);
  log("lock landed", `tx=${lockHash} locked=${lovelaceOf(vestingUtxo)} lovelace`);
  if (lovelaceOf(vestingUtxo) < TOTAL_LOVELACE) {
    throw new Error("locked UTxO holds less than the vesting total");
  }

  // 2) Partial claim at ~50% of the window
  const partialAtMs = startMs + Math.floor(VEST_SECONDS * 500);
  log("waiting for partial-claim point", `chain time ${partialAtMs}`);
  await waitUntilChainTimeMs(partialAtMs);
  const claimNow = await chainNowMs();
  const expectedVested = vestedQuantity(TOTAL_LOVELACE, startMs, endMs, claimNow);
  log("partial claim", `now=${claimNow} expected vested=${expectedVested} lovelace`);

  const claimTx = await buildClaimTx({
    txBuilder: newTxBuilder(provider),
    vestingUtxo,
    datum,
    now: claimNow,
    beneficiaryAddress: beneficiary.address,
    collateralUtxo: await collateralOf(beneficiary),
    utxos: await beneficiary.wallet.getUtxos(),
    customSlotConfig: slotConfig,
  });
  const claimHash = await signAndSubmit(beneficiary, claimTx);
  await waitForTx(provider, claimHash);
  const continuation = await scriptOutputOf(provider, claimHash, scriptAddr);
  const required = requiredRemainder(datum, claimNow)[0];
  log(
    "partial claim landed",
    `tx=${claimHash} continuation=${lovelaceOf(continuation)} required>=${required.total}`,
  );
  if (lovelaceOf(continuation) < required.total) {
    throw new Error("continuation holds less than the required remainder");
  }

  // 3) Full claim after endTime — no continuation
  log("waiting for end of vesting window", `chain time ${endMs + 2000}`);
  await waitUntilChainTimeMs(endMs + 2000);
  const finalNow = await chainNowMs();
  const finalTx = await buildClaimTx({
    txBuilder: newTxBuilder(provider),
    vestingUtxo: continuation,
    datum,
    now: finalNow,
    beneficiaryAddress: beneficiary.address,
    collateralUtxo: await collateralOf(beneficiary),
    utxos: await beneficiary.wallet.getUtxos(),
    customSlotConfig: slotConfig,
  });
  const finalHash = await signAndSubmit(beneficiary, finalTx);
  await waitForTx(provider, finalHash);
  const outs = await provider.fetchUTxOs(finalHash);
  const hasContinuation = outs.some((u: { output: { address: string } }) => u.output.address === scriptAddr);
  log("full claim landed", `tx=${finalHash} continuation=${hasContinuation}`);
  if (hasContinuation) {
    throw new Error("full claim after endTime must not leave a continuation");
  }

  log("CORE LOOP OK", "lock -> partial claim -> full claim round-trip proven on Yaci devnet");
}

main().catch((err) => {
  console.error("[vestflow] FAILED:", err instanceof Error ? err.message : err);
  process.exit(1);
});
