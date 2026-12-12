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
| `linear_vesting` | `buildLockTx`, `buildClaimTx`, `buildCancelTx`, `vestedQuantity`, `requiredRemainder`, `vestingScriptAddress` | `off-chain/src/vestflow-demo.ts`, `vestflow-day2.ts`, `web/src/chain.ts` |
| `settings` | `buildLaunchTx` (2-of-3 wallet config) | `off-chain/src/treasury.ts` |
| `smart_wallet` | `buildWalletMintTx`, `buildWalletDepositTx`, `buildWalletSpendTx` + `lovelaceSpendingLimitScript` | `off-chain/src/treasury.ts`, `web/src/chain.ts` |
| `milestone_escrow` (**VestFlow's own validator**) | Aiken spend validator + Mesh bindings from the CIP-57 blueprint | `on-chain/validators/milestone_escrow.ak`, `off-chain/src/milestone-escrow.ts`, `spec/milestone-escrow.md` |

Milestone bonuses are pre-funded into VestFlow's own `milestone_escrow`
validator: the beneficiary is paid in full only when the locker attests
(signs) a release at or after `unlock_time`; the locker reclaims after
`reclaim_time`. The CIP-113 `event_triggered_assets` bond remains a
stretch-tier alternative and is not required by the shipped flow.

Pinned versions (exact): `@contracts-library/meshjs@0.1.0`,
`@meshsdk/core@1.9.1`, `@meshsdk/core-cst@1.9.1`, Aiken v1.1.24.

## Run it

Prerequisites: Node 24, `just`, Aiken 1.1.24, Yaci DevKit.

```bash
cardano-init doctor        # dependency check
just build                 # Aiken blueprint + off-chain + frontend build
just test                  # on-chain (17) + off-chain (18) + web typecheck + devnet integration + full e2e

just -f devnet/Justfile dev   # persistent local devnet (writes ../.env seam)
just -f off-chain/Justfile demo-day2   # full e2e: treasury -> vesting -> milestone -> recovery
just frontend              # web UI on http://localhost:5173 (local devnet)
just frontend-preprod      # web UI on http://localhost:5173 (Cardano preprod)
```

If `yaci-devkit up` refuses to start because its port check misreports
free ports as busy (seen on some VMs), `just test` automatically falls
back to starting the same devnet components manually
(`devnet/scripts/manual-devnet.sh` + `devnet/scripts/admin-shim.mjs`);
you can also run that fallback directly for a persistent devnet:
`sh devnet/scripts/manual-devnet.sh start`.

The day-1 demo (`off-chain/src/vestflow-demo.ts`) locks 100 tADA over a
compressed window (`VEST_SECONDS`, default 180), claims ~50% mid-window
(the continuation UTxO keeps the unvested remainder locked), then claims
in full after the end time. The day-2 e2e (`vestflow-day2.ts`) runs the
whole product: settings 2-of-3 launch, treasury mint with a 150 tADA
spending limit, 500 tADA deposit, a 100 tADA two-signature Spend funding
the vesting lock, partial/full claims, milestone escrow release and
reclaim, recovery cancel — plus four rejection proofs (early milestone
release, over-limit spend, under-threshold spend, early cancel). It
writes `deployments/devnet-day2.json` and the frontend's runtime state
(`web/public/deployments.json`, `web/public/demo-wallets.json` — local
devnet throwaways, gitignored).

### Frontend

`just frontend` serves the MeshJS web app: dashboard with live vested
bars and the payout schedule, vault creation (optionally treasury-funded:
Spend → Lock in one flow), claims and recovery, the treasury panel
(balance, spending-limit meter, member-signature selection, an
over-limit spend demo that surfaces the script rejection), and milestone
escrows with release/reclaim. Demo mode signs with headless role
wallets (Locker / Beneficiary / MemberB / MemberC) because CIP-30
extensions cannot see a local devnet. For preprod, one command does
everything: `just frontend-preprod` prepares the web runtime state
from `deployments/preprod.json` + the throwaway role wallets in
`off-chain/.env.local`, smoke-checks the live preprod
treasury/settings/vault state, then serves the UI with
`VITE_NETWORK=preprod` (Blockfrost project id optional via
`VITE_BLOCKFROST_PROJECT_ID` — the public Koios API is the fallback,
with live cost models fetched from Koios `epoch_params` so script
transactions evaluate against preprod's real parameters). On
preprod the dashboard filters the shared script addresses to vaults
and escrows where a role wallet is locker or beneficiary. To prove
the preprod path end-to-end with a fresh vault (lock 6 tADA,
partial claim, full claim), run
`just -f off-chain/Justfile web-preprod-proof`.

### Preprod deployment

`just -f off-chain/Justfile deploy-preprod` lands the same composition on
Cardano preprod and writes `deployments/preprod.json` (script addresses,
policy IDs, transaction hashes). Provider: Blockfrost when
`BLOCKFROST_PROJECT_ID` is set, otherwise the public Koios preprod API
(a Demeter Flexible Blockfrost-compatible key drops into the same slot).
Wallets are throwaway mnemonics in `off-chain/.env.local` (gitignored);
fund the printed locker address from the
[official testnet faucet](https://docs.cardano.org/cardano-testnets/tools/faucet/)
(preprod, ≥250 tADA) and re-run.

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
- ✅ Day 2 (11 Dec): `milestone_escrow` validator + 12 Aiken tests
  (`aiken check` 17/17), treasury composition (settings 2-of-3 +
  smart wallet + spending limit), full devnet e2e green with rejection
  evidence (`deployments/devnet-day2.json`), MeshJS frontend
  (dashboard, create vault, claim, treasury, milestones), preprod
  deployment (see below).
- ✅ Day 3 (12 Dec): frontend genuinely runs against preprod —
  `just frontend-preprod` (state preparation + live smoke-check +
  UI), Koios fallback fixed (live cost models, tip, budget
  padding), dashboard filters shared script addresses to own
  vaults/escrows, fresh preprod vault lock/partial/full claim
  through the frontend's builder paths (txs below).
- 🔜 Day 4: freeze + submit (target 13 Dec 18:00 WIB; deadline
  14 Dec 01:00 WIB).

## Deployments

Script addresses and policy IDs are recorded per network in
`deployments/` (`devnet-day2.json`, `preprod.json`) with every
transaction hash. The vesting and milestone script hashes are
network-independent (same scripts, testnet addresses on both):

| Script | Hash |
|---|---|
| `linear_vesting` | `22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1` |
| `milestone_escrow` | `edadb45cb372ae701089419a5c1532ba1feee95f663040fe8c66ceb2` |

Preprod (11 Dec 2026; full record in `deployments/preprod.json`):

| Contract | Script address | Policy ID / script hash |
|----------|----------------|-------------------------|
| `linear_vesting` | `addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq` | `22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1` |
| `milestone_escrow` | `addr_test1wrk6mdzukde2uuqs39qe5hq4x2aplmhftanrqs8733nvavsma7ma7` | `edadb45cb372ae701089419a5c1532ba1feee95f663040fe8c66ceb2` |
| settings (treasury config) | `addr_test1wpeqrw5m2mjkkda9guaftsuz5secvfmru0h69cku5szp94ge6ug09` | `7201ba9b56e56b37a5473a95c382a433862763e3efa2e2dca40412d5` |
| smart wallet (treasury) | `addr_test1wr5pkwztqagpsjmmayssclgcpmfp0gz625kaaq6sj2thnhcmsj5a8` | `e81b384b0750184b7be9210c7d180ed217a05a552dde8350929779df` |
| lovelace spending limit | — (withdrawal script) | `2784b48469b2f089937542d4a8dcf5ea9cd392e8b3eb81376422ff53` |

Treasury: 2-of-3 multisig, 50 tADA spending limit. The preprod run
exercised the same flow as the devnet demo (settings launch, treasury
mint/deposit/spend, vesting lock with partial + full claim, milestone
release and reclaim, recovery cancel) and proved both script
rejections on-chain (early milestone release, over-limit spend).
Key transactions (verify at
`https://preprod.cardanoscan.io/transaction/<hash>`):

- Settings launch: `319a444d72996fe4578c5b9b0fc3bec4eca496f8985dcf3fa653858a500ba378`
- Treasury mint: `911c0dd20641140008f3f4763b61387227e2811ff5d8f41e9332264b4700e613`
- Treasury spend (2-of-3): `fbdfc9da53c27b2617b1b931ed5cff4505590ca676287fbdea7e318fd3b72169`
- Vesting lock: `d7e8014650582a53fe09a1a55b0c06c759aaa401890b6449983699d3a0d7fc0c`
- Partial claim: `90ddcd5ef41b01ca7b2ed8c3d2bbd8211af8da5f2cfd0e625f93788ab180073f`
- Milestone release: `2e9d1abcff0af173c26ce943e3dd2879c9a11308f87e46041e87eee8af542c95`
- Full claim: `abe6756725a090aa0f1a0a677a98fe25cd043b64f78a5321ab235cb4b625c04e`
- Recovery cancel: `b15e0ed7987ef3322ec9bd8b17ae69cdf18eb034e444ed503e85699b07af8a23`
- Milestone reclaim: `90091f1834412887af80814721aa1816a22125adb6986dff625867771beed77f`
- Day-3 fresh vault (12 Dec, 6 tADA / 240s, frontend builder paths):
  lock `13dfe659e95cad4d0122b0290ef9ee9d89691097bb393b7da2ac37d5f12f180b`,
  partial claim `75af7862cd1968d341b429c20caba07af538bb54926b9f80c251db1a1f83ee5e`,
  full claim `4853b596156ae99ccc238534bacdc1da4e1cc34fba83a6ab66cd7fedfa2b49f7`

## Security notes

- On-chain rules come from the ContractsLibrary validators (vesting
  invariants I1–I7; smart-wallet M-of-N floor + delegated scripts) plus
  VestFlow's own `milestone_escrow` (locker attestation, unlock/reclaim
  time gates, full-payment accounting — see `spec/milestone-escrow.md`).
- Locks are only ever built through `buildLockTx` (the on-chain lock is not
  validated, so the builder's schedule/bundle checks are the guardrail).
- Over-limit treasury spends, under-threshold spends, early milestone
  releases and early cancels are rejected; the UI surfaces validator
  rejections verbatim as security evidence.
- Test funds only (local devnet + preprod). No mainnet funds, no real
  keys in the repo: demo/preprod mnemonics live in gitignored files.

## Open-source components

- [cardano-init](https://github.com/input-output-hk/cardano-init) — project scaffold (first commit).
- [ContractsLibrary](https://github.com/input-output-hk/contracts-library) (Apache-2.0) — validators + MeshJS builders; `off-chain/src/devnet.ts` adapts its e2e devnet harness patterns (patched provider, tip-derived slot config).
- [MeshJS](https://meshjs.dev), [Aiken](https://aiken-lang.org), [Yaci DevKit](https://devkit.yaci.xyz).

## Licence

Apache-2.0.
