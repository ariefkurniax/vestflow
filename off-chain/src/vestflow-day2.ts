/**
 * VestFlow day-2 end-to-end run on the local Yaci devnet:
 *
 *   treasury (settings 2-of-3 + smart_wallet + spending limit)
 *     -> Spend 100 tADA to the locker (2 member signatures)
 *     -> locker locks a 100 tADA linear vesting vault
 *     -> beneficiary partial claim (~50%, continuation keeps remainder)
 *     -> milestone escrow: early release REJECTED, post-unlock release lands
 *     -> over-limit treasury spend REJECTED by the spending-limit script
 *     -> under-threshold spend REJECTED by the M-of-N floor
 *     -> full vesting claim after endTime (no continuation)
 *     -> recovery vault: early cancel REJECTED, post-recovery cancel lands
 *     -> milestone reclaim after reclaimTime lands
 *
 * Run:  npx tsx src/vestflow-day2.ts
 * Env:  VEST_SECONDS (default 150) — compressed vesting window.
 *
 * Writes deployments/devnet-day2.json (committed evidence),
 * web/public/deployments.json + web/public/demo-wallets.json
 * (frontend runtime state; demo wallets are local-devnet throwaways
 * and gitignored — never use them on a public network).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildCancelTx,
  buildClaimTx,
  buildLockTx,
  buildWalletSpendTx,
  requiredRemainder,
  vestedQuantity,
  vestingScript,
  vestingScriptAddress,
  type VestingDatum,
} from "@contracts-library/meshjs";
import { MeshWallet, resolveScriptHash } from "@meshsdk/core";
import {
  chainNowMs,
  collateralOf,
  devnetSlotConfig,
  fundedAccountFromMnemonic,
  lovelaceOf,
  makeProvider,
  NETWORK_ID,
  newTxBuilder,
  scriptOutputOf,
  waitForTx,
  waitUntilChainTimeMs,
  type Account,
} from "./devnet.js";
import {
  buildMilestoneLockTx,
  buildMilestoneReclaimTx,
  buildMilestoneReleaseTx,
  milestoneEscrowAddress,
  milestoneEscrowScriptHash,
  type MilestoneDatum,
} from "./milestone-escrow.js";
import { setupTreasury, treasuryDeposit, treasurySpend, WALLET_TOKEN_NAME } from "./treasury.js";
import { ADA, computeChangeAmount, firstSlotAtOrAfter } from "./vestflow-core.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const VEST_SECONDS = Number(process.env.VEST_SECONDS ?? "150");
const LIMIT_BOUND = 150n * ADA;

function log(step: string, detail = "") {
  console.log(`[vestflow-day2] ${step}${detail ? ` — ${detail}` : ""}`);
}

async function expectRejected(label: string, attempt: () => Promise<unknown>): Promise<string> {
  try {
    await attempt();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`${label} rejected as expected`, message.slice(0, 160));
    return message;
  }
  throw new Error(`${label} was NOT rejected — security invariant broken`);
}

interface DemoWallets {
  locker: string[];
  beneficiary: string[];
  memberB: string[];
  memberC: string[];
}

function loadOrCreateDemoWallets(): DemoWallets {
  const path = resolve(repoRoot, "web", "public", "demo-wallets.json");
  if (existsSync(path)) {
    return JSON.parse(readFileSync(path, "utf-8")) as DemoWallets;
  }
  const wallets: DemoWallets = {
    locker: MeshWallet.brew() as string[],
    beneficiary: MeshWallet.brew() as string[],
    memberB: MeshWallet.brew() as string[],
    memberC: MeshWallet.brew() as string[],
  };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(wallets, null, 2));
  return wallets;
}

async function signSubmit(account: Account, tx: string): Promise<string> {
  return account.wallet.submitTx(await account.wallet.signTx(tx, true));
}

async function main() {
  const provider = makeProvider();
  const slotConfig = await devnetSlotConfig();
  const vestingAddr = vestingScriptAddress(NETWORK_ID);
  const escrowAddr = milestoneEscrowAddress(NETWORK_ID);
  const txs: Record<string, string> = {};
  const rejections: Record<string, string> = {};

  const words = loadOrCreateDemoWallets();
  const locker = await fundedAccountFromMnemonic(provider, words.locker);
  const beneficiary = await fundedAccountFromMnemonic(provider, words.beneficiary);
  const memberB = await fundedAccountFromMnemonic(provider, words.memberB);
  const memberC = await fundedAccountFromMnemonic(provider, words.memberC);
  log("roles funded", `locker=${locker.address}`);

  // 1) Treasury: settings 2-of-3 + wallet mint with spending limit.
  const treasury = await setupTreasury(
    provider,
    locker,
    [locker, memberB, memberC],
    2,
    LIMIT_BOUND,
  );
  Object.assign(txs, treasury.txs);
  log("treasury ready", `wallet=${treasury.walletAddress} limit=${LIMIT_BOUND} lovelace`);

  await treasuryDeposit(provider, treasury, locker, 500n * ADA);
  txs.treasuryDeposit = treasury.txs.deposit;
  log("treasury funded", `balance=${lovelaceOf(treasury.walletUtxo)} lovelace`);

  // 2) Treasury Spend 100 tADA to the locker (2-of-3 signatures).
  txs.treasurySpend = await treasurySpend(
    provider,
    treasury,
    [locker, memberB],
    locker.address,
    100n * ADA,
  );
  log("treasury spend landed", `tx=${txs.treasurySpend}`);

  // 3) Locker locks the 100 tADA vesting vault.
  const startMs = await chainNowMs();
  const endMs = startMs + VEST_SECONDS * 1000;
  const datum: VestingDatum = {
    beneficiary: { kind: "key", hash: beneficiary.keyHash },
    locker: { kind: "key", hash: locker.keyHash },
    vesting: [{ policyId: "", assetName: "", total: 100n * ADA }],
    startTime: startMs,
    endTime: endMs,
    recoveryTime: endMs + 3_600_000,
  };
  const lockTx = await buildLockTx({
    txBuilder: newTxBuilder(provider),
    datum,
    utxos: await locker.wallet.getUtxos(),
    changeAddress: locker.address,
    networkId: NETWORK_ID,
  });
  txs.vestingLock = await signSubmit(locker, lockTx);
  await waitForTx(provider, txs.vestingLock);
  let vestingUtxo = await scriptOutputOf(provider, txs.vestingLock, vestingAddr);
  log("vesting locked", `tx=${txs.vestingLock} window=${VEST_SECONDS}s`);

  // 4) Milestone escrow 20 tADA, unlock +45s, reclaim +1h.
  const escrowNow = await chainNowMs();
  const milestone: MilestoneDatum = {
    locker: locker.keyHash,
    beneficiary: beneficiary.keyHash,
    unlockTime: escrowNow + 45_000,
    reclaimTime: escrowNow + 3_600_000,
  };
  const escrowLockTx = await buildMilestoneLockTx({
    txBuilder: newTxBuilder(provider),
    datum: milestone,
    lovelace: 20n * ADA,
    utxos: await locker.wallet.getUtxos(),
    changeAddress: locker.address,
  });
  txs.milestoneLock = await signSubmit(locker, escrowLockTx);
  await waitForTx(provider, txs.milestoneLock);
  const escrowUtxo = await scriptOutputOf(provider, txs.milestoneLock, escrowAddr);
  log("milestone escrow locked", `tx=${txs.milestoneLock} unlock=${milestone.unlockTime}`);

  // 5) Early release attempt (validity starts now, before unlock) -> rejected.
  const nowSlot = firstSlotAtOrAfter(await chainNowMs(), slotConfig);
  rejections.earlyMilestoneRelease = await expectRejected("early milestone release", async () =>
    buildMilestoneReleaseTx({
      txBuilder: newTxBuilder(provider),
      escrowUtxo,
      datum: milestone,
      utxos: await locker.wallet.getUtxos(),
      collateralUtxo: await collateralOf(locker),
      lockerAddress: locker.address,
      beneficiaryAddress: beneficiary.address,
      slotConfig,
      invalidBeforeSlotOverride: nowSlot,
    }),
  );

  // 6) Over-limit treasury spend (200 >= 150 bound) -> rejected by the
  // delegated spending-limit script at evaluation. 200 ADA leaves a
  // valid continuation, so the rejection is the script's, not ours.
  rejections.overLimitSpend = await expectRejected("over-limit treasury spend", () =>
    treasurySpend(provider, treasury, [locker, memberB], locker.address, 200n * ADA),
  );

  // 7) Under-threshold spend (1 of 3 signatures) -> rejected on-chain.
  rejections.underThresholdSpend = await expectRejected("under-threshold spend", async () => {
    const changeAmount = computeChangeAmount(
      treasury.walletUtxo.output.amount,
      10n * ADA,
      treasury.walletPolicy + WALLET_TOKEN_NAME,
    );
    return buildWalletSpendTx({
      txBuilder: newTxBuilder(provider),
      script: treasury.walletScript,
      walletUtxo: treasury.walletUtxo,
      settingsUtxo: treasury.settingsUtxo,
      datum: treasury.datum,
      payoutAddress: locker.address,
      payoutAmount: [{ unit: "lovelace", quantity: (10n * ADA).toString() }],
      changeAmount,
      outputIndex: 0,
      utxos: await locker.wallet.getUtxos(),
      changeAddress: locker.address,
      collateralUtxo: await collateralOf(locker),
      signers: [locker.keyHash],
      spenderScripts: [treasury.limitScript],
    });
  });

  // 8) Partial claim at ~50% of the vesting window.
  const partialAtMs = startMs + Math.floor(VEST_SECONDS * 500);
  log("waiting for partial-claim point", `chain time ${partialAtMs}`);
  await waitUntilChainTimeMs(partialAtMs);
  const claimNow = await chainNowMs();
  const expectedVested = vestedQuantity(100n * ADA, startMs, endMs, claimNow);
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
  txs.vestingPartialClaim = await signSubmit(beneficiary, claimTx);
  await waitForTx(provider, txs.vestingPartialClaim);
  vestingUtxo = await scriptOutputOf(provider, txs.vestingPartialClaim, vestingAddr);
  const required = requiredRemainder(datum, claimNow)[0];
  if (lovelaceOf(vestingUtxo) < required.total) {
    throw new Error("continuation holds less than the required remainder");
  }
  log(
    "partial claim landed",
    `tx=${txs.vestingPartialClaim} vested=${expectedVested} continuation=${lovelaceOf(vestingUtxo)}`,
  );

  // 9) Milestone release after unlock (locker attests by signing).
  await waitUntilChainTimeMs(milestone.unlockTime + 2_000);
  const releaseTx = await buildMilestoneReleaseTx({
    txBuilder: newTxBuilder(provider),
    escrowUtxo,
    datum: milestone,
    utxos: await locker.wallet.getUtxos(),
    collateralUtxo: await collateralOf(locker),
    lockerAddress: locker.address,
    beneficiaryAddress: beneficiary.address,
    slotConfig,
  });
  txs.milestoneRelease = await signSubmit(locker, releaseTx);
  await waitForTx(provider, txs.milestoneRelease);
  const releaseOuts = await provider.fetchUTxOs(txs.milestoneRelease);
  const paid = releaseOuts
    .filter((u) => u.output.address === beneficiary.enterpriseAddress || u.output.address === beneficiary.address)
    .reduce((sum, u) => sum + lovelaceOf(u), 0n);
  if (paid < 20n * ADA) throw new Error(`milestone release paid ${paid}, expected >= 20 ADA`);
  log("milestone released", `tx=${txs.milestoneRelease} paid=${paid} lovelace`);

  // 10) Recovery vault: 5 tADA, 30s window, recovery 30s after end.
  const recStart = await chainNowMs();
  const recDatum: VestingDatum = {
    beneficiary: { kind: "key", hash: beneficiary.keyHash },
    locker: { kind: "key", hash: locker.keyHash },
    vesting: [{ policyId: "", assetName: "", total: 5n * ADA }],
    startTime: recStart,
    endTime: recStart + 30_000,
    recoveryTime: recStart + 60_000,
  };
  const recLockTx = await buildLockTx({
    txBuilder: newTxBuilder(provider),
    datum: recDatum,
    utxos: await locker.wallet.getUtxos(),
    changeAddress: locker.address,
    networkId: NETWORK_ID,
  });
  txs.recoveryLock = await signSubmit(locker, recLockTx);
  await waitForTx(provider, txs.recoveryLock);
  const recUtxo = await scriptOutputOf(provider, txs.recoveryLock, vestingAddr);
  rejections.earlyCancel = await expectRejected("early cancel", async () =>
    buildCancelTx({
      txBuilder: newTxBuilder(provider),
      vestingUtxo: recUtxo,
      datum: recDatum,
      now: await chainNowMs(),
      lockerAddress: locker.address,
      collateralUtxo: await collateralOf(locker),
      utxos: await locker.wallet.getUtxos(),
      customSlotConfig: slotConfig,
    }),
  );

  // 11) Reclaim escrow: 5 tADA, unlock +30s, reclaim +75s; never released.
  const reclaimNow = await chainNowMs();
  const reclaimDatum: MilestoneDatum = {
    locker: locker.keyHash,
    beneficiary: beneficiary.keyHash,
    unlockTime: reclaimNow + 30_000,
    reclaimTime: reclaimNow + 75_000,
  };
  const reclaimLockTx = await buildMilestoneLockTx({
    txBuilder: newTxBuilder(provider),
    datum: reclaimDatum,
    lovelace: 5n * ADA,
    utxos: await locker.wallet.getUtxos(),
    changeAddress: locker.address,
  });
  txs.reclaimEscrowLock = await signSubmit(locker, reclaimLockTx);
  await waitForTx(provider, txs.reclaimEscrowLock);
  const reclaimUtxo = await scriptOutputOf(provider, txs.reclaimEscrowLock, escrowAddr);

  // 12) Full claim after endTime, then cancel + reclaim past their gates.
  log("waiting for vesting end + recovery gates", `chain time ${Math.max(endMs, recDatum.recoveryTime, reclaimDatum.reclaimTime) + 2_000}`);
  await waitUntilChainTimeMs(
    Math.max(endMs, recDatum.recoveryTime, reclaimDatum.reclaimTime) + 2_000,
    300_000,
  );
  const finalTx = await buildClaimTx({
    txBuilder: newTxBuilder(provider),
    vestingUtxo,
    datum,
    now: await chainNowMs(),
    beneficiaryAddress: beneficiary.address,
    collateralUtxo: await collateralOf(beneficiary),
    utxos: await beneficiary.wallet.getUtxos(),
    customSlotConfig: slotConfig,
  });
  txs.vestingFullClaim = await signSubmit(beneficiary, finalTx);
  await waitForTx(provider, txs.vestingFullClaim);
  const finalOuts = await provider.fetchUTxOs(txs.vestingFullClaim);
  if (finalOuts.some((u) => u.output.address === vestingAddr)) {
    throw new Error("full claim after endTime must not leave a continuation");
  }
  log("full claim landed", `tx=${txs.vestingFullClaim}`);

  const cancelTx = await buildCancelTx({
    txBuilder: newTxBuilder(provider),
    vestingUtxo: recUtxo,
    datum: recDatum,
    now: await chainNowMs(),
    lockerAddress: locker.address,
    collateralUtxo: await collateralOf(locker),
    utxos: await locker.wallet.getUtxos(),
    customSlotConfig: slotConfig,
  });
  txs.recoveryCancel = await signSubmit(locker, cancelTx);
  await waitForTx(provider, txs.recoveryCancel);
  log("recovery cancel landed", `tx=${txs.recoveryCancel}`);

  const reclaimTx = await buildMilestoneReclaimTx({
    txBuilder: newTxBuilder(provider),
    escrowUtxo: reclaimUtxo,
    datum: reclaimDatum,
    utxos: await locker.wallet.getUtxos(),
    collateralUtxo: await collateralOf(locker),
    lockerAddress: locker.address,
    beneficiaryAddress: beneficiary.address,
    slotConfig,
  });
  txs.milestoneReclaim = await signSubmit(locker, reclaimTx);
  await waitForTx(provider, txs.milestoneReclaim);
  log("milestone reclaim landed", `tx=${txs.milestoneReclaim}`);

  // 13) Deployment records.
  const vesting = vestingScript();
  const record = {
    network: "yaci-devnet",
    networkId: NETWORK_ID,
    generatedAt: new Date().toISOString(),
    scriptAddresses: {
      linearVesting: vestingAddr,
      milestoneEscrow: escrowAddr,
      settings: treasury.settingsAddress,
      smartWallet: treasury.walletAddress,
    },
    policyIds: {
      linearVestingScriptHash: resolveScriptHash(vesting.code, vesting.version),
      milestoneEscrowScriptHash: milestoneEscrowScriptHash(),
      settings: treasury.settingsPolicy,
      smartWallet: treasury.walletPolicy,
      spendingLimitScriptHash: treasury.limitHash,
    },
    walletTokenName: WALLET_TOKEN_NAME,
    settingsTokenName: "73657474696e6773",
    treasury: {
      threshold: treasury.threshold,
      members: treasury.config.members,
      admin: locker.keyHash,
      limitBoundLovelace: LIMIT_BOUND.toString(),
      seedUtxo: treasury.walletParams.seedUtxo,
      settingsSeedUtxo: treasury.settingsUtxo.input,
    },
    roles: {
      locker: locker.address,
      beneficiary: beneficiary.address,
      memberB: memberB.address,
      memberC: memberC.address,
    },
    txs,
    rejections,
  };
  const deploymentsDir = resolve(repoRoot, "deployments");
  mkdirSync(deploymentsDir, { recursive: true });
  writeFileSync(
    resolve(deploymentsDir, "devnet-day2.json"),
    JSON.stringify(record, null, 2),
  );
  const webPublic = resolve(repoRoot, "web", "public");
  mkdirSync(webPublic, { recursive: true });
  writeFileSync(resolve(webPublic, "deployments.json"), JSON.stringify(record, null, 2));

  log("DAY2 E2E OK", "treasury -> vesting -> milestone -> recovery round-trip proven on Yaci devnet");
}

main().catch((err) => {
  console.error("[vestflow-day2] FAILED:", err instanceof Error ? err.message : err);
  process.exit(1);
});
