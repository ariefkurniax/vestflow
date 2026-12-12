/**
 * VestFlow frontend chain layer (MeshJS).
 *
 * Two provider modes, selected by VITE_NETWORK:
 *  - devnet (default): local Yaci devnet through the Vite proxies
 *    (/yaci store + /ogmios evaluation). Role wallets are headless
 *    demo wallets from /demo-wallets.json (local-devnet throwaways
 *    written by the day-2 e2e run; CIP-30 extensions cannot see a
 *    local devnet, so demo mode signs with these).
 *  - preprod: Blockfrost (VITE_BLOCKFROST_PROJECT_ID) or the public
 *    Koios API when no key is set. Same builder code paths; only the
 *    provider and slot config change.
 *
 * Treasury/vesting/milestone actions reuse the exact
 * @contracts-library/meshjs@0.1.0 builders the off-chain harness
 * proves on devnet, plus VestFlow's own milestone_escrow bindings
 * rebuilt from the bundled blueprint parameters in deployments.json.
 */

import {
  buildCancelTx,
  buildClaimTx,
  buildLockTx,
  buildWalletDepositTx,
  buildWalletSpendTx,
  lovelaceSpendingLimitScript,
  requiredRemainder,
  settingsScript,
  settingsScriptAddress,
  smartWalletScript,
  smartWalletScriptAddress,
  vestedQuantity,
  vestingScriptAddress,
  type SettingsParams,
  type VestingDatum,
  type WalletDatum,
  type WalletParams,
} from "@contracts-library/meshjs";
import {
  BlockfrostProvider,
  deserializeAddress,
  KoiosProvider,
  MeshTxBuilder,
  MeshWallet,
  mConStr0,
  mConStr1,
  pubKeyAddress,
  resolvePlutusScriptAddress,
  resolveScriptHash,
  serializeAddressObj,
  YaciProvider,
  type PlutusScript,
  type SlotConfig,
  type UTxO,
} from "@meshsdk/core";
import { Serialization } from "@meshsdk/core-cst";
import {
  decodeMilestoneDatum,
  decodeVestingDatum,
  firstSlotAtOrAfter,
  type MilestoneDatum,
} from "./datum.js";

export const NETWORK = (import.meta.env.VITE_NETWORK ?? "devnet") as "devnet" | "preprod";
export const NETWORK_ID = 0;
export const ADA = 1_000_000n;

const STORE_URL = "/yaci/api/v1/";
const OGMIOS_WS_URL = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ogmios`;

export interface Deployments {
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
    seedUtxo: { txHash: string; outputIndex: number };
  };
  roles: Record<string, string>;
  txs: Record<string, string>;
}

export interface RoleWallet {
  role: string;
  wallet: MeshWallet;
  address: string;
  keyHash: string;
}

export interface VaultView {
  utxo: UTxO;
  datum: VestingDatum;
  lockedLovelace: bigint;
  vestedNow: bigint;
  claimableNow: bigint;
  vestedPct: number;
}

export interface EscrowView {
  utxo: UTxO;
  datum: MilestoneDatum;
  lockedLovelace: bigint;
  releasable: boolean;
  reclaimable: boolean;
}

export interface TreasuryView {
  address: string;
  balance: bigint;
  limitBound: bigint;
  threshold: number;
  members: string[];
  walletUtxo: UTxO | null;
  settingsUtxo: UTxO | null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function lovelaceOf(utxo: UTxO): bigint {
  const a = utxo.output.amount.find((x) => x.unit === "lovelace");
  return BigInt(a?.quantity ?? "0");
}

export function shortAddr(addr: string): string {
  return addr.length > 24 ? `${addr.slice(0, 14)}…${addr.slice(-8)}` : addr;
}

export function fmtAda(lovelace: bigint): string {
  const whole = lovelace / ADA;
  const frac = ((lovelace % ADA) / 10_000n).toString().padStart(2, "0");
  return `${whole.toLocaleString()}.${frac} ADA`;
}

// --- Browser Yaci provider (patched like the off-chain harness) ---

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
  if (utxo.output.plutusData !== undefined) txOut.datum = String(utxo.output.plutusData);
  if (utxo.output.scriptRef !== undefined) txOut.script = utxo.output.scriptRef;
  return [
    { transaction: { id: utxo.input.txHash }, index: utxo.input.outputIndex },
    txOut,
  ];
}

async function ogmiosEvaluate(
  txHex: string,
  additionalUtxoSet: unknown[],
): Promise<Array<{ tag: string; index: number; budget: { mem: number; steps: number } }>> {
  const data = await new Promise<{
    result?: Array<{ validator: { purpose: string; index: number }; budget: { memory: number; cpu: number } }>;
    error?: unknown;
  }>((resolve, reject) => {
    const ws = new WebSocket(OGMIOS_WS_URL);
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
    };
    const raw = data.cost_models_raw;
    if (!raw?.PlutusV1 || !raw.PlutusV3) throw new Error("devnet params carry no cost models");
    return [raw.PlutusV1, raw.PlutusV2 ?? raw.PlutusV1, raw.PlutusV3];
  })();
  return costModels;
}

export type AnyProvider = YaciProvider | BlockfrostProvider | KoiosProvider;

const KOIOS_PREPROD = "https://preprod.koios.rest/api/v1";

let koiosCostModels: Promise<[number[], number[], number[]]> | null = null;
function fetchKoiosCostModels(): Promise<[number[], number[], number[]]> {
  koiosCostModels ??= (async () => {
    const tipRes = await fetch(`${KOIOS_PREPROD}/tip`);
    if (!tipRes.ok) throw new Error(`koios tip: HTTP ${tipRes.status}`);
    const tip = (await tipRes.json()) as Array<{ epoch_no: number }>;
    const res = await fetch(`${KOIOS_PREPROD}/epoch_params?epoch_no=eq.${tip[0].epoch_no}`);
    if (!res.ok) throw new Error(`koios epoch_params: HTTP ${res.status}`);
    const rows = (await res.json()) as Array<{
      cost_models: { PlutusV1: number[]; PlutusV2: number[]; PlutusV3: number[] };
    }>;
    const cm = rows[0].cost_models;
    return [cm.PlutusV1, cm.PlutusV2, cm.PlutusV3];
  })();
  return koiosCostModels;
}

export function makeProvider(): AnyProvider {
  if (NETWORK === "preprod") {
    const key = import.meta.env.VITE_BLOCKFROST_PROJECT_ID as string | undefined;
    if (key) return new BlockfrostProvider(key);
    // Koios fallback needs the same patches the off-chain harness
    // proved on preprod: Mesh's KoiosProvider has no fetchCostModels
    // and its default cost models do not match preprod's live ones
    // (the ledger rejects script txs with
    // ScriptIntegrityHashMismatch), and evaluated budgets need +30%
    // padding because the builder finalises fee/change afterwards.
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
    patch.fetchCostModels = fetchKoiosCostModels;
    return provider;
  }
  const provider = new YaciProvider(STORE_URL, "http://localhost:10000");
  const patch = provider as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  patch.evaluateTx = async (...args: unknown[]) => {
    const txHex = args[0] as string;
    const tx = Serialization.Transaction.fromCbor(txHex);
    const resolved: unknown[] = [];
    for (const input of tx.body().inputs().values()) {
      const { txId, index } = input.toCore();
      const utxos = await provider.fetchUTxOs(txId);
      const utxo = utxos.find((u) => u.input.outputIndex === index);
      if (utxo) resolved.push(toOgmiosUtxo(utxo));
    }
    return ogmiosEvaluate(txHex, resolved);
  };
  patch.fetchCostModels = fetchCostModels;
  patch.submitTx = async (...args: unknown[]) => {
    const res = await fetch(`${STORE_URL}tx/submit`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: args[0] as string,
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`submitTx rejected: HTTP ${res.status}: ${body}`);
    try {
      return JSON.parse(body) as string;
    } catch {
      return body;
    }
  };
  return provider;
}

export function newTxBuilder(provider: AnyProvider): MeshTxBuilder {
  return new MeshTxBuilder({ fetcher: provider, submitter: provider, evaluator: provider });
}

export async function chainTip(provider: AnyProvider): Promise<{ slot: number; time: number }> {
  if (NETWORK === "devnet") {
    const res = await fetch(`${STORE_URL}blocks/latest`);
    if (!res.ok) throw new Error(`blocks/latest failed: ${res.status}`);
    const b = (await res.json()) as { slot: number; time: number };
    return { slot: b.slot, time: b.time };
  }
  if (provider instanceof BlockfrostProvider) {
    const tip = await provider.fetchLatestBlock();
    return { slot: Number(tip.slot), time: Number(tip.time) };
  }
  // Mesh's KoiosProvider has no fetchLatestBlock; read the tip directly.
  const res = await fetch(`${KOIOS_PREPROD}/tip`);
  if (!res.ok) throw new Error(`koios tip failed: ${res.status}`);
  const tip = (await res.json()) as Array<{ abs_slot: number; block_time: number }>;
  return { slot: tip[0].abs_slot, time: tip[0].block_time };
}

export async function slotConfigFor(provider: AnyProvider): Promise<SlotConfig> {
  const tip = await chainTip(provider);
  return {
    zeroTime: tip.time * 1000 - tip.slot * 1000,
    zeroSlot: 0,
    slotLength: 1000,
    startEpoch: 0,
    epochLength: 432000,
  };
}

export async function waitForTx(provider: AnyProvider, txHash: string, timeoutMs = 120_000): Promise<void> {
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

export async function loadDeployments(): Promise<Deployments> {
  const res = await fetch("/deployments.json");
  if (!res.ok) {
    throw new Error(
      "deployments.json not found — run the day-2 e2e first: just -f off-chain/Justfile demo-day2",
    );
  }
  return (await res.json()) as Deployments;
}

export async function loadRoleWallets(provider: AnyProvider): Promise<RoleWallet[]> {
  const res = await fetch("/demo-wallets.json");
  if (!res.ok) throw new Error("demo-wallets.json not found — run the day-2 e2e first");
  const all = (await res.json()) as Record<string, string[]>;
  const roles: RoleWallet[] = [];
  for (const [role, words] of Object.entries(all)) {
    const wallet = new MeshWallet({
      networkId: NETWORK_ID,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words },
    });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    const { pubKeyHash } = deserializeAddress(address);
    roles.push({ role, wallet, address, keyHash: pubKeyHash });
  }
  const order = ["locker", "beneficiary", "memberB", "memberC"];
  return roles.sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role));
}

async function collateralOf(role: RoleWallet): Promise<UTxO> {
  return (await role.wallet.getCollateral())[0];
}

async function signSubmit(role: RoleWallet, tx: string): Promise<string> {
  return role.wallet.submitTx(await role.wallet.signTx(tx, true));
}

async function signSubmitMulti(signers: RoleWallet[], tx: string): Promise<string> {
  let signed = tx;
  for (const s of signers) signed = await s.wallet.signTx(signed, true);
  return signers[0].wallet.submitTx(signed);
}

// --- Vaults ---

export async function listVaults(
  provider: AnyProvider,
  ownKeyHashes?: ReadonlySet<string>,
): Promise<VaultView[]> {
  const addr = vestingScriptAddress(NETWORK_ID);
  const utxos = await provider.fetchAddressUTxOs(addr);
  const nowMs = (await chainTip(provider)).time * 1000;
  const views: VaultView[] = [];
  for (const utxo of utxos) {
    if (!utxo.output.plutusData) continue;
    try {
      const datum = decodeVestingDatum(String(utxo.output.plutusData));
      // On a shared network (preprod) the script address holds other
      // teams' vaults too; the dashboard only shows vaults where one
      // of our role wallets is locker or beneficiary.
      if (
        ownKeyHashes &&
        !ownKeyHashes.has(datum.locker.hash) &&
        !ownKeyHashes.has(datum.beneficiary.hash)
      ) {
        continue;
      }
      const total = datum.vesting[0]?.total ?? 0n;
      const vestedNow = vestedQuantity(total, datum.startTime, datum.endTime, nowMs);
      const remainder = requiredRemainder(datum, nowMs)[0]?.total ?? 0n;
      const locked = lovelaceOf(utxo);
      const claimable = locked > remainder ? locked - remainder : 0n;
      views.push({
        utxo,
        datum,
        lockedLovelace: locked,
        vestedNow,
        claimableNow: claimable,
        vestedPct: total > 0n ? Number((vestedNow * 10000n) / total) / 100 : 0,
      });
    } catch {
      // not a VestFlow vesting datum; skip foreign UTxOs at the script address
    }
  }
  return views.sort((a, b) => a.datum.endTime - b.datum.endTime);
}

export async function createVault(
  provider: AnyProvider,
  locker: RoleWallet,
  beneficiary: RoleWallet,
  ada: bigint,
  durationSec: number,
  recoveryGraceSec: number,
): Promise<string> {
  const nowMs = (await chainTip(provider)).time * 1000;
  const datum: VestingDatum = {
    beneficiary: { kind: "key", hash: beneficiary.keyHash },
    locker: { kind: "key", hash: locker.keyHash },
    vesting: [{ policyId: "", assetName: "", total: ada }],
    startTime: nowMs,
    endTime: nowMs + durationSec * 1000,
    recoveryTime: nowMs + (durationSec + recoveryGraceSec) * 1000,
  };
  const tx = await buildLockTx({
    txBuilder: newTxBuilder(provider),
    datum,
    utxos: await locker.wallet.getUtxos(),
    changeAddress: locker.address,
    networkId: NETWORK_ID,
  });
  const hash = await signSubmit(locker, tx);
  await waitForTx(provider, hash);
  return hash;
}

export async function claimVault(
  provider: AnyProvider,
  beneficiary: RoleWallet,
  vault: VaultView,
): Promise<string> {
  const slotConfig = NETWORK === "devnet" ? await slotConfigFor(provider) : undefined;
  const nowMs = (await chainTip(provider)).time * 1000;
  const tx = await buildClaimTx({
    txBuilder: newTxBuilder(provider),
    vestingUtxo: vault.utxo,
    datum: vault.datum,
    now: nowMs,
    beneficiaryAddress: beneficiary.address,
    collateralUtxo: await collateralOf(beneficiary),
    utxos: await beneficiary.wallet.getUtxos(),
    customSlotConfig: slotConfig,
    network: NETWORK === "preprod" ? "preprod" : undefined,
  });
  const hash = await signSubmit(beneficiary, tx);
  await waitForTx(provider, hash);
  return hash;
}

export async function cancelVault(
  provider: AnyProvider,
  locker: RoleWallet,
  vault: VaultView,
): Promise<string> {
  const slotConfig = NETWORK === "devnet" ? await slotConfigFor(provider) : undefined;
  const nowMs = (await chainTip(provider)).time * 1000;
  const tx = await buildCancelTx({
    txBuilder: newTxBuilder(provider),
    vestingUtxo: vault.utxo,
    datum: vault.datum,
    now: nowMs,
    lockerAddress: locker.address,
    collateralUtxo: await collateralOf(locker),
    utxos: await locker.wallet.getUtxos(),
    customSlotConfig: slotConfig,
    network: NETWORK === "preprod" ? "preprod" : undefined,
  });
  const hash = await signSubmit(locker, tx);
  await waitForTx(provider, hash);
  return hash;
}

// --- Milestone escrows (VestFlow's own validator) ---

let escrowScriptCache: PlutusScript | null = null;
export async function milestoneScript(): Promise<PlutusScript> {
  if (escrowScriptCache) return escrowScriptCache;
  const res = await fetch("/plutus.json");
  if (!res.ok) throw new Error("plutus.json not served — copy blueprint/plutus.json into web/public (just frontend does this)");
  const blueprint = (await res.json()) as {
    validators: Array<{ title: string; compiledCode: string }>;
  };
  const v = blueprint.validators.find((x) => x.title === "milestone_escrow.milestone_escrow.spend");
  if (!v) throw new Error("milestone_escrow validator missing from blueprint");
  const { applyCborEncoding } = await import("@meshsdk/core");
  escrowScriptCache = { code: applyCborEncoding(v.compiledCode), version: "V3" };
  return escrowScriptCache;
}

export async function milestoneAddress(): Promise<string> {
  return resolvePlutusScriptAddress(await milestoneScript(), NETWORK_ID);
}

export async function listEscrows(
  provider: AnyProvider,
  ownKeyHashes?: ReadonlySet<string>,
): Promise<EscrowView[]> {
  const addr = await milestoneAddress();
  const utxos = await provider.fetchAddressUTxOs(addr);
  const nowMs = (await chainTip(provider)).time * 1000;
  const views: EscrowView[] = [];
  for (const utxo of utxos) {
    if (!utxo.output.plutusData) continue;
    try {
      const datum = decodeMilestoneDatum(String(utxo.output.plutusData));
      if (ownKeyHashes && !ownKeyHashes.has(datum.locker) && !ownKeyHashes.has(datum.beneficiary)) {
        continue;
      }
      views.push({
        utxo,
        datum,
        lockedLovelace: lovelaceOf(utxo),
        releasable: nowMs >= datum.unlockTime,
        reclaimable: nowMs >= datum.reclaimTime,
      });
    } catch {
      // foreign UTxO at the script address
    }
  }
  return views.sort((a, b) => a.datum.unlockTime - b.datum.unlockTime);
}

export async function createMilestone(
  provider: AnyProvider,
  locker: RoleWallet,
  beneficiary: RoleWallet,
  ada: bigint,
  unlockInSec: number,
  reclaimInSec: number,
): Promise<string> {
  const nowMs = (await chainTip(provider)).time * 1000;
  const datum: MilestoneDatum = {
    locker: locker.keyHash,
    beneficiary: beneficiary.keyHash,
    unlockTime: nowMs + unlockInSec * 1000,
    reclaimTime: nowMs + reclaimInSec * 1000,
  };
  if (!(datum.unlockTime < datum.reclaimTime)) throw new Error("unlock must be before reclaim");
  const tx = await newTxBuilder(provider)
    .txOut(await milestoneAddress(), [{ unit: "lovelace", quantity: ada.toString() }])
    .txOutInlineDatumValue(mConStr0([datum.locker, datum.beneficiary, datum.unlockTime, datum.reclaimTime]))
    .selectUtxosFrom(await locker.wallet.getUtxos())
    .changeAddress(locker.address)
    .complete();
  const hash = await signSubmit(locker, tx);
  await waitForTx(provider, hash);
  return hash;
}

async function spendEscrow(
  provider: AnyProvider,
  locker: RoleWallet,
  beneficiary: RoleWallet,
  escrow: EscrowView,
  action: "release" | "reclaim",
): Promise<string> {
  const script = await milestoneScript();
  const slotConfig = await slotConfigFor(provider);
  const gate = action === "release" ? escrow.datum.unlockTime : escrow.datum.reclaimTime;
  const payee = action === "release" ? beneficiary.address : locker.address;
  const collateral = await collateralOf(locker);
  const tx = await newTxBuilder(provider)
    .spendingPlutusScriptV3()
    .txIn(escrow.utxo.input.txHash, escrow.utxo.input.outputIndex, escrow.utxo.output.amount, await milestoneAddress())
    .txInInlineDatumPresent()
    .txInRedeemerValue(action === "release" ? mConStr0([]) : mConStr1([]))
    .txInScript(script.code)
    .requiredSignerHash(escrow.datum.locker)
    .invalidBefore(firstSlotAtOrAfter(gate, slotConfig))
    .txOut(payee, [{ unit: "lovelace", quantity: escrow.lockedLovelace.toString() }])
    .txInCollateral(collateral.input.txHash, collateral.input.outputIndex, collateral.output.amount, collateral.output.address)
    .selectUtxosFrom(await locker.wallet.getUtxos())
    .changeAddress(locker.address)
    .complete();
  const hash = await signSubmit(locker, tx);
  await waitForTx(provider, hash);
  return hash;
}

export const releaseMilestone = (
  p: AnyProvider,
  l: RoleWallet,
  b: RoleWallet,
  e: EscrowView,
) => spendEscrow(p, l, b, e, "release");
export const reclaimMilestone = (
  p: AnyProvider,
  l: RoleWallet,
  b: RoleWallet,
  e: EscrowView,
) => spendEscrow(p, l, b, e, "reclaim");

// --- Treasury ---

interface TreasuryScripts {
  walletScript: PlutusScript;
  walletAddress: string;
  walletPolicy: string;
  limitScript: PlutusScript;
  datum: WalletDatum;
  settingsAddress: string;
  settingsPolicy: string;
}

function treasuryScripts(deployments: Deployments): TreasuryScripts {
  const t = deployments.treasury;
  const settingsParams: SettingsParams = {
    seedUtxo: { txHash: "", outputIndex: 0 },
    proposeAuth: { kind: "key", hash: t.admin },
    applyAuth: { kind: "key", hash: t.admin },
    applyDelay: 4_000,
    settingsTokenName: deployments.settingsTokenName,
  };
  void settingsParams;
  const settingsPolicy = deployments.policyIds.settings;
  const walletParams: WalletParams = {
    seedUtxo: t.seedUtxo,
    settingsPolicy,
    settingsTokenName: deployments.settingsTokenName,
    walletTokenName: deployments.walletTokenName,
    admin: { kind: "key", hash: t.admin },
  };
  const walletScript = smartWalletScript(walletParams);
  const walletAddress = smartWalletScriptAddress(walletScript, NETWORK_ID);
  const walletHash = resolveScriptHash(walletScript.code, walletScript.version);
  const limitScript = lovelaceSpendingLimitScript({
    wallet: { kind: "script", hash: walletHash },
    walletTokenName: deployments.walletTokenName,
    bound: Number(BigInt(t.limitBoundLovelace)),
  });
  const limitHash = resolveScriptHash(limitScript.code, limitScript.version);
  return {
    walletScript,
    walletAddress,
    walletPolicy: walletHash,
    limitScript,
    datum: { spenders: [{ scriptHash: limitHash, data: 0 }], depositors: [] },
    settingsAddress: deployments.scriptAddresses.settings,
    settingsPolicy,
  };
}

export async function loadTreasury(
  provider: AnyProvider,
  deployments: Deployments,
): Promise<TreasuryView> {
  const s = treasuryScripts(deployments);
  const nftUnit = s.walletPolicy + deployments.walletTokenName;
  const walletUtxos = await provider.fetchAddressUTxOs(s.walletAddress);
  const walletUtxo =
    walletUtxos.find((u) => u.output.amount.some((a) => a.unit === nftUnit)) ?? null;
  const settingsNft = s.settingsPolicy + deployments.settingsTokenName;
  const settingsUtxos = await provider.fetchAddressUTxOs(s.settingsAddress);
  const settingsUtxo =
    settingsUtxos.find((u) => u.output.amount.some((a) => a.unit === settingsNft)) ?? null;
  return {
    address: s.walletAddress,
    balance: walletUtxo ? lovelaceOf(walletUtxo) : 0n,
    limitBound: BigInt(deployments.treasury.limitBoundLovelace),
    threshold: deployments.treasury.threshold,
    members: deployments.treasury.members,
    walletUtxo,
    settingsUtxo,
  };
}

export async function treasuryDeposit(
  provider: AnyProvider,
  deployments: Deployments,
  depositor: RoleWallet,
  ada: bigint,
): Promise<string> {
  const s = treasuryScripts(deployments);
  const view = await loadTreasury(provider, deployments);
  if (!view.walletUtxo) throw new Error("treasury wallet UTxO not found");
  const tx = await buildWalletDepositTx({
    txBuilder: newTxBuilder(provider),
    script: s.walletScript,
    walletUtxo: view.walletUtxo,
    datum: s.datum,
    deposit: [{ unit: "lovelace", quantity: ada.toString() }],
    outputIndex: 0,
    utxos: await depositor.wallet.getUtxos(),
    changeAddress: depositor.address,
    collateralUtxo: await collateralOf(depositor),
  });
  const hash = await signSubmit(depositor, tx);
  await waitForTx(provider, hash);
  return hash;
}

export async function treasurySpend(
  provider: AnyProvider,
  deployments: Deployments,
  signers: RoleWallet[],
  payoutAddress: string,
  ada: bigint,
): Promise<string> {
  const s = treasuryScripts(deployments);
  const view = await loadTreasury(provider, deployments);
  if (!view.walletUtxo || !view.settingsUtxo) throw new Error("treasury state not found on-chain");
  if (signers.length < view.threshold) {
    throw new Error(`spend needs ${view.threshold} member signatures, got ${signers.length}`);
  }
  const changeAmount = view.walletUtxo.output.amount.map((a) =>
    a.unit === "lovelace"
      ? { unit: "lovelace", quantity: (BigInt(a.quantity) - ada).toString() }
      : a,
  );
  const tx = await buildWalletSpendTx({
    txBuilder: newTxBuilder(provider),
    script: s.walletScript,
    walletUtxo: view.walletUtxo,
    settingsUtxo: view.settingsUtxo,
    datum: s.datum,
    payoutAddress,
    payoutAmount: [{ unit: "lovelace", quantity: ada.toString() }],
    changeAmount,
    outputIndex: 0,
    utxos: await signers[0].wallet.getUtxos(),
    changeAddress: signers[0].address,
    collateralUtxo: await collateralOf(signers[0]),
    signers: signers.map((x) => x.keyHash),
    spenderScripts: [s.limitScript],
  });
  const hash = await signSubmitMulti(signers, tx);
  await waitForTx(provider, hash);
  return hash;
}

export function enterpriseOf(role: RoleWallet): string {
  return serializeAddressObj(pubKeyAddress(role.keyHash), NETWORK_ID);
}

export { settingsScript, settingsScriptAddress };
