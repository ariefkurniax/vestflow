/**
 * VestFlow preprod deployment run: the same composition proven on the
 * local Yaci devnet, landed on Cardano preprod (the hackathon's
 * "deploy to preprod" requirement).
 *
 *   settings 2-of-3 launch -> smart_wallet mint (spending limit 50 tADA)
 *   -> deposit 120 tADA -> Spend 30 tADA (2 signatures)
 *   -> vesting lock 30 tADA / 600s -> partial claim -> full claim
 *   -> milestone escrow 10 tADA: early release REJECTED, release lands
 *   -> over-limit spend (60 tADA) REJECTED by the spending-limit script
 *   -> reclaim escrow 5 tADA -> reclaim lands
 *   -> recovery vault 5 tADA -> cancel after recoveryTime lands
 *
 * Provider: Blockfrost preprod when BLOCKFROST_PROJECT_ID is set,
 * otherwise the public Koios preprod API (no account needed).
 * Demeter Flexible (participant program) can replace either by
 * pointing BLOCKFROST_PROJECT_ID at a Demeter Blockfrost-compatible
 * key — the builder code paths are identical.
 *
 * Wallets: throwaway preprod mnemonics in off-chain/.env.local
 * (gitignored), generated on first run. Fund the printed locker
 * address from the official Cardano testnet faucet
 * (https://docs.cardano.org/cardano-testnets/tools/faucet/, preprod)
 * with >= 250 tADA, then re-run.
 *
 * Run:  npx tsx src/preprod-deploy.ts [--address-only]
 * Writes deployments/preprod.json (script addresses, policy IDs, txs).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildCancelTx,
  buildClaimTx,
  buildLaunchTx,
  buildLockTx,
  buildWalletDepositTx,
  buildWalletMintTx,
  buildWalletSpendTx,
  lovelaceSpendingLimitScript,
  requiredRemainder,
  SETTINGS_TOKEN_NAME,
  settingsScript,
  settingsScriptAddress,
  smartWalletScript,
  smartWalletScriptAddress,
  vestedQuantity,
  vestingScript,
  vestingScriptAddress,
  walletConfigToData,
  type SettingsDatum,
  type SettingsParams,
  type VestingDatum,
  type WalletConfig,
  type WalletDatum,
  type WalletParams,
} from "@contracts-library/meshjs";
import {
  BlockfrostProvider,
  deserializeAddress,
  KoiosProvider,
  MeshTxBuilder,
  MeshWallet,
  resolveScriptHash,
  SLOT_CONFIG_NETWORK,
  type UTxO,
} from "@meshsdk/core";
import {
  buildMilestoneLockTx,
  buildMilestoneReclaimTx,
  buildMilestoneReleaseTx,
  milestoneEscrowAddress,
  milestoneEscrowScriptHash,
  type MilestoneDatum,
} from "./milestone-escrow.js";
import { ADA, computeChangeAmount, firstSlotAtOrAfter } from "./vestflow-core.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const WALLET_TOKEN_NAME = "56455354464c4f57"; // hex "VESTFLOW"
const LIMIT_BOUND = 50n * ADA;
const SLOT_CONFIG = SLOT_CONFIG_NETWORK.preprod;

type Provider = BlockfrostProvider | KoiosProvider;

function log(step: string, detail = "") {
  console.log(`[vestflow-preprod] ${step}${detail ? ` — ${detail}` : ""}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeProvider(): Provider {
  const key = process.env.BLOCKFROST_PROJECT_ID;
  if (key) {
    log("provider", "Blockfrost preprod");
    return new BlockfrostProvider(key);
  }
  log("provider", "Koios preprod (public API)");
  const provider = new KoiosProvider("preprod");
  // Mesh's KoiosProvider does not implement fetchCostModels, and its
  // default cost models do not match preprod's live ones (the ledger
  // rejects script txs with ScriptIntegrityHashMismatch). Koios'
  // epoch_params carries the live ordered cost-model arrays.
  const patch = provider as unknown as Record<string, () => Promise<unknown>>;
  // Pad evaluated budgets +30%: the builder finalises fee/change after
  // evaluation, so the submitted TxInfo costs slightly more than the
  // evaluated one (observed on devnet and preprod: cpu overspend 71k).
  const origEvaluate = provider.evaluateTx.bind(provider);
  patch.evaluateTx = async (...args: unknown[]) => {
    const results = (await origEvaluate(
      args[0] as string,
      args[1] as never,
      args[2] as never,
    )) as Array<{ tag: string; index: number; budget: { mem: number; steps: number } }>;
    return results.map((r) => ({
      ...r,
      budget: {
        mem: Math.ceil(r.budget.mem * 1.3) + 5_000,
        steps: Math.ceil(r.budget.steps * 1.3) + 500_000,
      },
    }));
  };
  let cached: [number[], number[], number[]] | null = null;
  patch.fetchCostModels = async () => {
    if (cached) return cached;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const tip = (await httpsJson("https://preprod.koios.rest/api/v1/tip")) as Array<{
          epoch_no: number;
        }>;
        const rows = (await httpsJson(
          `https://preprod.koios.rest/api/v1/epoch_params?epoch_no=eq.${tip[0].epoch_no}`,
        )) as Array<{
          cost_models: { PlutusV1: number[]; PlutusV2: number[]; PlutusV3: number[] };
        }>;
        const cm = rows[0].cost_models;
        cached = [cm.PlutusV1, cm.PlutusV2, cm.PlutusV3];
        log("cost models", `live preprod models fetched (V3 ${cm.PlutusV3.length} params)`);
        return cached;
      } catch (err) {
        lastErr = err;
        await sleep(8000);
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error("cost model fetch failed");
  };
  return provider;
}

function loadEnvLocal(): Record<string, string> {
  const path = resolve(here, "..", ".env.local");
  const env: Record<string, string> = {};
  if (existsSync(path)) {
    for (const line of readFileSync(path, "utf-8").split("\n")) {
      const m = line.match(/^([A-Z_]+)=(.*)$/);
      if (m) env[m[1]] = m[2].trim();
    }
  }
  let dirty = false;
  for (const key of [
    "PREPROD_MNEMONIC",
    "PREPROD_MEMBER_B_MNEMONIC",
    "PREPROD_MEMBER_C_MNEMONIC",
    "PREPROD_BENEFICIARY_MNEMONIC",
  ]) {
    if (!env[key]) {
      env[key] = (MeshWallet.brew() as string[]).join(" ");
      dirty = true;
    }
  }
  if (dirty) {
    writeFileSync(
      path,
      Object.entries(env)
        .map(([k, v]) => `${k}=${v}`)
        .join("\n") + "\n",
    );
    log("wallets", `generated throwaway preprod mnemonics in off-chain/.env.local`);
  }
  return env;
}

interface PAccount {
  wallet: MeshWallet;
  address: string;
  keyHash: string;
}

async function account(provider: Provider, mnemonic: string): Promise<PAccount> {
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: mnemonic.split(" ") },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  const { pubKeyHash } = deserializeAddress(address);
  return { wallet, address, keyHash: pubKeyHash };
}

function lovelaceOf(utxo: UTxO): bigint {
  return BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
}

async function balanceOf(provider: Provider, address: string): Promise<bigint> {
  const utxos = await provider.fetchAddressUTxOs(address);
  return utxos.reduce((s, u) => s + lovelaceOf(u), 0n);
}

// curl subprocess: both the global fetch (XHR shim in this dependency
// tree) and node:https hang up against Koios from this VM, while curl
// is reliable. Only used for tip + cost-model reads.
async function httpsJson(url: string): Promise<unknown> {
  const { execFileSync } = await import("node:child_process");
  const body = execFileSync("curl", ["-s", "-m", "20", "--retry", "2", url], {
    encoding: "utf-8",
  });
  return JSON.parse(body) as unknown;
}

async function chainNowMs(provider: Provider): Promise<number> {
  if (provider instanceof BlockfrostProvider) {
    const tip = await provider.fetchLatestBlock();
    return Number(tip.time) * 1000;
  }
  const tip = (await httpsJson("https://preprod.koios.rest/api/v1/tip")) as Array<{
    block_time: number;
  }>;
  return tip[0].block_time * 1000;
}

async function waitUntilChainTimeMs(provider: Provider, targetMs: number, timeoutMs = 900_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await chainNowMs(provider)) >= targetMs) return;
    await sleep(10_000);
  }
  throw new Error(`preprod did not reach time ${targetMs} within ${timeoutMs}ms`);
}

async function waitForTx(provider: Provider, txHash: string, timeoutMs = 600_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const outs = await provider.fetchUTxOs(txHash);
      if (outs.length > 0) return;
    } catch {
      // not indexed yet
    }
    await sleep(8_000);
  }
  throw new Error(`tx ${txHash} not on-chain within ${timeoutMs}ms`);
}

async function scriptOutputOf(provider: Provider, txHash: string, addr: string): Promise<UTxO> {
  const outs = await provider.fetchUTxOs(txHash);
  const found = outs.find((u) => u.output.address === addr);
  if (!found) throw new Error(`no script output at ${addr} in ${txHash}`);
  return found;
}

function newTxBuilder(provider: Provider): MeshTxBuilder {
  return new MeshTxBuilder({ fetcher: provider, submitter: provider, evaluator: provider });
}

async function collateralOf(acc: PAccount): Promise<UTxO> {
  return (await acc.wallet.getCollateral())[0];
}

/**
 * Submit with retries: the public Koios submit endpoint occasionally
 * returns 500s. A signed tx that actually landed is detected by its
 * hash instead of being resubmitted blindly.
 */
async function submitWithRetry(
  provider: Provider,
  acc: PAccount,
  signedTx: string,
): Promise<string> {
  const { resolveTxHash } = await import("@meshsdk/core");
  const txHash = resolveTxHash(signedTx);
  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await acc.wallet.submitTx(signedTx);
    } catch (err) {
      lastErr = err;
      try {
        const outs = await provider.fetchUTxOs(txHash);
        if (outs.length > 0) return txHash;
      } catch {
        // not landed (yet)
      }
      log("submit retry", `attempt ${attempt + 1} failed, backing off`);
      await sleep(10_000);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("submit failed after retries");
}

async function signSubmit(
  provider: Provider,
  acc: PAccount,
  tx: string,
): Promise<string> {
  return submitWithRetry(provider, acc, await acc.wallet.signTx(tx, true));
}

async function signSubmitMulti(
  provider: Provider,
  signers: PAccount[],
  tx: string,
): Promise<string> {
  let signed = tx;
  for (const s of signers) signed = await s.wallet.signTx(signed, true);
  return submitWithRetry(provider, signers[0], signed);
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

async function transfer(
  provider: Provider,
  from: PAccount,
  to: string,
  lovelace: bigint,
): Promise<string> {
  const tx = await newTxBuilder(provider)
    .txOut(to, [{ unit: "lovelace", quantity: lovelace.toString() }])
    .selectUtxosFrom(await from.wallet.getUtxos())
    .changeAddress(from.address)
    .complete();
  const hash = await signSubmit(provider, from, tx);
  await waitForTx(provider, hash);
  return hash;
}

async function main() {
  const provider = makeProvider();
  const env = loadEnvLocal();
  const locker = await account(provider, env.PREPROD_MNEMONIC);
  const memberB = await account(provider, env.PREPROD_MEMBER_B_MNEMONIC);
  const memberC = await account(provider, env.PREPROD_MEMBER_C_MNEMONIC);
  const beneficiary = await account(provider, env.PREPROD_BENEFICIARY_MNEMONIC);

  const balance = await balanceOf(provider, locker.address);
  log("locker", `${locker.address} balance=${balance} lovelace`);
  // Pre-fetch live cost models once so no script tx ever builds
  // against Mesh's defaults (integrity-hash mismatch on preprod).
  await (provider as unknown as { fetchCostModels: () => Promise<unknown> }).fetchCostModels();
  if (process.argv.includes("--address-only") || balance < 200n * ADA) {
    log(
      "funding needed",
      `send >= 250 preprod tADA to ${locker.address} via https://docs.cardano.org/cardano-testnets/tools/faucet/ (preprod), then re-run`,
    );
    if (!process.argv.includes("--address-only")) process.exit(2);
    return;
  }

  const txs: Record<string, string> = {};
  const rejections: Record<string, string> = {};
  const vestingAddr = vestingScriptAddress(0);
  const escrowAddr = milestoneEscrowAddress(0);

  // Fund member/beneficiary wallets for fees + collateral.
  for (const [name, acc] of [
    ["memberB", memberB],
    ["memberC", memberC],
    ["beneficiary", beneficiary],
  ] as const) {
    if ((await balanceOf(provider, acc.address)) < 15n * ADA) {
      txs[`fund_${name}`] = await transfer(provider, locker, acc.address, 20n * ADA);
      log(`funded ${name}`, txs[`fund_${name}`]);
    }
  }

  // Settings 2-of-3 + treasury mint with spending limit.
  const settingsSeed = (await locker.wallet.getUtxos()).find((u) => lovelaceOf(u) >= 5n * ADA)!;
  const settingsParams: SettingsParams = {
    seedUtxo: settingsSeed.input,
    proposeAuth: { kind: "key", hash: locker.keyHash },
    applyAuth: { kind: "key", hash: locker.keyHash },
    applyDelay: 4_000,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
  const settings = settingsScript(settingsParams);
  const settingsAddr = settingsScriptAddress(settings, 0);
  const settingsPolicy = resolveScriptHash(settings.code, settings.version);
  const config: WalletConfig = {
    members: [locker.keyHash, memberB.keyHash, memberC.keyHash],
    threshold: 2,
  };
  const settingsDatum: SettingsDatum = {
    current: walletConfigToData(config),
    next: null,
    nextApply: null,
  };
  const launchTx = await buildLaunchTx({
    txBuilder: newTxBuilder(provider),
    script: settings,
    seedUtxo: settingsSeed,
    datum: settingsDatum,
    outputIndex: 0,
    utxos: await locker.wallet.getUtxos(),
    changeAddress: locker.address,
    collateralUtxo: await collateralOf(locker),
    applyAuth: { kind: "key", hash: locker.keyHash },
    minUtxoLovelace: 3_000_000n,
    network: "preprod",
  });
  txs.settingsLaunch = await signSubmit(provider, locker, launchTx);
  await waitForTx(provider, txs.settingsLaunch);
  const settingsUtxo = await scriptOutputOf(provider, txs.settingsLaunch, settingsAddr);
  log("settings launched", txs.settingsLaunch);

  const walletSeed = (await locker.wallet.getUtxos()).find((u) => lovelaceOf(u) >= 5n * ADA)!;
  const walletParams: WalletParams = {
    seedUtxo: walletSeed.input,
    settingsPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: WALLET_TOKEN_NAME,
    admin: { kind: "key", hash: locker.keyHash },
  };
  const wallet = smartWalletScript(walletParams);
  const walletAddr = smartWalletScriptAddress(wallet, 0);
  const walletHash = resolveScriptHash(wallet.code, wallet.version);
  const limitScript = lovelaceSpendingLimitScript({
    wallet: { kind: "script", hash: walletHash },
    walletTokenName: WALLET_TOKEN_NAME,
    bound: Number(LIMIT_BOUND),
  });
  const limitHash = resolveScriptHash(limitScript.code, limitScript.version);
  const walletDatum: WalletDatum = {
    spenders: [{ scriptHash: limitHash, data: 0 }],
    depositors: [],
  };
  const mintTx = await buildWalletMintTx({
    txBuilder: newTxBuilder(provider),
    script: wallet,
    walletTokenName: WALLET_TOKEN_NAME,
    seedUtxo: walletSeed,
    datum: walletDatum,
    outputIndex: 0,
    utxos: await locker.wallet.getUtxos(),
    changeAddress: locker.address,
    collateralUtxo: await collateralOf(locker),
    admin: { kind: "key", hash: locker.keyHash },
    registerScripts: [limitScript],
    network: "preprod",
  });
  txs.walletMint = await signSubmit(provider, locker, mintTx);
  await waitForTx(provider, txs.walletMint);
  let walletUtxo = await scriptOutputOf(provider, txs.walletMint, walletAddr);
  log("treasury minted", `${txs.walletMint} wallet=${walletAddr}`);

  const depositTx = await buildWalletDepositTx({
    txBuilder: newTxBuilder(provider),
    script: wallet,
    walletUtxo,
    datum: walletDatum,
    deposit: [{ unit: "lovelace", quantity: (120n * ADA).toString() }],
    outputIndex: 0,
    utxos: await locker.wallet.getUtxos(),
    changeAddress: locker.address,
    collateralUtxo: await collateralOf(locker),
    network: "preprod",
  });
  txs.treasuryDeposit = await signSubmit(provider, locker, depositTx);
  await waitForTx(provider, txs.treasuryDeposit);
  walletUtxo = await scriptOutputOf(provider, txs.treasuryDeposit, walletAddr);
  log("treasury funded", `balance=${lovelaceOf(walletUtxo)}`);

  async function spend(signers: PAccount[], payout: bigint): Promise<string> {
    const changeAmount = computeChangeAmount(
      walletUtxo.output.amount,
      payout,
      walletHash + WALLET_TOKEN_NAME,
    );
    const tx = await buildWalletSpendTx({
      txBuilder: newTxBuilder(provider),
      script: wallet,
      walletUtxo,
      settingsUtxo,
      datum: walletDatum,
      payoutAddress: locker.address,
      payoutAmount: [{ unit: "lovelace", quantity: payout.toString() }],
      changeAmount,
      outputIndex: 0,
      utxos: await signers[0].wallet.getUtxos(),
      changeAddress: signers[0].address,
      collateralUtxo: await collateralOf(signers[0]),
      signers: signers.map((s) => s.keyHash),
      spenderScripts: [limitScript],
      network: "preprod",
    });
    const hash = await signSubmitMulti(provider, signers, tx);
    await waitForTx(provider, hash);
    walletUtxo = await scriptOutputOf(provider, hash, walletAddr);
    return hash;
  }

  txs.treasurySpend = await spend([locker, memberB], 30n * ADA);
  log("treasury spend landed", txs.treasurySpend);

  // Vesting vault 30 tADA / 600s.
  const startMs = await chainNowMs(provider);
  const endMs = startMs + 600_000;
  const datum: VestingDatum = {
    beneficiary: { kind: "key", hash: beneficiary.keyHash },
    locker: { kind: "key", hash: locker.keyHash },
    vesting: [{ policyId: "", assetName: "", total: 30n * ADA }],
    startTime: startMs,
    endTime: endMs,
    recoveryTime: endMs + 3_600_000,
  };
  const lockTx = await buildLockTx({
    txBuilder: newTxBuilder(provider),
    datum,
    utxos: await locker.wallet.getUtxos(),
    changeAddress: locker.address,
    networkId: 0,
  });
  txs.vestingLock = await signSubmit(provider, locker, lockTx);
  await waitForTx(provider, txs.vestingLock);
  let vestingUtxo = await scriptOutputOf(provider, txs.vestingLock, vestingAddr);
  log("vesting locked", txs.vestingLock);

  // Milestone escrow 10 tADA, unlock +180s.
  const escrowNow = await chainNowMs(provider);
  const milestone: MilestoneDatum = {
    locker: locker.keyHash,
    beneficiary: beneficiary.keyHash,
    unlockTime: escrowNow + 180_000,
    reclaimTime: escrowNow + 3_600_000,
  };
  const escrowLockTx = await buildMilestoneLockTx({
    txBuilder: newTxBuilder(provider),
    datum: milestone,
    lovelace: 10n * ADA,
    utxos: await locker.wallet.getUtxos(),
    changeAddress: locker.address,
  });
  txs.milestoneLock = await signSubmit(provider, locker, escrowLockTx);
  await waitForTx(provider, txs.milestoneLock);
  const escrowUtxo = await scriptOutputOf(provider, txs.milestoneLock, escrowAddr);
  log("milestone escrow locked", txs.milestoneLock);

  const nowSlot = firstSlotAtOrAfter(await chainNowMs(provider), SLOT_CONFIG);
  rejections.earlyMilestoneRelease = await expectRejected("early milestone release", async () =>
    buildMilestoneReleaseTx({
      txBuilder: newTxBuilder(provider),
      escrowUtxo,
      datum: milestone,
      utxos: await locker.wallet.getUtxos(),
      collateralUtxo: await collateralOf(locker),
      lockerAddress: locker.address,
      beneficiaryAddress: beneficiary.address,
      slotConfig: SLOT_CONFIG,
      invalidBeforeSlotOverride: nowSlot,
    }),
  );
  rejections.overLimitSpend = await expectRejected("over-limit treasury spend", () =>
    spend([locker, memberB], 60n * ADA),
  );

  // Recovery vault 5 tADA (window 120s, recovery +240s) + reclaim escrow.
  const recStart = await chainNowMs(provider);
  const recDatum: VestingDatum = {
    beneficiary: { kind: "key", hash: beneficiary.keyHash },
    locker: { kind: "key", hash: locker.keyHash },
    vesting: [{ policyId: "", assetName: "", total: 5n * ADA }],
    startTime: recStart,
    endTime: recStart + 120_000,
    recoveryTime: recStart + 240_000,
  };
  const recLockTx = await buildLockTx({
    txBuilder: newTxBuilder(provider),
    datum: recDatum,
    utxos: await locker.wallet.getUtxos(),
    changeAddress: locker.address,
    networkId: 0,
  });
  txs.recoveryLock = await signSubmit(provider, locker, recLockTx);
  await waitForTx(provider, txs.recoveryLock);
  const recUtxo = await scriptOutputOf(provider, txs.recoveryLock, vestingAddr);

  const reclaimNow = await chainNowMs(provider);
  const reclaimDatum: MilestoneDatum = {
    locker: locker.keyHash,
    beneficiary: beneficiary.keyHash,
    unlockTime: reclaimNow + 120_000,
    reclaimTime: reclaimNow + 300_000,
  };
  const reclaimLockTx = await buildMilestoneLockTx({
    txBuilder: newTxBuilder(provider),
    datum: reclaimDatum,
    lovelace: 5n * ADA,
    utxos: await locker.wallet.getUtxos(),
    changeAddress: locker.address,
  });
  txs.reclaimEscrowLock = await signSubmit(provider, locker, reclaimLockTx);
  await waitForTx(provider, txs.reclaimEscrowLock);
  const reclaimUtxo = await scriptOutputOf(provider, txs.reclaimEscrowLock, escrowAddr);
  log("recovery vault + reclaim escrow locked", `${txs.recoveryLock} ${txs.reclaimEscrowLock}`);

  // Partial claim at ~50%.
  log("waiting for partial-claim point", `${startMs + 300_000}`);
  await waitUntilChainTimeMs(provider, startMs + 300_000);
  const claimNow = await chainNowMs(provider);
  const claimTx = await buildClaimTx({
    txBuilder: newTxBuilder(provider),
    vestingUtxo,
    datum,
    now: claimNow,
    beneficiaryAddress: beneficiary.address,
    collateralUtxo: await collateralOf(beneficiary),
    utxos: await beneficiary.wallet.getUtxos(),
    network: "preprod",
  });
  txs.vestingPartialClaim = await signSubmit(provider, beneficiary, claimTx);
  await waitForTx(provider, txs.vestingPartialClaim);
  vestingUtxo = await scriptOutputOf(provider, txs.vestingPartialClaim, vestingAddr);
  const required = requiredRemainder(datum, claimNow)[0];
  if (lovelaceOf(vestingUtxo) < required.total) {
    throw new Error("continuation holds less than the required remainder");
  }
  log(
    "partial claim landed",
    `${txs.vestingPartialClaim} vested=${vestedQuantity(30n * ADA, startMs, endMs, claimNow)} continuation=${lovelaceOf(vestingUtxo)}`,
  );

  // Milestone release after unlock.
  await waitUntilChainTimeMs(provider, milestone.unlockTime + 5_000);
  const releaseTx = await buildMilestoneReleaseTx({
    txBuilder: newTxBuilder(provider),
    escrowUtxo,
    datum: milestone,
    utxos: await locker.wallet.getUtxos(),
    collateralUtxo: await collateralOf(locker),
    lockerAddress: locker.address,
    beneficiaryAddress: beneficiary.address,
    slotConfig: SLOT_CONFIG,
  });
  txs.milestoneRelease = await signSubmit(provider, locker, releaseTx);
  await waitForTx(provider, txs.milestoneRelease);
  log("milestone released", txs.milestoneRelease);

  // Full claim + cancel + reclaim past their gates.
  await waitUntilChainTimeMs(
    provider,
    Math.max(endMs, recDatum.recoveryTime, reclaimDatum.reclaimTime) + 5_000,
  );
  const finalTx = await buildClaimTx({
    txBuilder: newTxBuilder(provider),
    vestingUtxo,
    datum,
    now: await chainNowMs(provider),
    beneficiaryAddress: beneficiary.address,
    collateralUtxo: await collateralOf(beneficiary),
    utxos: await beneficiary.wallet.getUtxos(),
    network: "preprod",
  });
  txs.vestingFullClaim = await signSubmit(provider, beneficiary, finalTx);
  await waitForTx(provider, txs.vestingFullClaim);
  const finalOuts = await provider.fetchUTxOs(txs.vestingFullClaim);
  if (finalOuts.some((u) => u.output.address === vestingAddr)) {
    throw new Error("full claim after endTime must not leave a continuation");
  }
  log("full claim landed", txs.vestingFullClaim);

  const cancelTx = await buildCancelTx({
    txBuilder: newTxBuilder(provider),
    vestingUtxo: recUtxo,
    datum: recDatum,
    now: await chainNowMs(provider),
    lockerAddress: locker.address,
    collateralUtxo: await collateralOf(locker),
    utxos: await locker.wallet.getUtxos(),
    network: "preprod",
  });
  txs.recoveryCancel = await signSubmit(provider, locker, cancelTx);
  await waitForTx(provider, txs.recoveryCancel);
  log("recovery cancel landed", txs.recoveryCancel);

  const reclaimTx = await buildMilestoneReclaimTx({
    txBuilder: newTxBuilder(provider),
    escrowUtxo: reclaimUtxo,
    datum: reclaimDatum,
    utxos: await locker.wallet.getUtxos(),
    collateralUtxo: await collateralOf(locker),
    lockerAddress: locker.address,
    beneficiaryAddress: beneficiary.address,
    slotConfig: SLOT_CONFIG,
  });
  txs.milestoneReclaim = await signSubmit(provider, locker, reclaimTx);
  await waitForTx(provider, txs.milestoneReclaim);
  log("milestone reclaim landed", txs.milestoneReclaim);

  const vesting = vestingScript();
  const record = {
    network: "preprod",
    networkId: 0,
    generatedAt: new Date().toISOString(),
    provider: process.env.BLOCKFROST_PROJECT_ID ? "blockfrost" : "koios",
    scriptAddresses: {
      linearVesting: vestingAddr,
      milestoneEscrow: escrowAddr,
      settings: settingsAddr,
      smartWallet: walletAddr,
    },
    policyIds: {
      linearVestingScriptHash: resolveScriptHash(vesting.code, vesting.version),
      milestoneEscrowScriptHash: milestoneEscrowScriptHash(),
      settings: settingsPolicy,
      smartWallet: walletHash,
      spendingLimitScriptHash: limitHash,
    },
    walletTokenName: WALLET_TOKEN_NAME,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    treasury: {
      threshold: 2,
      members: config.members,
      admin: locker.keyHash,
      limitBoundLovelace: LIMIT_BOUND.toString(),
      seedUtxo: walletParams.seedUtxo,
    },
    roles: {
      locker: locker.address,
      beneficiary: beneficiary.address,
      memberB: memberB.address,
      memberC: memberC.address,
    },
    txs,
    rejections,
    explorer: "https://preprod.cardanoscan.io/transaction/",
  };
  const deploymentsDir = resolve(repoRoot, "deployments");
  mkdirSync(deploymentsDir, { recursive: true });
  writeFileSync(resolve(deploymentsDir, "preprod.json"), JSON.stringify(record, null, 2));
  log("PREPROD DEPLOY OK", "deployments/preprod.json written");
}

main().catch((err) => {
  console.error("[vestflow-preprod] FAILED:", err instanceof Error ? err.message : err);
  process.exit(1);
});
