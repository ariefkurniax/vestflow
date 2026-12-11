# Milestone escrow — VestFlow's own validator

VestFlow's milestone bonuses are pre-funded into an escrow UTxO guarded by
`milestone_escrow` (`on-chain/validators/milestone_escrow.ak`), the one
validator VestFlow authors itself. Everything else (linear vesting, the
multisig treasury, protocol settings) composes ContractsLibrary
validators; the escrow is where VestFlow's own on-chain rule lives: a
bonus is released only on the locker's attestation, never before its
unlock time, and never partially skimmed.

## Actors

- **Locker** — funds the escrow, attests milestone delivery, may reclaim
  an unreleased escrow after the reclaim time.
- **Beneficiary** — receives the full escrowed amount on release. The
  beneficiary cannot trigger a release alone.

## Validator: `milestone_escrow` (spend, no parameters)

- **Datum** (inline, `MilestoneDatum`):
  - `locker: ByteArray` — locker verification-key hash.
  - `beneficiary: ByteArray` — beneficiary verification-key hash.
  - `unlock_time: Int` — POSIX milliseconds; earliest release.
  - `reclaim_time: Int` — POSIX milliseconds; earliest reclaim.
- **Redeemer** (`MilestoneAction`): `Release` | `Reclaim`.
- **Rules** (both actions):
  1. The locker is an extra signatory of the spending transaction (the
     attestation). A beneficiary-only or stranger-signed spend fails.
  2. The validity-range lower bound is finite, inclusive, and at or
     after the action's gate (`unlock_time` for `Release`,
     `reclaim_time` for `Reclaim`). An unbounded range never passes.
  3. The payee receives outputs totalling at least the escrowed
     lovelace (`beneficiary` on `Release`, `locker` on `Reclaim`).
     Fees are paid from the transaction's other inputs, so the escrow
     cannot be skimmed by underpayment.
  4. The datum is sane: `unlock_time < reclaim_time`. A malformed
     escrow is unspendable rather than releasable early.

## Transactions

- **Lock** — locker pays lovelace to the script address with the inline
  datum. No script runs; the off-chain builder validates the schedule
  (`unlock_time < reclaim_time`, both in the future) before locking.
- **Release** — spends the escrow with `Release`, locker as required
  signer, `invalidBefore` at the first slot starting at or after
  `unlock_time`, one output paying the beneficiary the full escrowed
  lovelace, collateral + fees from the locker's wallet.
- **Reclaim** — same shape with `Reclaim`, gate `reclaim_time`, output
  paying the locker in full.

## Invariants

- I1: escrowed lovelace leaves only to the beneficiary (release) or the
  locker (reclaim), in full, never split to a third party by the
  validator's accounting (extra outputs from other inputs are the
  transaction builder's business; the escrow's lovelace is fully
  accounted to the payee).
- I2: no release before `unlock_time`, no reclaim before
  `reclaim_time`, regardless of signatures.
- I3: no spend without the locker's signature.
- I4: time is read from the validity-range lower bound, the same
  convention as ContractsLibrary's `linear_vesting`, so builders use
  the same slot conversion on devnet, preprod, and mainnet.

## Tests

`aiken check` runs 12 unit tests in the validator file: release at and
after unlock, reclaim at reclaim time, and rejections for early
release, missing attestation, wrong payee, underpayment, unbounded
range, early reclaim, missing datum, and an insane datum. The devnet
end-to-end run additionally proves an early release is rejected by
script evaluation and a post-unlock release lands on-chain.
