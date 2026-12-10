# VestFlow

**Payroll & grants that unlock themselves.** VestFlow is a vesting and
scheduled-payout vault for teams and DAOs on Cardano: a multisig smart-wallet
treasury with spending limits funds linear vesting vaults for contributors,
contributors claim continuously as time passes, milestone bonuses unlock when
the locker confirms delivery, and unclaimed funds return to the locker after
a recovery grace period. Every rule is enforced by
[ContractsLibrary](https://github.com/input-output-hk/contracts-library)
validators — VestFlow's contribution is the composition, the orchestration,
the UI, and the demo harness.

Built for the **Cardano DevX Hackathon** (10–13 Dec 2026) with
[cardano-init](https://github.com/input-output-hk/cardano-init) +
ContractsLibrary, demoed on a local Yaci devnet.

## Team

- **Arief Kurnia** — solo entrant (implementation AI-assisted, disclosed).

## How it works

```
Treasury (smart_wallet, 2-of-3 multisig + lovelace spending limit)
   │  Spend (M-of-N + delegated spending-limit script)
   ▼
Locker (key) ──buildLockTx──▶ linear_vesting vault (beneficiary, schedule)
                                  │  Claim (vested portion, continuation keeps remainder)
                                  ▼
                               Beneficiary
   Milestone bonus = second vesting vault, locked only after the locker
   confirms delivery.  Recovery = locker Cancel after recoveryTime.
```

The treasury wallet cannot directly authorise vesting locks (the reference
smart wallet is spend/mint-only, no `withdraw` handler), so funding is an
honest two-step flow presented as one: treasury `Spend` pays the locker, the
locker builds the vesting lock. This matches how the ContractsLibrary specs
intend credentials to plug together.

## ContractsLibrary usage map

| Contract | Builders used | Where |
|---|---|---|
| `linear_vesting` | `buildLockTx`, `buildClaimTx`, `buildCancelTx`, `vestedQuantity`, `requiredRemainder`, `vestingScriptAddress` | `off-chain/src/vestflow-demo.ts` |
| `settings` | `buildLaunchTx` (2-of-3 wallet config) | treasury flow (12 Dec) |
| `smart_wallet` | `buildWalletMintTx`, `buildWalletDepositTx`, `buildWalletSpendTx` + `lovelaceSpendingLimitScript` | treasury flow (12 Dec) |
| `event_triggered_assets` | Tier-1 milestone = locker-gated second vesting lock; CIP-113 bond is stretch | milestone flow (11–12 Dec) |

Pinned versions (exact): `@contracts-library/meshjs@0.1.0`,
`@meshsdk/core@1.9.1`, `@meshsdk/core-cst@1.9.1`, Aiken v1.1.24.

## Run it

Prerequisites: Node 24, `just`, Aiken 1.1.24, Yaci DevKit.

```bash
cardano-init doctor        # dependency check
just build                 # Aiken blueprint + off-chain build
just test                  # on-chain + off-chain tests (+ devnet integration)

just -f devnet/Justfile dev   # persistent local devnet (writes ../.env seam)
cd off-chain
npx tsx src/vestflow-demo.ts  # core loop: lock -> partial claim -> full claim
```

The demo locks 100 tADA over a compressed window (`VEST_SECONDS`, default
180), claims ~50% mid-window (the continuation UTxO keeps the unvested
remainder locked), then claims in full after the end time. Every step asserts
balances/UTxOs from the indexer.

> Devnet note: on machines where the yaci-cli admin faucet (`:10000`) is
> unavailable, the harness funds wallets from a genesis UTxO via
> `cardano-cli` instead (`off-chain/src/devnet.ts`, `fundFromGenesis`).
> Script evaluation runs over Ogmios WebSocket with resolved input UTxOs so
> validators see true on-chain values.

## Status

- ✅ Day 1 (10 Dec): scaffold (first commit = cardano-init), pinned
  ContractsLibrary, vesting core loop proven on Yaci devnet
  (lock `ae23998a…`, partial claim `f6e64954…` with 50 ADA continuation,
  full claim `a4306ca7…` with no continuation).
- 🔜 Day 2: frontend (vaults, create, claim, milestones).
- 🔜 Day 3: treasury + spending-limit security beats, recovery.
- 🔜 Day 4: polish, cold-start rehearsal, submit.

## Security notes

- VestFlow ships **no custom validators in v1** — all on-chain rules are the
  ContractsLibrary validators (vesting invariants I1–I7; smart-wallet M-of-N
  floor + delegated scripts).
- Locks are only ever built through `buildLockTx` (the on-chain lock is not
  validated, so the builder's schedule/bundle checks are the guardrail).
- Over-limit treasury spends and early cancels are rejected on-chain; the UI
  surfaces validator rejections verbatim as security evidence.
- Demo runs on a local devnet with test funds only. No mainnet funds.

## Open-source components

- [cardano-init](https://github.com/input-output-hk/cardano-init) — project scaffold (first commit).
- [ContractsLibrary](https://github.com/input-output-hk/contracts-library) (Apache-2.0) — validators + MeshJS builders; `off-chain/src/devnet.ts` adapts its e2e devnet harness patterns (patched provider, tip-derived slot config).
- [MeshJS](https://meshjs.dev), [Aiken](https://aiken-lang.org), [Yaci DevKit](https://devkit.yaci.xyz).

## Licence

Apache-2.0.
