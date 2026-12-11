/**
 * Yaci devnet helpers for the VestFlow demo harness.
 *
 * Adapted from the ContractsLibrary e2e harness
 * (input-output-hk/contracts-library, offchain/meshjs/e2e/src/devnet.ts,
 * Apache-2.0): patched YaciProvider (UTxO-aware evaluate, live cost models,
 * HTTP 200/202 submit), tip-derived slot config, faucet-funded accounts.
 * Trimmed to what VestFlow's demo needs.
 */

import {
  deserializeAddress,
  MeshTxBuilder,
  MeshWallet,
  pubKeyAddress,
  serializeAddressObj,
  type SlotConfig,
  type UTxO,
  YaciProvider,
} from "@meshsdk/core";
import { Serialization } from "@meshsdk/core-cst";

export const STORE_URL =
  process.env.YACI_STORE_URL ??
  process.env.INDEXER_URL ??
  "http://localhost:8080/api/v1/";
export const ADMIN_URL = process.env.YACI_ADMIN_URL ?? "http://localhost:10000";
export const NETWORK_ID = 0;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function describeError(err: unknown): string {
  const e = err as { response?: { data?: unknown }; message?: unknown } | string;
  if (typeof e === "string") return e;
  if (e?.response?.data !== undefined) {
    const data = e.response.data;
    return typeof data === "string" ? data : JSON.stringify(data);
  }
  if (e?.message !== undefined) return String(e.message);
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

const OGMIOS_URL = process.env.OGMIOS_URL ?? "http://localhost:1337";

/**
 * Ogmios [TxIn, TxOut] tuple for one resolved input UTxO, so script
 * evaluation sees the true on-chain values + inline datums of the inputs
 * the transaction spends (the store's plain evaluate resolves inputs from
 * its own index and can misvalue script inputs).
 */
function toOgmiosUtxo(utxo: UTxO): unknown {
  const value: Record<string, unknown> = { ada: { lovelace: 0 } };
  const assets: Record<string, Record<string, number>> = {};
  for (const a of utxo.output.amount ?? []) {
    if (a.unit === "lovelace") {
      (value.ada as { lovelace: number }).lovelace = Number(a.quantity);
    } else {
      const policy = a.unit.slice(0, 56);
      const name = a.unit.slice(56);
      assets[policy] = assets[policy] ?? {};
      assets[policy][name] = Number(a.quantity);
    }
  }
  if (Object.keys(assets).length > 0) value.assets = assets;
  const txOut: Record<string, unknown> = { address: utxo.output.address, value };
  if (utxo.output.plutusData !== undefined) {
    txOut.datum = String(utxo.output.plutusData);
  }
  if (utxo.output.scriptRef !== undefined) {
    txOut.script = utxo.output.scriptRef;
  }
  return [
    { transaction: { id: utxo.input.txHash }, index: utxo.input.outputIndex },
    txOut,
  ];
}

async function resolveInputUtxos(
  txHex: string,
  provider: YaciProvider,
): Promise<unknown[]> {
  const tx = Serialization.Transaction.fromCbor(txHex);
  const resolved: unknown[] = [];
  for (const input of tx.body().inputs().values()) {
    const { txId, index } = input.toCore();
    const utxos = await provider.fetchUTxOs(txId);
    const utxo = utxos.find((u) => u.input.outputIndex === index);
    if (utxo) resolved.push(toOgmiosUtxo(utxo));
  }
  return resolved;
}

async function ogmiosEvaluate(
  txHex: string,
  additionalUtxoSet: unknown[],
): Promise<Array<{ tag: string; index: number; budget: { mem: number; steps: number } }>> {
  // Ogmios' HTTP JSON-RPC endpoint 500s on this build ("ParseException
  // string"); the WebSocket transport works, so evaluate over WS.
  const wsUrl = OGMIOS_URL.replace(/^http/, "ws");
  const data = await new Promise<{
    result?: Array<{
      validator: { purpose: string; index: number };
      budget: { memory: number; cpu: number };
    }>;
    error?: unknown;
  }>((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error("ogmios evaluate timed out"));
    }, 30_000);
    ws.onopen = () =>
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "evaluateTransaction",
          params: { transaction: { cbor: txHex }, additionalUtxoSet },
        }),
      );
    ws.onmessage = (event) => {
      clearTimeout(timer);
      ws.close();
      try {
        resolve(JSON.parse(String(event.data)));
      } catch (err) {
        reject(err);
      }
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error("ogmios websocket error"));
    };
  });
  if (data.error || !data.result) {
    throw new Error(`ogmios evaluate failed: ${JSON.stringify(data.error ?? data)}`);
  }
  const tagMap: Record<string, string> = {
    spend: "SPEND",
    mint: "MINT",
    publish: "CERT",
    withdraw: "REWARD",
    vote: "VOTE",
    propose: "PROPOSE",
  };
  // Pad the evaluated budgets: the builder finalises fee/change after
  // evaluation, so the submitted TxInfo can differ slightly from the
  // evaluated one (observed: a milestone reclaim overspent cpu by 71k,
  // then mem by 513, at submit). +30% keeps every script comfortably
  // in budget; the fee cost is a fraction of an ADA on devnet.
  return data.result.map((r) => ({
    tag: tagMap[r.validator.purpose] ?? r.validator.purpose.toUpperCase(),
    index: r.validator.index,
    budget: {
      mem: Math.ceil(r.budget.memory * 1.3) + 5_000,
      steps: Math.ceil(r.budget.cpu * 1.3) + 500_000,
    },
  }));
}

let costModels: Promise<[number[], number[], number[]]> | null = null;
function fetchCostModels(): Promise<[number[], number[], number[]]> {
  costModels ??= (async () => {
    const res = await fetch(`${STORE_URL}epochs/latest/parameters`);
    if (!res.ok) throw new Error(`fetchCostModels: HTTP ${res.status}`);
    const data = (await res.json()) as {
      cost_models_raw?: { PlutusV1: number[]; PlutusV2: number[]; PlutusV3: number[] };
      cost_models?: Record<string, Record<string, number>>;
    };
    const raw = data.cost_models_raw;
    if (raw?.PlutusV1 && raw.PlutusV3) {
      // This devnet's Conway genesis carries no PlutusV2 cost model (PV11).
      // MeshJS wants a [V1, V2, V3] triple; V2 is never used by VestFlow's
      // V3-only transactions, so mirror V1 as an inert placeholder.
      return [raw.PlutusV1, raw.PlutusV2 ?? raw.PlutusV1, raw.PlutusV3];
    }
    const models = data.cost_models;
    if (!models?.PlutusV1 || !models.PlutusV2 || !models.PlutusV3) {
      throw new Error("fetchCostModels: devnet params carry no cost models");
    }
    const toList = (model: Record<string, number>) =>
      Object.entries(model)
        .sort(([a], [b]) => Number(a) - Number(b))
        .map(([, value]) => value);
    return [toList(models.PlutusV1), toList(models.PlutusV2), toList(models.PlutusV3)];
  })();
  return costModels;
}

export function makeProvider(): YaciProvider {
  const provider = new YaciProvider(STORE_URL, ADMIN_URL);
  const patch = provider as unknown as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;

  patch.evaluateTx = async (...args: unknown[]) => {
    try {
      const txHex = args[0] as string;
      const additionalUtxoSet = await resolveInputUtxos(txHex, provider);
      return await ogmiosEvaluate(txHex, additionalUtxoSet);
    } catch (err) {
      throw new Error(`evaluateTx rejected: ${describeError(err)}`);
    }
  };

  patch.fetchCostModels = fetchCostModels;

  patch.submitTx = async (...args: unknown[]) => {
    const txHex = args[0] as string;
    try {
      const res = await fetch(`${STORE_URL}tx/submit`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: txHex,
      });
      const body = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${body}`);
      try {
        return JSON.parse(body) as string;
      } catch {
        return body;
      }
    } catch (err) {
      throw new Error(`submitTx rejected: ${describeError(err)}`);
    }
  };

  return provider;
}

export function newTxBuilder(provider: YaciProvider): MeshTxBuilder {
  return new MeshTxBuilder({
    fetcher: provider,
    submitter: provider,
    evaluator: provider,
  });
}

async function chainTip(): Promise<{ slot: number; time: number }> {
  const res = await fetch(`${STORE_URL}blocks/latest`);
  if (!res.ok) throw new Error(`blocks/latest failed: ${res.status}`);
  const b = (await res.json()) as { slot: number; time: number };
  return { slot: b.slot, time: b.time };
}

export async function chainNowMs(): Promise<number> {
  return (await chainTip()).time * 1000;
}

export async function devnetSlotConfig(): Promise<SlotConfig> {
  const tip = await chainTip();
  const slotLength = 1000;
  return {
    zeroTime: tip.time * 1000 - tip.slot * slotLength,
    zeroSlot: 0,
    slotLength,
    startEpoch: 0,
    epochLength: 432000,
  };
}

export async function waitUntilChainTimeMs(
  targetMs: number,
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await chainNowMs()) >= targetMs) return;
    await sleep(1000);
  }
  throw new Error(`devnet did not reach time ${targetMs} within ${timeoutMs}ms`);
}

export async function waitForTx(
  provider: YaciProvider,
  txHash: string,
  timeoutMs = 90_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const outs = await provider.fetchUTxOs(txHash);
      if (outs.length > 0) return;
    } catch {
      // not indexed yet
    }
    await sleep(2000);
  }
  throw new Error(`tx ${txHash} not on-chain within ${timeoutMs}ms`);
}

export interface Account {
  wallet: MeshWallet;
  address: string;
  keyHash: string;
  enterpriseAddress: string;
}

/**
 * Fund an address from a Yaci genesis UTxO via cardano-cli.
 *
 * The manual devnet recipe (no yaci-cli admin server on :10000 — its port
 * check is broken on this VM) has no faucet endpoint, so the demo harness
 * spends a genesis UTxO directly. One transaction creates one output per
 * requested topup so the wallet starts with several UTxOs (collateral-safe).
 */
async function fundFromGenesis(address: string, adaTopups: number[]): Promise<void> {
  const { execFileSync } = await import("node:child_process");
  const cli = process.env.CARDANO_CLI ?? "/root/.yaci-cli/cardano-node/bin/cardano-cli";
  const socket =
    process.env.CARDANO_NODE_SOCKET_PATH ??
    "/root/.yaci-cli/local-clusters/default/node/node.sock";
  const skey =
    process.env.GENESIS_UTXO_SKEY ??
    "/root/.yaci-cli/local-clusters/default/utxo-keys/utxo1.skey";
  const vkey = skey.replace(/\.skey$/, ".vkey");
  const run = (args: string[]) =>
    execFileSync(cli, args, { encoding: "utf-8" }).trim();
  const genesisAddr = run([
    "latest", "address", "build",
    "--payment-verification-key-file", vkey,
    "--testnet-magic", "42",
  ]);
  // The ledger query does not see mempool spends, so back-to-back
  // funding calls can pick the same genesis UTxO. Rebuild from a fresh
  // query whenever the submit reports the input as spent.
  for (let attempt = 0; attempt < 8; attempt++) {
    const utxos = JSON.parse(
      run([
        "latest", "query", "utxo",
        "--address", genesisAddr,
        "--testnet-magic", "42",
        "--socket-path", socket,
        "--output-json",
      ]),
    ) as Record<string, { value: { lovelace: number } }>;
    const [txIn] = Object.entries(utxos).sort(
      (a, b) => b[1].value.lovelace - a[1].value.lovelace,
    )[0];
    const txOuts = adaTopups.flatMap((ada) => [
      "--tx-out",
      `${address}+${ada * 1_000_000}`,
    ]);
    run([
      "latest", "transaction", "build",
      "--testnet-magic", "42",
      "--socket-path", socket,
      "--tx-in", txIn,
      ...txOuts,
      "--change-address", genesisAddr,
      "--out-file", "/tmp/vestflow-fund.tx",
    ]);
    run([
      "latest", "transaction", "sign",
      "--tx-body-file", "/tmp/vestflow-fund.tx",
      "--signing-key-file", skey,
      "--testnet-magic", "42",
      "--out-file", "/tmp/vestflow-fund.signed",
    ]);
    try {
      run([
        "latest", "transaction", "submit",
        "--tx-file", "/tmp/vestflow-fund.signed",
        "--testnet-magic", "42",
        "--socket-path", socket,
      ]);
      return;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!message.includes("All inputs are spent") || attempt === 7) throw err;
      await sleep(2000);
    }
  }
}

export async function fundedAccount(
  provider: YaciProvider,
  adaTopups: number[] = [10_000, 10_000],
): Promise<Account> {
  return fundedAccountFromMnemonic(
    provider,
    MeshWallet.brew() as string[],
    adaTopups,
  );
}

/**
 * Funded account from a known mnemonic. The day-2 demo persists its
 * role mnemonics (local devnet throwaways, gitignored) so the web
 * frontend can act as the same Locker/Beneficiary/Member wallets.
 */
export async function fundedAccountFromMnemonic(
  provider: YaciProvider,
  words: string[],
  adaTopups: number[] = [10_000, 10_000],
): Promise<Account> {
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  await fundFromGenesis(address, adaTopups);
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const utxos = await provider.fetchAddressUTxOs(address);
    if (utxos.length >= adaTopups.length) break;
    await sleep(1000);
  }
  const { pubKeyHash } = deserializeAddress(address);
  const enterpriseAddress = serializeAddressObj(pubKeyAddress(pubKeyHash), NETWORK_ID);
  return { wallet, address, keyHash: pubKeyHash, enterpriseAddress };
}

export async function scriptOutputOf(
  provider: YaciProvider,
  txHash: string,
  scriptAddress: string,
): Promise<UTxO> {
  const outs = await provider.fetchUTxOs(txHash);
  const found = outs.find((u) => u.output.address === scriptAddress);
  if (!found) throw new Error(`no script output at ${scriptAddress} in ${txHash}`);
  return found;
}

export function lovelaceOf(utxo: UTxO): bigint {
  const a = utxo.output.amount.find((x) => x.unit === "lovelace");
  return BigInt(a?.quantity ?? "0");
}

export async function collateralOf(account: Account): Promise<UTxO> {
  return (await account.wallet.getCollateral())[0];
}

export async function signAndSubmit(account: Account, tx: string): Promise<string> {
  return account.wallet.submitTx(await account.wallet.signTx(tx, true));
}
