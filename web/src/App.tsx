import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ADA,
  cancelVault,
  chainTip,
  claimVault,
  createMilestone,
  createVault,
  fmtAda,
  listEscrows,
  listVaults,
  loadDeployments,
  loadRoleWallets,
  loadTreasury,
  makeProvider,
  NETWORK,
  reclaimMilestone,
  releaseMilestone,
  shortAddr,
  treasuryDeposit,
  treasurySpend,
  type Deployments,
  type EscrowView,
  type RoleWallet,
  type TreasuryView,
  type VaultView,
} from "./chain.js";

type Tab = "dashboard" | "new-vault" | "treasury" | "milestones";

interface TxLog {
  label: string;
  hash?: string;
  error?: string;
  at: string;
}

function fmtTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export default function App() {
  const provider = useMemo(() => makeProvider(), []);
  const [tab, setTab] = useState<Tab>("dashboard");
  const [roles, setRoles] = useState<RoleWallet[]>([]);
  const [activeRole, setActiveRole] = useState<string>("locker");
  const [deployments, setDeployments] = useState<Deployments | null>(null);
  const [vaults, setVaults] = useState<VaultView[]>([]);
  const [escrows, setEscrows] = useState<EscrowView[]>([]);
  const [treasury, setTreasury] = useState<TreasuryView | null>(null);
  const [tip, setTip] = useState<{ slot: number; time: number } | null>(null);
  const [balances, setBalances] = useState<Record<string, bigint>>({});
  const [log, setLog] = useState<TxLog[]>([]);
  const [busy, setBusy] = useState<string>("");
  const [bootError, setBootError] = useState<string>("");

  // forms
  const [vaultAda, setVaultAda] = useState("25");
  const [vaultDuration, setVaultDuration] = useState("600");
  const [vaultGrace, setVaultGrace] = useState("3600");
  const [fundFromTreasury, setFundFromTreasury] = useState(false);
  const [depositAda, setDepositAda] = useState("50");
  const [spendAda, setSpendAda] = useState("10");
  const [spendSigners, setSpendSigners] = useState<string[]>(["locker", "memberB"]);
  const [msAda, setMsAda] = useState("5");
  const [msUnlock, setMsUnlock] = useState("120");
  const [msReclaim, setMsReclaim] = useState("3600");

  const role = (name: string) => roles.find((r) => r.role === name);
  const locker = role("locker");
  const beneficiary = role("beneficiary");

  const refresh = useCallback(async () => {
    const own = new Set(roles.map((r) => r.keyHash));
    const [t, v, e] = await Promise.all([
      chainTip(provider),
      listVaults(provider, own),
      listEscrows(provider, own),
    ]);
    setTip(t);
    setVaults(v);
    setEscrows(e);
    if (deployments) setTreasury(await loadTreasury(provider, deployments));
    const bals: Record<string, bigint> = {};
    for (const r of roles) {
      const utxos = await provider.fetchAddressUTxOs(r.address);
      bals[r.role] = utxos.reduce(
        (s, u) => s + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
        0n,
      );
    }
    setBalances(bals);
  }, [provider, deployments, roles]);

  useEffect(() => {
    (async () => {
      try {
        const [d, r] = await Promise.all([loadDeployments(), loadRoleWallets(provider)]);
        setDeployments(d);
        setRoles(r);
      } catch (err) {
        setBootError(err instanceof Error ? err.message : String(err));
      }
    })();
  }, [provider]);

  useEffect(() => {
    if (!deployments || roles.length === 0) return;
    refresh().catch((err) => setBootError(err instanceof Error ? err.message : String(err)));
    const id = setInterval(() => {
      refresh().catch(() => undefined);
    }, 8000);
    return () => clearInterval(id);
  }, [deployments, roles, refresh]);

  async function run(label: string, fn: () => Promise<string>) {
    setBusy(label);
    try {
      const hash = await fn();
      setLog((l) => [{ label, hash, at: new Date().toLocaleTimeString() }, ...l].slice(0, 12));
      await refresh();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setLog((l) => [{ label, error: message, at: new Date().toLocaleTimeString() }, ...l].slice(0, 12));
    } finally {
      setBusy("");
    }
  }

  const nowMs = tip ? tip.time * 1000 : Date.now();

  return (
    <div className="app">
      <header>
        <div>
          <h1>VestFlow</h1>
          <p className="tagline">Payroll &amp; grants that unlock themselves — Cardano DevX Hackathon</p>
        </div>
        <div className="chain-status">
          <span className="badge">{NETWORK === "devnet" ? "Yaci devnet" : "Preprod"}</span>
          {tip ? (
            <span>
              slot {tip.slot} · {fmtTime(tip.time * 1000)}
            </span>
          ) : (
            <span>connecting…</span>
          )}
          <button onClick={() => refresh().catch(() => undefined)} disabled={!!busy}>
            Refresh
          </button>
        </div>
      </header>

      {bootError && <div className="banner error">{bootError}</div>}
      {NETWORK === "devnet" && (
        <div className="banner">
          Demo mode: headless devnet wallets (Locker / Beneficiary / Members). Test funds only —
          never use these wallets on a public network.
        </div>
      )}

      <section className="roles">
        <span>Acting as:</span>
        {roles.map((r) => (
          <button
            key={r.role}
            className={activeRole === r.role ? "role active" : "role"}
            onClick={() => setActiveRole(r.role)}
            title={r.address}
          >
            {r.role} · {balances[r.role] !== undefined ? fmtAda(balances[r.role]) : "…"}
          </button>
        ))}
      </section>

      <nav className="tabs">
        {(["dashboard", "new-vault", "treasury", "milestones"] as Tab[]).map((t) => (
          <button key={t} className={tab === t ? "tab active" : "tab"} onClick={() => setTab(t)}>
            {t === "new-vault" ? "New Vault" : t[0].toUpperCase() + t.slice(1)}
          </button>
        ))}
      </nav>

      {tab === "dashboard" && (
        <section>
          <h2>Vesting vaults &amp; payout schedule</h2>
          {vaults.length === 0 && <p className="muted">No vaults on-chain yet. Create one from the New Vault tab.</p>}
          <div className="cards">
            {vaults.map((v) => {
              const mine = beneficiary && v.datum.beneficiary.hash === beneficiary.keyHash;
              const recoverable = nowMs > v.datum.recoveryTime;
              return (
                <article className="card" key={v.utxo.input.txHash + v.utxo.input.outputIndex}>
                  <div className="card-head">
                    <strong>{fmtAda(v.datum.vesting[0]?.total ?? 0n)}</strong>
                    <span className="muted">
                      {v.utxo.input.txHash.slice(0, 8)}…#{v.utxo.input.outputIndex}
                    </span>
                  </div>
                  <div className="bar">
                    <div className="bar-fill" style={{ width: `${Math.min(100, v.vestedPct)}%` }} />
                  </div>
                  <dl>
                    <dt>Vested</dt>
                    <dd>
                      {v.vestedPct.toFixed(1)}% · claimable {fmtAda(v.claimableNow)} · locked{" "}
                      {fmtAda(v.lockedLovelace)}
                    </dd>
                    <dt>Schedule</dt>
                    <dd>
                      {fmtTime(v.datum.startTime)} → {fmtTime(v.datum.endTime)} · recovery{" "}
                      {fmtTime(v.datum.recoveryTime)}
                    </dd>
                    <dt>Beneficiary</dt>
                    <dd>
                      {shortAddr(v.datum.beneficiary.hash)} {mine ? "(demo beneficiary)" : ""}
                    </dd>
                  </dl>
                  <div className="actions">
                    <button
                      disabled={!!busy || !beneficiary || v.claimableNow === 0n}
                      onClick={() =>
                        beneficiary && run("Claim vesting", () => claimVault(provider, beneficiary, v))
                      }
                    >
                      Claim {v.claimableNow > 0n ? fmtAda(v.claimableNow) : ""}
                    </button>
                    <button
                      disabled={!!busy || !locker || !recoverable}
                      title={recoverable ? "" : "Available after the recovery time"}
                      onClick={() => locker && run("Recover vault", () => cancelVault(provider, locker, v))}
                    >
                      Recover (locker)
                    </button>
                  </div>
                </article>
              );
            })}
          </div>

          <h3>Payout schedule</h3>
          <table>
            <thead>
              <tr>
                <th>Vault</th>
                <th>Total</th>
                <th>Vested</th>
                <th>Claimable now</th>
                <th>Fully vested</th>
                <th>Recovery opens</th>
              </tr>
            </thead>
            <tbody>
              {vaults.map((v) => (
                <tr key={v.utxo.input.txHash + "sched"}>
                  <td>{v.utxo.input.txHash.slice(0, 10)}…</td>
                  <td>{fmtAda(v.datum.vesting[0]?.total ?? 0n)}</td>
                  <td>{v.vestedPct.toFixed(1)}%</td>
                  <td>{fmtAda(v.claimableNow)}</td>
                  <td>{fmtTime(v.datum.endTime)}</td>
                  <td>{fmtTime(v.datum.recoveryTime)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {tab === "new-vault" && (
        <section className="panel">
          <h2>Create a vesting vault</h2>
          <p className="muted">
            The locker locks ADA into a ContractsLibrary <code>linear_vesting</code> vault for the
            demo beneficiary. With treasury funding on, the treasury first spends to the locker
            (2-of-3 signatures + spending-limit script), then the locker locks — two transactions,
            one flow.
          </p>
          <label>
            Amount (ADA)
            <input value={vaultAda} onChange={(e) => setVaultAda(e.target.value)} inputMode="decimal" />
          </label>
          <label>
            Vesting duration (seconds)
            <input value={vaultDuration} onChange={(e) => setVaultDuration(e.target.value)} inputMode="numeric" />
          </label>
          <label>
            Recovery grace after end (seconds)
            <input value={vaultGrace} onChange={(e) => setVaultGrace(e.target.value)} inputMode="numeric" />
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={fundFromTreasury}
              onChange={(e) => setFundFromTreasury(e.target.checked)}
            />
            Fund from treasury (Spend → Lock)
          </label>
          <button
            disabled={!!busy || !locker || !beneficiary || !deployments}
            onClick={() =>
              locker &&
              beneficiary &&
              deployments &&
              run(fundFromTreasury ? "Treasury spend + lock vault" : "Lock vault", async () => {
                const ada = BigInt(Math.round(Number(vaultAda) * 1_000_000));
                if (fundFromTreasury) {
                  const memberB = role("memberB");
                  if (!memberB) throw new Error("memberB wallet missing");
                  await treasurySpend(provider, deployments, [locker, memberB], locker.address, ada);
                }
                return createVault(
                  provider,
                  locker,
                  beneficiary,
                  ada,
                  Number(vaultDuration),
                  Number(vaultGrace),
                );
              })
            }
          >
            {busy || "Create vault"}
          </button>
        </section>
      )}

      {tab === "treasury" && (
        <section className="panel">
          <h2>Treasury — smart wallet, {treasury?.threshold ?? 2}-of-{treasury?.members.length ?? 3}</h2>
          {treasury ? (
            <>
              <dl>
                <dt>Wallet</dt>
                <dd>{shortAddr(treasury.address)}</dd>
                <dt>Balance</dt>
                <dd>{fmtAda(treasury.balance)}</dd>
                <dt>Spending limit</dt>
                <dd>
                  net outflow per spend must stay below {fmtAda(treasury.limitBound)} (delegated{" "}
                  <code>lovelace_spending_limit</code> script)
                </dd>
                <dt>Members</dt>
                <dd>{treasury.members.map(shortAddr).join(", ")}</dd>
              </dl>
              <div className="bar">
                <div
                  className="bar-fill warn"
                  style={{
                    width: `${Math.min(100, Number((treasury.limitBound * 100n) / (treasury.balance || 1n)))}%`,
                  }}
                />
              </div>
              <p className="muted">Bar: spending-limit bound relative to current balance.</p>
            </>
          ) : (
            <p className="muted">Loading treasury state…</p>
          )}

          <h3>Deposit</h3>
          <label>
            Amount (ADA)
            <input value={depositAda} onChange={(e) => setDepositAda(e.target.value)} inputMode="decimal" />
          </label>
          <button
            disabled={!!busy || !deployments || !role(activeRole)}
            onClick={() => {
              const r = role(activeRole);
              if (r && deployments)
                run("Treasury deposit", () =>
                  treasuryDeposit(provider, deployments, r, BigInt(Math.round(Number(depositAda) * 1_000_000))),
                );
            }}
          >
            Deposit as {activeRole}
          </button>

          <h3>Spend to locker (fund a vault)</h3>
          <label>
            Amount (ADA)
            <input value={spendAda} onChange={(e) => setSpendAda(e.target.value)} inputMode="decimal" />
          </label>
          <div className="signers">
            <span>Member signatures:</span>
            {roles
              .filter((r) => r.role !== "beneficiary")
              .map((r) => (
                <label key={r.role} className="check">
                  <input
                    type="checkbox"
                    checked={spendSigners.includes(r.role)}
                    onChange={(e) =>
                      setSpendSigners((s) =>
                        e.target.checked ? [...s, r.role] : s.filter((x) => x !== r.role),
                      )
                    }
                  />
                  {r.role}
                </label>
              ))}
          </div>
          <div className="actions">
            <button
              disabled={!!busy || !deployments || !locker}
              onClick={() => {
                if (!deployments || !locker) return;
                const signers = spendSigners
                  .map((n) => role(n))
                  .filter((r): r is RoleWallet => !!r);
                run("Treasury spend", () =>
                  treasurySpend(
                    provider,
                    deployments,
                    signers,
                    locker.address,
                    BigInt(Math.round(Number(spendAda) * 1_000_000)),
                  ),
                );
              }}
            >
              Spend
            </button>
            <button
              disabled={!!busy || !deployments || !locker || !treasury}
              title="Attempts a spend above the limit bound; the delegated script must reject it"
              onClick={() => {
                if (!deployments || !locker || !treasury) return;
                const memberB = role("memberB");
                if (!memberB) return;
                run("Over-limit spend (expect rejection)", () =>
                  treasurySpend(provider, deployments, [locker, memberB], locker.address, treasury.limitBound + 50n * ADA),
                );
              }}
            >
              Try over-limit spend
            </button>
          </div>
        </section>
      )}

      {tab === "milestones" && (
        <section>
          <div className="panel">
            <h2>New milestone bonus</h2>
            <p className="muted">
              Pre-funds a bonus into VestFlow&apos;s own <code>milestone_escrow</code> validator. The
              beneficiary is paid in full only when the locker attests (signs) a release at or after
              the unlock time; the locker can reclaim after the reclaim time.
            </p>
            <label>
              Bonus (ADA)
              <input value={msAda} onChange={(e) => setMsAda(e.target.value)} inputMode="decimal" />
            </label>
            <label>
              Unlock in (seconds)
              <input value={msUnlock} onChange={(e) => setMsUnlock(e.target.value)} inputMode="numeric" />
            </label>
            <label>
              Reclaim opens in (seconds)
              <input value={msReclaim} onChange={(e) => setMsReclaim(e.target.value)} inputMode="numeric" />
            </label>
            <button
              disabled={!!busy || !locker || !beneficiary}
              onClick={() =>
                locker &&
                beneficiary &&
                run("Lock milestone escrow", () =>
                  createMilestone(
                    provider,
                    locker,
                    beneficiary,
                    BigInt(Math.round(Number(msAda) * 1_000_000)),
                    Number(msUnlock),
                    Number(msReclaim),
                  ),
                )
              }
            >
              Lock bonus
            </button>
          </div>

          <h3>Milestone escrows</h3>
          {escrows.length === 0 && <p className="muted">No escrows on-chain.</p>}
          <div className="cards">
            {escrows.map((e) => (
              <article className="card" key={e.utxo.input.txHash + e.utxo.input.outputIndex}>
                <div className="card-head">
                  <strong>{fmtAda(e.lockedLovelace)}</strong>
                  <span className="muted">{e.utxo.input.txHash.slice(0, 8)}…</span>
                </div>
                <dl>
                  <dt>Unlock</dt>
                  <dd>
                    {fmtTime(e.datum.unlockTime)} {e.releasable ? "· releasable" : "· locked"}
                  </dd>
                  <dt>Reclaim</dt>
                  <dd>
                    {fmtTime(e.datum.reclaimTime)} {e.reclaimable ? "· reclaimable" : ""}
                  </dd>
                </dl>
                <div className="actions">
                  <button
                    disabled={!!busy || !locker || !beneficiary}
                    title={e.releasable ? "" : "Before unlock the validator rejects this at evaluation — try it"}
                    onClick={() =>
                      locker &&
                      beneficiary &&
                      run(e.releasable ? "Release milestone" : "Early release (expect rejection)", () =>
                        releaseMilestone(provider, locker, beneficiary, e),
                      )
                    }
                  >
                    Release (locker attests)
                  </button>
                  <button
                    disabled={!!busy || !locker || !beneficiary || !e.reclaimable}
                    onClick={() =>
                      locker &&
                      beneficiary &&
                      run("Reclaim milestone", () => reclaimMilestone(provider, locker, beneficiary, e))
                    }
                  >
                    Reclaim
                  </button>
                </div>
              </article>
            ))}
          </div>
        </section>
      )}

      <section className="txlog">
        <h2>Transactions</h2>
        {log.length === 0 && <p className="muted">No transactions yet this session.</p>}
        {log.map((entry, i) => (
          <div className={entry.error ? "tx error" : "tx"} key={i}>
            <span>
              {entry.at} · {entry.label}
            </span>
            {entry.hash && <code>{entry.hash}</code>}
            {entry.error && <code className="err-text">{entry.error.slice(0, 400)}</code>}
          </div>
        ))}
      </section>

      <footer>
        <p>
          ContractsLibrary validators (linear_vesting, smart_wallet, settings) + VestFlow&apos;s own
          milestone_escrow. Built with cardano-init + MeshJS on a Yaci devnet; preprod-ready via{" "}
          <code>VITE_NETWORK=preprod</code>.
        </p>
      </footer>
    </div>
  );
}
