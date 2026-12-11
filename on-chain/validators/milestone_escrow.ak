use aiken/collection/list
use aiken/interval.{Finite, Interval, IntervalBound, PositiveInfinity, everything}
use cardano/address.{VerificationKey, from_script, from_verification_key}
use cardano/assets
use cardano/transaction.{
  Input, NoDatum, Output, OutputReference, Transaction, find_input, placeholder,
}

// VestFlow milestone escrow — VestFlow's own validator.
//
// A milestone bonus is pre-funded into an escrow UTxO guarded by this
// spending validator. The bonus reaches the beneficiary only when the
// locker attests delivery by signing a `Release` transaction whose
// validity range starts at or after `unlock_time`, and the transaction
// pays the beneficiary at least the full escrowed lovelace. If the
// milestone is never released, the locker can `Reclaim` the escrow once
// the validity range starts at or after `reclaim_time`.
//
// Rules enforced on-chain (both actions):
//   - the locker must be an extra signatory (the attestation);
//   - the validity-range lower bound must be finite, inclusive, and at
//     or after the action's time gate (`unlock_time` / `reclaim_time`);
//   - the payee (beneficiary on Release, locker on Reclaim) must receive
//     outputs totalling at least the escrowed lovelace — fees come from
//     the transaction's other inputs, never from the escrow;
//   - the datum itself must be sane (`unlock_time < reclaim_time`), so a
//     malformed escrow can never be released early by construction.

/// Inline datum of a milestone escrow UTxO. Times are POSIX milliseconds.
pub type MilestoneDatum {
  locker: ByteArray,
  beneficiary: ByteArray,
  unlock_time: Int,
  reclaim_time: Int,
}

/// How the escrow is spent.
pub type MilestoneAction {
  /// Locker attests the milestone: pay the beneficiary in full.
  Release
  /// Milestone never released: locker recovers the escrow in full.
  Reclaim
}

/// True when the validity range starts at or after `gate` (POSIX ms).
/// An unbounded or exclusive lower bound never satisfies a gate: the
/// builders set `invalidBefore`, which yields an inclusive finite bound.
fn lower_bound_at_least(range: Interval, gate: Int) -> Bool {
  when range.lower_bound is {
    IntervalBound { bound_type: Finite(start), is_inclusive: True } ->
      start >= gate
    _ -> False
  }
}

/// Total lovelace paid to verification-key payment credential `hash`.
fn paid_to(outputs: List<Output>, hash: ByteArray) -> Int {
  list.foldl(
    outputs,
    0,
    fn(output, total) {
      if output.address.payment_credential == VerificationKey(hash) {
        total + assets.lovelace_of(output.value)
      } else {
        total
      }
    },
  )
}

validator milestone_escrow {
  spend(
    datum: Option<MilestoneDatum>,
    redeemer: MilestoneAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(d) = datum
    expect Some(own) = find_input(tx.inputs, own_ref)
    let locked = assets.lovelace_of(own.output.value)
    let attested = list.has(tx.extra_signatories, d.locker)
    let sane = d.unlock_time < d.reclaim_time
    when redeemer is {
      Release ->
        attested && sane && lower_bound_at_least(
          tx.validity_range,
          d.unlock_time,
        ) && paid_to(tx.outputs, d.beneficiary) >= locked
      Reclaim ->
        attested && sane && lower_bound_at_least(
          tx.validity_range,
          d.reclaim_time,
        ) && paid_to(tx.outputs, d.locker) >= locked
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------

const locker_hash = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const beneficiary_hash =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const stranger_hash = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const escrow_lovelace = 20_000_000

const unlock_time = 1_000_000

const reclaim_time = 4_600_000

fn test_datum() -> MilestoneDatum {
  MilestoneDatum {
    locker: locker_hash,
    beneficiary: beneficiary_hash,
    unlock_time,
    reclaim_time,
  }
}

/// Validity range starting (inclusively) at `start` ms, unbounded above.
fn range_from(start: Int) -> Interval {
  Interval {
    lower_bound: IntervalBound {
      bound_type: Finite(start),
      is_inclusive: True,
    },
    upper_bound: IntervalBound {
      bound_type: PositiveInfinity,
      is_inclusive: True,
    },
  }
}

fn escrow_input() -> Input {
  Input {
    output_reference: OutputReference {
      transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
      output_index: 0,
    },
    output: Output {
      address: from_script(
        #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
      ),
      value: assets.from_lovelace(escrow_lovelace),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

fn pay_output(hash: ByteArray, lovelace: Int) -> Output {
  Output {
    address: from_verification_key(hash),
    value: assets.from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

fn escrow_tx(
  outputs: List<Output>,
  signatories: List<ByteArray>,
  range: Interval,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [escrow_input()],
    outputs,
    extra_signatories: signatories,
    validity_range: range,
  }
}

fn own_ref() -> OutputReference {
  escrow_input().output_reference
}

test release_at_unlock_pays_beneficiary() {
  let tx =
    escrow_tx(
      [pay_output(beneficiary_hash, escrow_lovelace)],
      [locker_hash],
      range_from(unlock_time),
    )
  milestone_escrow.spend(Some(test_datum()), Release, own_ref(), tx)
}

test release_after_unlock_with_extra_output() {
  // Paying more than the escrow (e.g. change merged in) still passes.
  let tx =
    escrow_tx(
      [
        pay_output(beneficiary_hash, escrow_lovelace + 5_000_000),
        pay_output(stranger_hash, 2_000_000),
      ],
      [locker_hash, stranger_hash],
      range_from(unlock_time + 60_000),
    )
  milestone_escrow.spend(Some(test_datum()), Release, own_ref(), tx)
}

test fail_release_before_unlock() fail {
  let tx =
    escrow_tx(
      [pay_output(beneficiary_hash, escrow_lovelace)],
      [locker_hash],
      range_from(unlock_time - 1),
    )
  milestone_escrow.spend(Some(test_datum()), Release, own_ref(), tx)
}

test fail_release_without_locker_attestation() fail {
  let tx =
    escrow_tx(
      [pay_output(beneficiary_hash, escrow_lovelace)],
      [beneficiary_hash],
      range_from(unlock_time + 60_000),
    )
  milestone_escrow.spend(Some(test_datum()), Release, own_ref(), tx)
}

test fail_release_pays_stranger() fail {
  let tx =
    escrow_tx(
      [pay_output(stranger_hash, escrow_lovelace)],
      [locker_hash],
      range_from(unlock_time + 60_000),
    )
  milestone_escrow.spend(Some(test_datum()), Release, own_ref(), tx)
}

test fail_release_underpays_beneficiary() fail {
  let tx =
    escrow_tx(
      [pay_output(beneficiary_hash, escrow_lovelace - 1)],
      [locker_hash],
      range_from(unlock_time + 60_000),
    )
  milestone_escrow.spend(Some(test_datum()), Release, own_ref(), tx)
}

test fail_release_with_unbounded_range() fail {
  let tx =
    escrow_tx(
      [pay_output(beneficiary_hash, escrow_lovelace)],
      [locker_hash],
      everything,
    )
  milestone_escrow.spend(Some(test_datum()), Release, own_ref(), tx)
}

test reclaim_after_reclaim_time_pays_locker() {
  let tx =
    escrow_tx(
      [pay_output(locker_hash, escrow_lovelace)],
      [locker_hash],
      range_from(reclaim_time),
    )
  milestone_escrow.spend(Some(test_datum()), Reclaim, own_ref(), tx)
}

test fail_reclaim_before_reclaim_time() fail {
  // Even after unlock_time, reclaim must wait for reclaim_time.
  let tx =
    escrow_tx(
      [pay_output(locker_hash, escrow_lovelace)],
      [locker_hash],
      range_from(unlock_time + 60_000),
    )
  milestone_escrow.spend(Some(test_datum()), Reclaim, own_ref(), tx)
}

test fail_reclaim_without_locker_signature() fail {
  let tx =
    escrow_tx(
      [pay_output(locker_hash, escrow_lovelace)],
      [beneficiary_hash],
      range_from(reclaim_time + 60_000),
    )
  milestone_escrow.spend(Some(test_datum()), Reclaim, own_ref(), tx)
}

test fail_spend_without_datum() fail {
  let tx =
    escrow_tx(
      [pay_output(beneficiary_hash, escrow_lovelace)],
      [locker_hash],
      range_from(unlock_time + 60_000),
    )
  milestone_escrow.spend(None, Release, own_ref(), tx)
}

test fail_release_with_insane_datum() fail {
  // unlock_time >= reclaim_time: the escrow can never be spent.
  let insane =
    MilestoneDatum {
      locker: locker_hash,
      beneficiary: beneficiary_hash,
      unlock_time: reclaim_time,
      reclaim_time,
    }
  let tx =
    escrow_tx(
      [pay_output(beneficiary_hash, escrow_lovelace)],
      [locker_hash],
      range_from(reclaim_time + 60_000),
    )
  milestone_escrow.spend(Some(insane), Release, own_ref(), tx)
}
