/**
 * VestFlow treasury: a ContractsLibrary `smart_wallet` whose base
 * M-of-N floor lives in a `settings` UTxO, guarded by the delegated
 * `lovelace_spending_limit` withdraw-0 script. Composition mirrors the
 * ContractsLibrary smart-wallet e2e harness (Apache-2.0).
 *
 * The reference smart wallet is spend/mint-only (no `withdraw`
 * handler), so it cannot authorise vesting locks directly: funding a
 * vault is an honest two-step flow — treasury Spend pays the locker,
 * the locker builds the vesting lock.
 */

import {
  buildLaunchTx,
  buildWalletDepositTx,
  buildWalletMintTx,
  buildWalletSpendTx,
  lovelaceSpendingLimitScript,
  SETTINGS_TOKEN_NAME,
  settingsScript,
  settingsScriptAddress,
  smartWalletScript,
  smartWalletScriptAddress,
  walletConfigToData,
  type SettingsDatum,
  type SettingsParams,
  type WalletConfig,
  type WalletDatum,
  type WalletParams,
} from "@contracts-library/meshjs";
import {
  resolveScriptHash,
  type PlutusScript,
  type UTxO,
  type YaciProvider,
} from "@meshsdk/core";
import {
  collateralOf,
  lovelaceOf,
  newTxBuilder,
  NETWORK_ID,
  scriptOutputOf,
  waitForTx,
  type Account,
} from "./devnet.js";
import { assertWithinSpendingLimit, computeChangeAmount } from "./vestflow-core.js";

export const WALLET_TOKEN_NAME = "56455354464c4f57"; // hex "VESTFLOW"

export interface TreasuryContext {
  admin: Account;
  members: Account[];
  threshold: number;
  config: WalletConfig;
  settingsScript: PlutusScript;
  settingsAddress: string;
  settingsPolicy: string;
  settingsUtxo: UTxO;
  walletScript: PlutusScript;
  walletAddress: string;
  walletHash: string;
  walletPolicy: string;
  walletParams: WalletParams;
  limitScript: PlutusScript;
  limitHash: string;
  limitBound: bigint;
  datum: WalletDatum;
  walletUtxo: UTxO;
  txs: Record<string, string>;
}

/** Sign with every account in turn (partial signatures), then submit. */
export async function signAndSubmitMulti(
  signers: Account[],
  tx: string,
): Promise<string> {
  let signed = tx;
  for (const signer of signers) {
    signed = await signer.wallet.signTx(signed, true);
  }
  return signers[0].wallet.submitTx(signed);
}

function pickSeed(utxos: UTxO[]): UTxO {
  const seed = utxos.find((u) => lovelaceOf(u) >= 5_000_000n) ?? utxos[0];
  if (!seed) throw new Error("no UTxO available as one-shot seed");
  return seed;
}

/**
 * Launch the settings instance (M-of-N config) and mint the treasury
 * wallet with the spending-limit script registered in the same tx.
 */
export async function setupTreasury(
  provider: YaciProvider,
  admin: Account,
  members: Account[],
  threshold: number,
  limitBound: bigint,
): Promise<TreasuryContext> {
  if (threshold < 1 || threshold > members.length) {
    throw new Error("threshold must be between 1 and the member count");
  }
  const txs: Record<string, string> = {};

  const settingsSeed = pickSeed(await admin.wallet.getUtxos());
  const settingsParams: SettingsParams = {
    seedUtxo: settingsSeed.input,
    proposeAuth: { kind: "key", hash: admin.keyHash },
    applyAuth: { kind: "key", hash: admin.keyHash },
    applyDelay: 4_000,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
  const settings = settingsScript(settingsParams);
  const settingsAddress = settingsScriptAddress(settings, NETWORK_ID);
  const settingsPolicy = resolveScriptHash(settings.code, settings.version);

  const config: WalletConfig = {
    members: members.map((m) => m.keyHash),
    threshold,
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
    utxos: await admin.wallet.getUtxos(),
    changeAddress: admin.address,
    collateralUtxo: await collateralOf(admin),
    applyAuth: { kind: "key", hash: admin.keyHash },
    // A 3-member wallet config datum pushes the settings output's
    // min-UTxO above the builder default (1.5 ADA); fund it with 3 ADA.
    minUtxoLovelace: 3_000_000n,
  });
  txs.settingsLaunch = await admin.wallet.submitTx(
    await admin.wallet.signTx(launchTx, true),
  );
  await waitForTx(provider, txs.settingsLaunch);
  const settingsUtxo = await scriptOutputOf(provider, txs.settingsLaunch, settingsAddress);

  const walletSeed = pickSeed(await admin.wallet.getUtxos());
  const walletParams: WalletParams = {
    seedUtxo: walletSeed.input,
    settingsPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: WALLET_TOKEN_NAME,
    admin: { kind: "key", hash: admin.keyHash },
  };
  const wallet = smartWalletScript(walletParams);
  const walletAddress = smartWalletScriptAddress(wallet, NETWORK_ID);
  const walletHash = resolveScriptHash(wallet.code, wallet.version);

  const limitScript = lovelaceSpendingLimitScript({
    wallet: { kind: "script", hash: walletHash },
    walletTokenName: WALLET_TOKEN_NAME,
    bound: Number(limitBound),
  });
  const limitHash = resolveScriptHash(limitScript.code, limitScript.version);
  const datum: WalletDatum = {
    spenders: [{ scriptHash: limitHash, data: 0 }],
    depositors: [],
  };

  const mintTx = await buildWalletMintTx({
    txBuilder: newTxBuilder(provider),
    script: wallet,
    walletTokenName: WALLET_TOKEN_NAME,
    seedUtxo: walletSeed,
    datum,
    outputIndex: 0,
    utxos: await admin.wallet.getUtxos(),
    changeAddress: admin.address,
    collateralUtxo: await collateralOf(admin),
    admin: { kind: "key", hash: admin.keyHash },
    registerScripts: [limitScript],
  });
  txs.walletMint = await admin.wallet.submitTx(
    await admin.wallet.signTx(mintTx, true),
  );
  await waitForTx(provider, txs.walletMint);
  const walletUtxo = await scriptOutputOf(provider, txs.walletMint, walletAddress);

  return {
    admin,
    members,
    threshold,
    config,
    settingsScript: settings,
    settingsAddress,
    settingsPolicy,
    settingsUtxo,
    walletScript: wallet,
    walletAddress,
    walletHash,
    walletPolicy: walletHash,
    walletParams,
    limitScript,
    limitHash,
    limitBound,
    datum,
    walletUtxo,
    txs,
  };
}

/** Deposit lovelace into the treasury (open deposits: no depositor scripts). */
export async function treasuryDeposit(
  provider: YaciProvider,
  ctx: TreasuryContext,
  depositor: Account,
  lovelace: bigint,
): Promise<UTxO> {
  const tx = await buildWalletDepositTx({
    txBuilder: newTxBuilder(provider),
    script: ctx.walletScript,
    walletUtxo: ctx.walletUtxo,
    datum: ctx.datum,
    deposit: [{ unit: "lovelace", quantity: lovelace.toString() }],
    outputIndex: 0,
    utxos: await depositor.wallet.getUtxos(),
    changeAddress: depositor.address,
    collateralUtxo: await collateralOf(depositor),
  });
  const hash = await depositor.wallet.submitTx(
    await depositor.wallet.signTx(tx, true),
  );
  await waitForTx(provider, hash);
  ctx.txs.deposit = hash;
  ctx.walletUtxo = await scriptOutputOf(provider, hash, ctx.walletAddress);
  return ctx.walletUtxo;
}

/**
 * Spend from the treasury: M-of-N member signatures + the spending
 * limit script. `signers` must meet the threshold; the first signer
 * pays fees and provides collateral. Throws (script evaluation
 * rejection) when the net outflow reaches the limit bound — callers
 * surface that rejection as security evidence.
 */
export async function treasurySpend(
  provider: YaciProvider,
  ctx: TreasuryContext,
  signers: Account[],
  payoutAddress: string,
  payoutLovelace: bigint,
): Promise<string> {
  if (signers.length < ctx.threshold) {
    throw new Error(
      `spend needs ${ctx.threshold} member signatures, got ${signers.length}`,
    );
  }
  const nftUnit = ctx.walletPolicy + WALLET_TOKEN_NAME;
  const changeAmount = computeChangeAmount(
    ctx.walletUtxo.output.amount,
    payoutLovelace,
    nftUnit,
  );
  const tx = await buildWalletSpendTx({
    txBuilder: newTxBuilder(provider),
    script: ctx.walletScript,
    walletUtxo: ctx.walletUtxo,
    settingsUtxo: ctx.settingsUtxo,
    datum: ctx.datum,
    payoutAddress,
    payoutAmount: [{ unit: "lovelace", quantity: payoutLovelace.toString() }],
    changeAmount,
    outputIndex: 0,
    utxos: await signers[0].wallet.getUtxos(),
    changeAddress: signers[0].address,
    collateralUtxo: await collateralOf(signers[0]),
    signers: signers.map((s) => s.keyHash),
    spenderScripts: [ctx.limitScript],
  });
  const hash = await signAndSubmitMulti(signers, tx);
  await waitForTx(provider, hash);
  ctx.walletUtxo = await scriptOutputOf(provider, hash, ctx.walletAddress);
  return hash;
}

/** Pre-flight limit check used by the UI before building a spend. */
export function checkSpendWithinLimit(ctx: TreasuryContext, payoutLovelace: bigint): void {
  assertWithinSpendingLimit(payoutLovelace, ctx.limitBound);
}
