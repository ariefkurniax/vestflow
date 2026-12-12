/**
 * Prepare the web frontend to run against Cardano preprod, and prove
 * the preprod state the UI will read is really there.
 *
 *   npx tsx src/web-preprod.ts           # prepare + smoke-check
 *   npx tsx src/web-preprod.ts --proof   # + fresh vault lock/claims
 *
 * What it does:
 *  1. Reads deployments/preprod.json (written by preprod-deploy.ts).
 *     If treasury.seedUtxo is missing (older record), recovers it:
 *     the seed is one input of the wallet-mint tx, identified by
 *     rebuilding the smart-wallet script for each candidate input
 *     until the script hash matches the recorded policy ID. The
 *     recovered seed (public chain data) is written back.
 *  2. Writes the frontend runtime state (both gitignored):
 *     web/public/deployments.json  — the preprod record
 *     web/public/demo-wallets.json — role mnemonics from
 *       off-chain/.env.local (throwaway preprod wallets; the UI
 *       signs with them in demo mode, same as on the devnet)
 *  3. Smoke-checks through the same Koios provider class the UI
 *     uses: tip, role balances, treasury/settings UTxOs present,
 *     vesting + milestone script addresses readable.
 *  4. With --proof: locks a fresh 6 tADA vesting vault (240s
 *     window) from the locker wallet, partial-claims mid-window and
 *     full-claims after the end, through the exact
 *     @contracts-library/meshjs builders the frontend calls, and
 *     records the tx hashes in deployments/preprod.json
 *     (txs.day3*). The dashboard then shows this vault's schedule.
 *
 * Then run the UI with one command from the repo root:
 *   just frontend-preprod
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildClaimTx,
  buildLockTx,
  requiredRemainder,
  smartWalletScript,
  vestedQuantity,
  vestingScriptAddress,
  type VestingDatum,
  type WalletParams,
} from "@contracts-library/meshjs";
import {
  deserializeAddress,
  KoiosProvider,
  MeshTxBuilder,
  MeshWallet,
  resolveScriptHash,
  resolveTxHash,
  type UTxO,
} from "@meshsdk/core";
import { ADA, decodeVestingDatum } from "./vestflow-core.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function log(step: string, detail = "") {
  console.log(`[vestflow-web-preprod] ${step}${detail ? ` — ${detail}` : ""}`);
}

// curl subprocess for Koios REST reads (same reason as
// preprod-deploy.ts: node fetch hangs against Koios from some VMs).
function koiosJson(path: string, postBody?: unknown): unknown {
  const args = ["-s", "-m", "30", "--retry", "2"];
  if (postBody !== undefined) {
    args.push("-X", "POST", "-H", "Content-Type: application/json", "-d", JSON.stringify(postBody));
  }
  args.push(`https://preprod.koios.rest/api/v1/${path}`);
  return JSON.parse(execFileSync("curl", args, { encoding: "utf-8" })) as unknown;
}

function makeProvider(): KoiosProvider {
  const provider = new KoiosProvider("preprod");
  const patch = provider as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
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
    const tip = koiosJson("tip") as Array<{ epoch_no: number }>;
    const rows = koiosJson(`epoch_params?epoch_no=eq.${tip[0].epoch_no}`) as Array<{
      cost_models: { PlutusV1: number[]; PlutusV2: number[]; PlutusV3: number[] };
    }>;
    const cm = rows[0].cost_models;
    cached = [cm.PlutusV1, cm.PlutusV2, cm.PlutusV3];
    return cached;
  };
  return provider;
}

function loadEnvLocal(): Record<string, string> {
  const path = resolve(here, "..", ".env.local");
  if (!existsSync(path)) {
    throw new Error("off-chain/.env.local not found — run deploy-preprod first");
  }
  const env: Record<string, string> = {};
  for (const line of readFileSync(path, "utf-8").split("\n")) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m) env[m[1]] = m[2].trim();
  }
  return env;
}

interface PreprodRecord {
  network: string;
  scriptAddresses: Record<string, string>;
  policyIds: Record<string, string>;
  walletTokenName: string;
  settingsTokenName: string;
  treasury: {
    threshold: number;
    members: string[];
    admin: string;
    limitBoundLovelace: string;
    seedUtxo?: { txHash: string; outputIndex: number };
  };
  roles: Record<string, string>;
  txs: Record<string, string>;
  [k: string]: unknown;
}

function recoverSeedUtxo(record: PreprodRecord): { txHash: string; outputIndex: number } {
  const mintTx = record.txs.walletMint;
  const info = koiosJson("tx_info", { _tx_hashes: [mintTx], _inputs: true }) as Array<{
    inputs: Array<{ tx_hash: string; tx_index: number }>;
  }>;
  const inputs = info[0]?.inputs ?? [];
  for (const input of inputs) {
    const params: WalletParams = {
      seedUtxo: { txHash: input.tx_hash, outputIndex: input.tx_index },
      settingsPolicy: record.policyIds.settings,
      settingsTokenName: record.settingsTokenName,
      walletTokenName: record.walletTokenName,
      admin: { kind: "key", hash: record.treasury.admin },
    };
    const hash = resolveScriptHash(
      smartWalletScript(params).code,
      smartWalletScript(params).version,
    );
    if (hash === record.policyIds.smartWallet) {
      return params.seedUtxo;
    }
  }
  throw new Error(`seed UTxO not recoverable from walletMint inputs (${inputs.length} tried)`);
}

const lovelaceOf = (u: UTxO) =>
  BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");

async function waitForTx(provider: KoiosProvider, txHash: string): Promise<void> {
  const deadline = Date.now() + 600_000;
  while (Date.now() < deadline) {
    try {
      if ((await provider.fetchUTxOs(txHash)).length > 0) return;
    } catch {
      // not indexed yet
    }
    await sleep(8_000);
  }
  throw new Error(`tx ${txHash} not on-chain within 600s`);
}

async function main() {
  const proof = process.argv.includes("--proof");
  const recordPath = resolve(repoRoot, "deployments", "preprod.json");
  const record = JSON.parse(readFileSync(recordPath, "utf-8")) as PreprodRecord;
  if (record.network !== "preprod") throw new Error("deployments/preprod.json is not preprod");

  if (!record.treasury.seedUtxo) {
    record.treasury.seedUtxo = recoverSeedUtxo(record);
    writeFileSync(recordPath, JSON.stringify(record, null, 2) + "\n");
    log("seedUtxo recovered", `${record.treasury.seedUtxo.txHash}#${record.treasury.seedUtxo.outputIndex}`);
  }

  const env = loadEnvLocal();
  const roleKeys: Record<string, string> = {
    locker: "PREPROD_MNEMONIC",
    beneficiary: "PREPROD_BENEFICIARY_MNEMONIC",
    memberB: "PREPROD_MEMBER_B_MNEMONIC",
    memberC: "PREPROD_MEMBER_C_MNEMONIC",
  };
  const demoWallets: Record<string, string[]> = {};
  for (const [role, key] of Object.entries(roleKeys)) {
    if (!env[key]) throw new Error(`${key} missing in off-chain/.env.local`);
    demoWallets[role] = env[key].split(" ");
  }

  const publicDir = resolve(repoRoot, "web", "public");
  mkdirSync(publicDir, { recursive: true });
  writeFileSync(resolve(publicDir, "deployments.json"), JSON.stringify(record, null, 2) + "\n");
  writeFileSync(resolve(publicDir, "demo-wallets.json"), JSON.stringify(demoWallets) + "\n");
  log("web state written", "web/public/deployments.json + demo-wallets.json (gitignored)");

  // Smoke-check through the UI's provider class.
  const provider = makeProvider();
  const tip = koiosJson("tip") as Array<{ abs_slot: number; block_time: number; epoch_no: number }>;
  log("preprod tip", `slot ${tip[0].abs_slot} epoch ${tip[0].epoch_no}`);
  for (const [role, addr] of Object.entries(record.roles)) {
    const utxos = await provider.fetchAddressUTxOs(addr);
    const bal = utxos.reduce((s, u) => s + lovelaceOf(u), 0n);
    log(`role ${role}`, `${Number(bal) / 1e6} tADA, ${utxos.length} UTxOs`);
    if (bal === 0n) throw new Error(`role ${role} has no preprod funds`);
  }
  const treasuryUtxos = await provider.fetchAddressUTxOs(record.scriptAddresses.smartWallet);
  const nftUnit = record.policyIds.smartWallet + record.walletTokenName;
  if (!treasuryUtxos.some((u) => u.output.amount.some((a) => a.unit === nftUnit))) {
    throw new Error("treasury wallet UTxO not found on preprod");
  }
  log("treasury", `${treasuryUtxos.length} UTxO(s), wallet NFT present`);
  const settingsUtxos = await provider.fetchAddressUTxOs(record.scriptAddresses.settings);
  const settingsNft = record.policyIds.settings + record.settingsTokenName;
  if (!settingsUtxos.some((u) => u.output.amount.some((a) => a.unit === settingsNft))) {
    throw new Error("settings UTxO not found on preprod");
  }
  log("settings", "config UTxO present");
  const vestingUtxos = await provider.fetchAddressUTxOs(record.scriptAddresses.linearVesting);
  log("linear_vesting", `${vestingUtxos.length} UTxO(s) at script address (all users)`);
  log("SMOKE OK", "frontend preprod state is live; run: just frontend-preprod");

  if (!proof) return;

  // Fresh vault proof through the frontend's builder code paths.
  async function account(mnemonic: string) {
    const wallet = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words: mnemonic.split(" ") },
    });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    return { wallet, address, keyHash: deserializeAddress(address).pubKeyHash };
  }
  const locker = await account(env.PREPROD_MNEMONIC);
  const beneficiary = await account(env.PREPROD_BENEFICIARY_MNEMONIC);
  if (locker.address !== record.roles.locker) throw new Error("locker wallet mismatch");
  const newTxBuilder = () =>
    new MeshTxBuilder({ fetcher: provider, submitter: provider, evaluator: provider });
  async function signSubmit(acc: Awaited<ReturnType<typeof account>>, tx: string) {
    const signed = await acc.wallet.signTx(tx, true);
    const hash = resolveTxHash(signed);
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        return await acc.wallet.submitTx(signed);
      } catch (err) {
        try {
          if ((await provider.fetchUTxOs(hash)).length > 0) return hash;
        } catch {
          // not landed yet
        }
        if (attempt === 3) throw err;
        await sleep(10_000);
      }
    }
    return hash;
  }
  const chainNowMs = () =>
    (koiosJson("tip") as Array<{ block_time: number }>)[0].block_time * 1000;
  const vestingAddr = vestingScriptAddress(0);
  if (vestingAddr !== record.scriptAddresses.linearVesting) {
    throw new Error("vesting script address mismatch");
  }

  // Resume an interrupted proof: partial claim landed but the full
  // claim did not. The datum is read back from the continuation
  // UTxO's inline datum, exactly like the frontend dashboard does.
  if (record.txs.day3PartialClaim && !record.txs.day3FullClaim) {
    const outs = await provider.fetchUTxOs(record.txs.day3PartialClaim);
    const vault = outs.find((u) => u.output.address === vestingAddr);
    if (!vault?.output.plutusData) throw new Error("day3 continuation UTxO not found");
    const datum = decodeVestingDatum(String(vault.output.plutusData));
    const now = Math.max(chainNowMs(), datum.endTime + 20_000);
    while (chainNowMs() < now) await sleep(10_000);
    const tx = await buildClaimTx({
      txBuilder: newTxBuilder(),
      vestingUtxo: vault,
      datum,
      now: chainNowMs(),
      beneficiaryAddress: beneficiary.address,
      collateralUtxo: (await beneficiary.wallet.getCollateral())[0],
      utxos: await beneficiary.wallet.getUtxos(),
      network: "preprod",
    });
    record.txs.day3FullClaim = await signSubmit(beneficiary, tx);
    await waitForTx(provider, record.txs.day3FullClaim);
    const finalOuts = await provider.fetchUTxOs(record.txs.day3FullClaim);
    if (finalOuts.some((u) => u.output.address === vestingAddr)) {
      throw new Error("full claim left a continuation UTxO");
    }
    writeFileSync(recordPath, JSON.stringify(record, null, 2) + "\n");
    writeFileSync(resolve(publicDir, "deployments.json"), JSON.stringify(record, null, 2) + "\n");
    log("PROOF OK (resumed)", `full claim landed ${record.txs.day3FullClaim}`);
    return;
  }

  const startMs = chainNowMs();
  const endMs = startMs + 240_000;
  const datum: VestingDatum = {
    beneficiary: { kind: "key", hash: beneficiary.keyHash },
    locker: { kind: "key", hash: locker.keyHash },
    vesting: [{ policyId: "", assetName: "", total: 6n * ADA }],
    startTime: startMs,
    endTime: endMs,
    recoveryTime: endMs + 3_600_000,
  };
  const lockTx = await buildLockTx({
    txBuilder: newTxBuilder(),
    datum,
    utxos: await locker.wallet.getUtxos(),
    changeAddress: locker.address,
    networkId: 0,
  });
  record.txs.day3VaultLock = await signSubmit(locker, lockTx);
  await waitForTx(provider, record.txs.day3VaultLock);
  log("day3 vault locked 6 tADA / 240s", record.txs.day3VaultLock);
  writeFileSync(recordPath, JSON.stringify(record, null, 2) + "\n");

  async function claim(label: string, atMs: number): Promise<string> {
    while (chainNowMs() < atMs) await sleep(10_000);
    const outs = await provider.fetchUTxOs(
      label === "partial" ? record.txs.day3VaultLock : record.txs.day3PartialClaim,
    );
    const vault = outs.find((u) => u.output.address === vestingAddr);
    if (!vault) throw new Error(`vault UTxO not found for ${label} claim`);
    const now = chainNowMs();
    const vested = vestedQuantity(datum.vesting[0].total, datum.startTime, datum.endTime, now);
    const remainder = requiredRemainder(datum, now)[0]?.total ?? 0n;
    log(`${label} claim`, `vested=${vested} requiredRemainder=${remainder} locked=${lovelaceOf(vault)}`);
    const tx = await buildClaimTx({
      txBuilder: newTxBuilder(),
      vestingUtxo: vault,
      datum,
      now,
      beneficiaryAddress: beneficiary.address,
      collateralUtxo: (await beneficiary.wallet.getCollateral())[0],
      utxos: await beneficiary.wallet.getUtxos(),
      network: "preprod",
    });
    const hash = await signSubmit(beneficiary, tx);
    await waitForTx(provider, hash);
    log(`${label} claim landed`, hash);
    return hash;
  }

  record.txs.day3PartialClaim = await claim("partial", startMs + 120_000);
  writeFileSync(recordPath, JSON.stringify(record, null, 2) + "\n");
  record.txs.day3FullClaim = await claim("full", endMs + 20_000);
  writeFileSync(recordPath, JSON.stringify(record, null, 2) + "\n");
  writeFileSync(resolve(publicDir, "deployments.json"), JSON.stringify(record, null, 2) + "\n");
  log("PROOF OK", "fresh preprod vault locked, partial + full claim landed");
}

main().catch((err) => {
  console.error("[vestflow-web-preprod] FAILED:", err instanceof Error ? err.message : err);
  process.exit(1);
});
