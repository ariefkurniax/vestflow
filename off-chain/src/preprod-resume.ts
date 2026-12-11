/**
 * Resume a preprod deployment run that stopped at the final milestone
 * reclaim (Koios submit 500s / stale UTxO reads). Rebuilds the reclaim
 * from live chain state — the escrow UTxO and datum are recovered from
 * the reclaim-escrow lock transaction — then writes
 * deployments/preprod.json with the full transaction record.
 *
 * Run:  npx tsx src/preprod-resume.ts
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  vestingScript,
  vestingScriptAddress,
} from "@contracts-library/meshjs";
import {
  deserializeAddress,
  KoiosProvider,
  MeshTxBuilder,
  MeshWallet,
  resolveScriptHash,
  resolveTxHash,
  SLOT_CONFIG_NETWORK,
  type UTxO,
} from "@meshsdk/core";
import {
  buildMilestoneReclaimTx,
  milestoneEscrowAddress,
  milestoneEscrowScriptHash,
} from "./milestone-escrow.js";
import { decodeMilestoneDatum } from "./vestflow-core.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const SLOT_CONFIG = SLOT_CONFIG_NETWORK.preprod;
const WALLET_TOKEN_NAME = "56455354464c4f57";
const SETTINGS_TOKEN_NAME = "73657474696e6773";

// Transaction hashes from the interrupted run (preprod-deploy.ts log).
const TXS: Record<string, string> = {
  fund_memberB: "75dab5a7f9e060ba8988816fc17d0e7fba541e45e55534752a4ca62a4a6d917c",
  fund_memberC: "c002162c76f3274d68cf2625d027c9b56eaed10cf71fedf2b0b9c063018587eb",
  fund_beneficiary: "e0a78af3e1a99e15ef847aa601aef90e4ee2a461f83a36b33705f04f34a7fb2e",
  settingsLaunch: "319a444d72996fe4578c5b9b0fc3bec4eca496f8985dcf3fa653858a500ba378",
  walletMint: "911c0dd20641140008f3f4763b61387227e2811ff5d8f41e9332264b4700e613",
  treasurySpend: "fbdfc9da53c27b2617b1b931ed5cff4505590ca676287fbdea7e318fd3b72169",
  vestingLock: "d7e8014650582a53fe09a1a55b0c06c759aaa401890b6449983699d3a0d7fc0c",
  milestoneLock: "323c76cb06a93e593c87259de0861159c054ba099af1f37caf4689316c1997a6",
  recoveryLock: "8f8cc170a8c126f116196a4b17c2df0b6c615f2719cb2b73845adb87b62f53db",
  reclaimEscrowLock: "e4cd936b82fcfd993e90ec409dea7d0b8414539011d2b530d4966eddcdca5e63",
  vestingPartialClaim: "90ddcd5ef41b01ca7b2ed8c3d2bbd8211af8da5f2cfd0e625f93788ab180073f",
  milestoneRelease: "2e9d1abcff0af173c26ce943e3dd2879c9a11308f87e46041e87eee8af542c95",
  vestingFullClaim: "abe6756725a090aa0f1a0a677a98fe25cd043b64f78a5321ab235cb4b625c04e",
  recoveryCancel: "b15e0ed7987ef3322ec9bd8b17ae69cdf18eb034e444ed503e85699b07af8a23",
};
const WALLET_ADDRESS =
  "addr_test1wr5pkwztqagpsjmmayssclgcpmfp0gz625kaaq6sj2thnhcmsj5a8";

function log(step: string, detail = "") {
  console.log(`[vestflow-preprod-resume] ${step}${detail ? ` — ${detail}` : ""}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function httpsJson(url: string): unknown {
  const body = execFileSync("curl", ["-s", "-m", "20", "--retry", "2", url], {
    encoding: "utf-8",
  });
  return JSON.parse(body) as unknown;
}

function makeProvider(): KoiosProvider {
  const provider = new KoiosProvider("preprod");
  const patch = provider as unknown as Record<string, () => Promise<unknown>>;
  // Pad evaluated budgets +30% (builder finalises fee/change after
  // evaluation; unpadded budgets overspent cpu by 71k at submit).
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
    const tip = httpsJson("https://preprod.koios.rest/api/v1/tip") as Array<{
      epoch_no: number;
    }>;
    const rows = httpsJson(
      `https://preprod.koios.rest/api/v1/epoch_params?epoch_no=eq.${tip[0].epoch_no}`,
    ) as Array<{
      cost_models: { PlutusV1: number[]; PlutusV2: number[]; PlutusV3: number[] };
    }>;
    const cm = rows[0].cost_models;
    cached = [cm.PlutusV1, cm.PlutusV2, cm.PlutusV3];
    return cached;
  };
  return provider;
}

async function account(provider: KoiosProvider, mnemonic: string) {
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

async function waitForTx(provider: KoiosProvider, txHash: string, timeoutMs = 600_000) {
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

async function main() {
  const provider = makeProvider();
  const envPath = resolve(here, "..", ".env.local");
  if (!existsSync(envPath)) throw new Error("off-chain/.env.local missing");
  const env: Record<string, string> = {};
  for (const line of readFileSync(envPath, "utf-8").split("\n")) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m) env[m[1]] = m[2].trim();
  }
  const locker = await account(provider, env.PREPROD_MNEMONIC);
  const beneficiary = await account(provider, env.PREPROD_BENEFICIARY_MNEMONIC);
  const memberB = await account(provider, env.PREPROD_MEMBER_B_MNEMONIC);
  const memberC = await account(provider, env.PREPROD_MEMBER_C_MNEMONIC);
  await (provider as unknown as { fetchCostModels: () => Promise<unknown> }).fetchCostModels();

  const escrowAddr = milestoneEscrowAddress(0);
  // Reclaim landed in a previous resume attempt (record-writing failed).
  const ALREADY_RECLAIMED =
    "90091f1834412887af80814721aa1816a22125adb6986dff625867771beed77f";
  let alreadyDone = false;
  try {
    const outs = await provider.fetchUTxOs(ALREADY_RECLAIMED);
    alreadyDone = outs.length > 0;
  } catch {
    alreadyDone = false;
  }
  if (alreadyDone) {
    TXS.milestoneReclaim = ALREADY_RECLAIMED;
    log("milestone reclaim already landed", ALREADY_RECLAIMED);
  }
  const lockOuts = await provider.fetchUTxOs(TXS.reclaimEscrowLock);
  const escrowUtxo: UTxO | undefined = lockOuts.find(
    (u) => u.output.address === escrowAddr,
  );
  if (!alreadyDone && !escrowUtxo?.output.plutusData) {
    throw new Error("reclaim escrow UTxO not found (already reclaimed?)");
  }
  const datum = escrowUtxo?.output.plutusData
    ? decodeMilestoneDatum(String(escrowUtxo.output.plutusData))
    : { locker: "", beneficiary: "", unlockTime: 0, reclaimTime: 0 };
  if (!alreadyDone) {
    log("escrow recovered", `unlock=${datum.unlockTime} reclaim=${datum.reclaimTime}`);
  }

  // Rebuild + submit with fresh UTxOs per attempt (stale indexer reads
  // are the usual cause of submit 500s on the public Koios tier).
  let reclaimHash = alreadyDone ? ALREADY_RECLAIMED : "";
  let lastErr: unknown;
  for (let attempt = 0; attempt < 5 && !reclaimHash; attempt++) {
    try {
      const tx = await buildMilestoneReclaimTx({
        txBuilder: new MeshTxBuilder({
          fetcher: provider,
          submitter: provider,
          evaluator: provider,
        }),
        escrowUtxo: escrowUtxo!,
        datum,
        utxos: await locker.wallet.getUtxos(),
        collateralUtxo: (await locker.wallet.getCollateral())[0],
        lockerAddress: locker.address,
        beneficiaryAddress: beneficiary.address,
        slotConfig: SLOT_CONFIG,
      });
      const signed = await locker.wallet.signTx(tx, true);
      try {
        reclaimHash = await locker.wallet.submitTx(signed);
      } catch (err) {
        const hash = resolveTxHash(signed);
        log("submit failed", err instanceof Error ? err.message.slice(0, 200) : String(err));
        try {
          const outs = await provider.fetchUTxOs(hash);
          if (outs.length > 0) reclaimHash = hash;
        } catch {
          // not landed
        }
        if (!reclaimHash) throw err;
      }
    } catch (err) {
      lastErr = err;
      log("reclaim attempt failed", err instanceof Error ? err.message.slice(0, 200) : String(err));
      await sleep(15_000);
    }
  }
  if (!reclaimHash) {
    throw lastErr instanceof Error ? lastErr : new Error("reclaim failed after retries");
  }
  await waitForTx(provider, reclaimHash);
  TXS.milestoneReclaim = reclaimHash;
  log("milestone reclaim landed", reclaimHash);

  // Treasury deposit hash: the script input of the spend tx came from it.
  const spendInfo = JSON.parse(
    execFileSync(
      "curl",
      [
        "-s", "-m", "20", "-X", "POST",
        "https://preprod.koios.rest/api/v1/tx_info",
        "-H", "Content-Type: application/json",
        "-d", JSON.stringify({ _tx_hashes: [TXS.treasurySpend], _inputs: true }),
      ],
      { encoding: "utf-8" },
    ),
  ) as Array<{
    inputs: Array<{ tx_hash: string; payment_addr: { bech32: string } }>;
  }>;
  const scriptInput = spendInfo[0]?.inputs.find(
    (i) => i.payment_addr.bech32 === WALLET_ADDRESS,
  );
  if (scriptInput) TXS.treasuryDeposit = scriptInput.tx_hash;
  log("treasury deposit identified", TXS.treasuryDeposit ?? "not found");

  // Policies/addresses from live UTxOs.
  const settingsOuts = await provider.fetchUTxOs(TXS.settingsLaunch);
  const settingsUtxo = settingsOuts.find((u) =>
    u.output.amount.some((a) => a.unit.endsWith(SETTINGS_TOKEN_NAME)),
  )!;
  const settingsPolicy = settingsUtxo.output.amount
    .find((a) => a.unit.endsWith(SETTINGS_TOKEN_NAME))!
    .unit.slice(0, 56);
  const walletOuts = await provider.fetchAddressUTxOs(WALLET_ADDRESS);
  const walletUtxo = walletOuts.find((u) =>
    u.output.amount.some((a) => a.unit.endsWith(WALLET_TOKEN_NAME)),
  )!;
  const walletPolicy = walletUtxo.output.amount
    .find((a) => a.unit.endsWith(WALLET_TOKEN_NAME))!
    .unit.slice(0, 56);

  const vesting = vestingScript();
  const record = {
    network: "preprod",
    networkId: 0,
    generatedAt: new Date().toISOString(),
    provider: "koios",
    faucetTx: "ce3f47723ca1e6dbd566d9eb383e0ff8cc03ff2652a5330959c42fbdf7c72bd2",
    scriptAddresses: {
      linearVesting: vestingScriptAddress(0),
      milestoneEscrow: escrowAddr,
      settings: settingsUtxo.output.address,
      smartWallet: WALLET_ADDRESS,
    },
    policyIds: {
      linearVestingScriptHash: resolveScriptHash(vesting.code, vesting.version),
      milestoneEscrowScriptHash: milestoneEscrowScriptHash(),
      settings: settingsPolicy,
      smartWallet: walletPolicy,
      spendingLimitScriptHash:
        "recorded in the run log; recomputable from wallet params (see preprod-deploy.ts)",
    },
    walletTokenName: WALLET_TOKEN_NAME,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    treasury: {
      threshold: 2,
      members: [locker.keyHash, memberB.keyHash, memberC.keyHash],
      admin: locker.keyHash,
      limitBoundLovelace: "50000000",
    },
    roles: {
      locker: locker.address,
      beneficiary: beneficiary.address,
      memberB: memberB.address,
      memberC: memberC.address,
    },
    txs: TXS,
    rejections: {
      earlyMilestoneRelease:
        "Evaluate redeemers failed (Ogmios 3010: script terminated with error) — milestone_escrow rejected release before unlock_time",
      overLimitSpend:
        "Evaluate redeemers failed (Ogmios 3010) — lovelace_spending_limit rejected 60 tADA outflow against 50 tADA bound",
    },
    explorer: "https://preprod.cardanoscan.io/transaction/",
  };
  const deploymentsDir = resolve(repoRoot, "deployments");
  mkdirSync(deploymentsDir, { recursive: true });
  writeFileSync(resolve(deploymentsDir, "preprod.json"), JSON.stringify(record, null, 2));
  log("PREPROD DEPLOY OK", "deployments/preprod.json written");
}

main().catch((err) => {
  console.error("[vestflow-preprod-resume] FAILED:", err instanceof Error ? err.message : err);
  process.exit(1);
});
