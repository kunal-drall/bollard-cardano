//// Tests for the `facility` validator: one happy path per redeemer, plus the
//// attacks from `spec/threat-model.md`.

use aiken/collection/list
use aiken/crypto
use aiken/interval
use aiken/primitive/bytearray
use aiken/primitive/string
use bollard/fixtures.{
  active_datum, ada, beacon, borrower_pkh, borrower_stake_pkh, facility_input,
  facility_output, facility_policy, facility_ref, funded_at, grace_ms, id,
  interval_ms, key_input, key_output, lender, lender_pkh, loan, open_datum,
  params, plus, seed, settings_input, settings_name, settings_policy, stake_pkh,
  stranger_pkh, tagged_output, treasury_pkh, tx, wallet_hash, wallet_input,
  wallet_nft, wallet_output, with_status,
}
use bollard/types.{
  Active, Burn, Cancel, Claim, Create, Defaulted, FacilityDatum, Finish,
  Foreclose, Fund, MarkDefault, Release, Repaid, Repay,
}
use bollard/utils
use cardano/address
use cardano/assets
use cardano/transaction.{Input, Output, OutputReference, Transaction}
use facility

fn run(d: FacilityDatum, redeemer, t: Transaction) -> Bool {
  facility.facility.spend(
    settings_policy,
    settings_name,
    Some(d),
    redeemer,
    facility_ref(),
    t,
  )
}

fn run_mint(redeemer, t: Transaction) -> Bool {
  facility.facility.mint(
    settings_policy,
    settings_name,
    redeemer,
    facility_policy,
    t,
  )
}

// ===================================================================== Create

fn seed_input() -> Input {
  Input {
    output_reference: seed(),
    output: key_output(borrower_pkh, ada(10_000_000)),
  }
}

fn open_tx(d: FacilityDatum, paused: Bool) -> Transaction {
  tx(
    [seed_input()],
    [settings_input(params(paused, 50))],
    [facility_output(d, 0), wallet_output(0)],
    beacon() |> plus(wallet_nft()),
    interval.everything,
    [borrower_pkh],
  )
}

test create_ok() {
  run_mint(Create { seed: seed() }, open_tx(open_datum(), False))
}

test create_fails_when_paused() fail {
  run_mint(Create { seed: seed() }, open_tx(open_datum(), True))
}

test create_fails_without_borrower_signature() fail {
  // Naming someone else as borrower, e.g. a business lenders trust.
  let t =
    Transaction { ..open_tx(open_datum(), False), extra_signatories: [stranger_pkh] }
  run_mint(Create { seed: seed() }, t)
}

test create_fails_without_seed() fail {
  let t = Transaction { ..open_tx(open_datum(), False), inputs: [] }
  run_mint(Create { seed: seed() }, t)
}

test create_fails_with_grace_below_minimum() fail {
  run_mint(
    Create { seed: seed() },
    open_tx(FacilityDatum { ..open_datum(), grace_ms: 999 }, False),
  )
}

test create_fails_when_repayments_below_principal() fail {
  run_mint(
    Create { seed: seed() },
    open_tx(FacilityDatum { ..open_datum(), installment: 300 }, False),
  )
}

test create_fails_without_payees() fail {
  run_mint(
    Create { seed: seed() },
    open_tx(FacilityDatum { ..open_datum(), payees: [] }, False),
  )
}

test create_fails_with_wrong_seed_in_datum() fail {
  let other = OutputReference { transaction_id: #"0123", output_index: 0 }
  run_mint(
    Create { seed: seed() },
    open_tx(FacilityDatum { ..open_datum(), seed: other }, False),
  )
}

test create_fails_when_not_open() fail {
  run_mint(Create { seed: seed() }, open_tx(active_datum(0), False))
}

test create_fails_with_script_borrower() fail {
  // A script might be unable to spend a foreclosure refund sent to it.
  let d =
    FacilityDatum { ..open_datum(), borrower: address.Script(borrower_pkh) }
  let t =
    Transaction {
      ..open_tx(d, False),
      withdrawals: [Pair(address.Script(borrower_pkh), 0)],
    }
  run_mint(Create { seed: seed() }, t)
}

test create_fails_when_borrower_is_a_payee() fail {
  let d =
    FacilityDatum {
      ..open_datum(),
      payees: [address.VerificationKey(borrower_pkh)],
    }
  run_mint(Create { seed: seed() }, open_tx(d, False))
}

test create_ok_with_most_instalments() {
  let d = FacilityDatum { ..open_datum(), installments: 1_000 }
  run_mint(Create { seed: seed() }, open_tx(d, False))
}

test create_fails_with_too_many_instalments() fail {
  // An app drawing one row per instalment would hang on 2^32 of them.
  let d = FacilityDatum { ..open_datum(), installments: 1_001 }
  run_mint(Create { seed: seed() }, open_tx(d, False))
}

test create_ok_with_32_payees() {
  let payees =
    list.map(
      list.range(1, 32),
      fn(i) { address.VerificationKey(bytearray.push(#"", i) |> pad28) },
    )
  run_mint(
    Create { seed: seed() },
    open_tx(FacilityDatum { ..open_datum(), payees }, False),
  )
}

test create_fails_with_oversized_datum() fail {
  // A 12 KB payee would make foreclosure too large for any transaction.
  let huge = bytearray.from_string(string_of(12_000))
  let d =
    FacilityDatum { ..open_datum(), payees: [address.VerificationKey(huge)] }
  run_mint(Create { seed: seed() }, open_tx(d, False))
}

test create_fails_when_wallet_starts_with_tokens() fail {
  // Born stuffed, the wallet's own spend check would not fit the budget.
  let junk = assets.from_asset(#"7070", #"6a756e6b", 1)
  let t = open_tx(open_datum(), False)
  let outputs =
    list.map(
      t.outputs,
      fn(o) {
        if o == wallet_output(0) {
          Output { ..o, value: assets.merge(o.value, junk) }
        } else {
          o
        }
      },
    )
  run_mint(
    Create { seed: seed() },
    Transaction { ..t, outputs, mint: assets.merge(t.mint, junk) },
  )
}

/// `open_tx` with the new wallet's output moved to `wallet_at`.
fn open_with_wallet_at(
  d: FacilityDatum,
  wallet_at: address.Address,
) -> Transaction {
  let t = open_tx(d, False)
  let outputs =
    list.map(
      t.outputs,
      fn(o) {
        if o == wallet_output(0) {
          Output { ..o, address: wallet_at }
        } else {
          o
        }
      },
    )
  Transaction { ..t, outputs }
}

test create_ok_with_unstaked_wallet() {
  let d = FacilityDatum { ..open_datum(), wallet_stake: None }
  run_mint(
    Create { seed: seed() },
    open_with_wallet_at(d, address.from_script(wallet_hash)),
  )
}

test create_fails_when_wallet_staked_with_another_key() fail {
  // Clients look for the wallet at the address the datum names.
  let elsewhere =
    address.from_script(wallet_hash)
      |> address.with_delegation_key(stranger_pkh)
  run_mint(
    Create { seed: seed() },
    open_with_wallet_at(open_datum(), elsewhere),
  )
}

test create_fails_when_wallet_unstaked_but_datum_names_a_key() fail {
  run_mint(
    Create { seed: seed() },
    open_with_wallet_at(open_datum(), address.from_script(wallet_hash)),
  )
}

test create_fails_when_wallet_staked_but_datum_names_none() fail {
  let d = FacilityDatum { ..open_datum(), wallet_stake: None }
  run_mint(Create { seed: seed() }, open_tx(d, False))
}

test create_fails_when_wallet_staked_with_a_script() fail {
  let scripted =
    address.from_script(wallet_hash)
      |> address.with_delegation_script(borrower_stake_pkh)
  run_mint(
    Create { seed: seed() },
    open_with_wallet_at(open_datum(), scripted),
  )
}

fn pad28(b: ByteArray) -> ByteArray {
  bytearray.concat(b, bytearray.from_string(string_of(27)))
}

fn string_of(n: Int) -> String {
  list.foldl(list.range(1, n), @"", fn(_, s) { string.concat(s, @"x") })
}

test create_fails_without_wallet() fail {
  let t = Transaction { ..open_tx(open_datum(), False), mint: beacon() }
  run_mint(Create { seed: seed() }, t)
}

test create_fails_minting_two_beacons() fail {
  let t = Transaction {
    ..open_tx(open_datum(), False),
    mint: beacon()
      |> plus(wallet_nft())
      |> plus(assets.from_asset(facility_policy, "other", 1)),
  }
  run_mint(Create { seed: seed() }, t)
}

test create_fails_with_reference_script() fail {
  let out = Output {
    ..facility_output(open_datum(), 0),
    reference_script: Some(#"00"),
  }
  let t = Transaction {
    ..open_tx(open_datum(), False),
    outputs: [out, wallet_output(0)],
  }
  run_mint(Create { seed: seed() }, t)
}

test burn_ok_only_negative() {
  let t = tx(
    [],
    [],
    [],
    assets.from_asset(facility_policy, id(), -1),
    interval.everything,
    [],
  )
  run_mint(Burn, t)
}

test burn_cannot_mint() fail {
  run_mint(Burn, tx([], [], [], beacon(), interval.everything, []))
}

// ======================================================================= Fund

fn funded() -> FacilityDatum {
  FacilityDatum { ..active_datum(0), lender: Some(lender()) }
}

// fee: 1000 * 50 / 10_000 = 5
fn fund_tx(
  fee_bps: Int,
  wallet_gets: Int,
  treasury_out: Output,
  out_datum: FacilityDatum,
) -> Transaction {
  tx(
    [
      facility_input(open_datum(), 0),
      wallet_input(0),
      key_input(3, lender_pkh, ada(5_000_000) |> plus(loan(1_000))),
    ],
    [settings_input(params(False, fee_bps))],
    [facility_output(out_datum, 0), wallet_output(wallet_gets), treasury_out],
    assets.zero,
    interval.between(funded_at - 100, funded_at),
    [lender_pkh],
  )
}

fn fee_out(amount: Int) -> Output {
  tagged_output(treasury_pkh, ada(1_500_000) |> plus(loan(amount)))
}

test fund_ok() {
  run(
    open_datum(),
    Fund { lender: lender() },
    fund_tx(50, 995, fee_out(5), funded()),
  )
}

test fund_fails_when_paused() fail {
  let t = fund_tx(50, 995, fee_out(5), funded())
  let t = Transaction {
    ..t,
    reference_inputs: [settings_input(params(True, 50))],
  }
  run(open_datum(), Fund { lender: lender() }, t)
}

test fund_fails_when_wallet_short() fail {
  run(
    open_datum(),
    Fund { lender: lender() },
    fund_tx(50, 994, fee_out(5), funded()),
  )
}

test fund_fails_with_untagged_fee() fail {
  let untagged = key_output(treasury_pkh, ada(1_500_000) |> plus(loan(5)))
  run(
    open_datum(),
    Fund { lender: lender() },
    fund_tx(50, 995, untagged, funded()),
  )
}

test fund_fails_with_short_fee() fail {
  run(
    open_datum(),
    Fund { lender: lender() },
    fund_tx(50, 995, fee_out(4), funded()),
  )
}

/// Settings say 10%, but the validator caps the fee at 2%: paying the
/// treasury 20 and the wallet 980 is accepted.
test fund_caps_fee_at_200_bps() {
  // 200 bps of the 1,080 to be repaid (3 x 360), whatever the settings say.
  run(
    open_datum(),
    Fund { lender: lender() },
    fund_tx(1_000, 979, fee_out(21), funded()),
  )
}

test fund_fee_cannot_be_skipped_by_understating_principal() fail {
  // Stated principal 49 (fee 0 at 200 bps if it were the base), real loan
  // 1,000 into the wallet, no treasury output: the fee is on the 1,080 owed.
  let d = FacilityDatum { ..open_datum(), principal: 49 }
  let t =
    tx(
      [
        facility_input(d, 0),
        wallet_input(0),
        key_input(3, lender_pkh, ada(5_000_000) |> plus(loan(1_000))),
      ],
      [settings_input(params(False, 200))],
      [
        facility_output(
          FacilityDatum { ..d, lender: Some(lender()), funded_at, status: Active },
          0,
        ),
        wallet_output(1_000),
      ],
      assets.zero,
      interval.between(funded_at - 100, funded_at),
      [lender_pkh],
    )
  run(d, Fund { lender: lender() }, t)
}

test fund_fails_with_unbounded_upper() fail {
  let t = Transaction {
    ..fund_tx(50, 995, fee_out(5), funded()),
    validity_range: interval.after(0),
  }
  run(open_datum(), Fund { lender: lender() }, t)
}

test fund_fails_when_backdating_funded_at() fail {
  let backdated = FacilityDatum { ..funded(), funded_at: funded_at - 5_000 }
  run(
    open_datum(),
    Fund { lender: lender() },
    fund_tx(50, 995, fee_out(5), backdated),
  )
}

test fund_fails_when_lender_mismatch_in_datum() fail {
  let wrong = FacilityDatum {
    ..funded(),
    lender: Some(address.VerificationKey(stranger_pkh)),
  }
  run(
    open_datum(),
    Fund { lender: lender() },
    fund_tx(50, 995, fee_out(5), wrong),
  )
}

test fund_fails_for_other_lender_when_bilateral() fail {
  let bilateral = FacilityDatum { ..open_datum(), lender: Some(lender()) }
  // The continuation is otherwise valid for the stranger: only the bilateral
  // check can reject it.
  let stranger_funded = FacilityDatum {
    ..funded(),
    lender: Some(address.VerificationKey(stranger_pkh)),
  }
  let t = Transaction {
    ..fund_tx(50, 995, fee_out(5), stranger_funded),
    inputs: [
      facility_input(bilateral, 0),
      wallet_input(0),
      key_input(3, stranger_pkh, loan(1_000)),
    ],
  }
  run(bilateral, Fund { lender: address.VerificationKey(stranger_pkh) }, t)
}

test fund_fails_with_junk_token_in_facility() fail {
  let junk = Output {
    ..facility_output(funded(), 0),
    value: facility_output(funded(), 0).value
      |> plus(assets.from_asset(#"0bad", "dust", 1)),
  }
  let t = fund_tx(50, 995, fee_out(5), funded())
  let t = Transaction { ..t, outputs: [junk, wallet_output(995), fee_out(5)] }
  run(open_datum(), Fund { lender: lender() }, t)
}

test fund_fails_when_stake_credential_swapped() fail {
  let hijacked = Output {
    ..facility_output(funded(), 0),
    address: address.from_script(facility_policy)
      |> address.with_delegation_key(stranger_pkh),
  }
  let t = fund_tx(50, 995, fee_out(5), funded())
  let t = Transaction {
    ..t,
    outputs: [hijacked, wallet_output(995), fee_out(5)],
  }
  run(open_datum(), Fund { lender: lender() }, t)
}

test fund_fails_when_not_open() fail {
  run(
    funded(),
    Fund { lender: lender() },
    fund_tx(50, 995, fee_out(5), funded()),
  )
}

// ====================================================================== Repay

fn repay_tx(
  d_in: FacilityDatum,
  d_out: FacilityDatum,
  paid_in: Int,
) -> Transaction {
  tx(
    [facility_input(d_in, 0), key_input(3, borrower_pkh, loan(paid_in))],
    [],
    [facility_output(d_out, paid_in)],
    assets.zero,
    interval.everything,
    [],
  )
}

test repay_ok() {
  run(active_datum(0), Repay, repay_tx(active_datum(0), active_datum(1), 360))
}

test repay_last_marks_repaid() {
  let last = with_status(active_datum(3), Repaid)
  run(active_datum(2), Repay, repay_tx(active_datum(2), last, 360))
}

test repay_fails_when_short() fail {
  run(active_datum(0), Repay, repay_tx(active_datum(0), active_datum(1), 359))
}

test repay_fails_skipping_an_instalment() fail {
  run(active_datum(0), Repay, repay_tx(active_datum(0), active_datum(2), 360))
}

test repay_fails_when_last_not_marked_repaid() fail {
  run(active_datum(2), Repay, repay_tx(active_datum(2), active_datum(3), 360))
}

test repay_fails_when_defaulted() fail {
  let d = with_status(active_datum(0), Defaulted)
  run(d, Repay, repay_tx(d, with_status(active_datum(1), Defaulted), 360))
}

/// Two facilities cannot share one continuation: an output carrying a second
/// beacon is rejected.
test repay_fails_when_merging_beacons() fail {
  let merged = Output {
    ..facility_output(active_datum(1), 360),
    value: facility_output(active_datum(1), 360).value
      |> plus(assets.from_asset(facility_policy, "another facility", 1)),
  }
  let t = Transaction {
    ..repay_tx(active_datum(0), active_datum(1), 360),
    outputs: [merged],
  }
  run(active_datum(0), Repay, t)
}

// ================================================================ MarkDefault

// Instalment 1 is due at funded_at + interval; a default can be marked once
// the transaction's lower bound is past due + grace.
const deadline = funded_at + interval_ms + grace_ms

fn default_tx(validity) -> Transaction {
  tx(
    [facility_input(active_datum(0), 0)],
    [],
    [facility_output(with_status(active_datum(0), Defaulted), 0)],
    assets.zero,
    validity,
    [],
  )
}

test mark_default_ok_after_grace() {
  run(active_datum(0), MarkDefault, default_tx(interval.after(deadline + 1)))
}

test mark_default_fails_within_grace() fail {
  run(active_datum(0), MarkDefault, default_tx(interval.after(deadline)))
}

test mark_default_fails_with_unbounded_lower() fail {
  run(
    active_datum(0),
    MarkDefault,
    default_tx(interval.before(deadline + 10_000)),
  )
}

test mark_default_after_partial_repayment_uses_next_due() fail {
  // One instalment paid: the next is due a full interval later.
  let d = active_datum(1)
  let t = tx(
    [facility_input(d, 0)],
    [],
    [facility_output(with_status(d, Defaulted), 0)],
    assets.zero,
    interval.after(deadline + 1),
    [],
  )
  run(d, MarkDefault, t)
}

// ================================================================== Foreclose

fn defaulted() -> FacilityDatum {
  // One instalment paid: 2 * 360 = 720 outstanding.
  with_status(active_datum(1), Defaulted)
}

fn foreclose_tx(
  wallet_loan: Int,
  facility_gain: Int,
  refund: Output,
) -> Transaction {
  tx(
    [facility_input(defaulted(), 0), wallet_input(wallet_loan)],
    [],
    [
      facility_output(
        FacilityDatum { ..defaulted(), wallet_closed: True },
        facility_gain,
      ),
      refund,
    ],
    assets.from_asset(defaulted().wallet, id(), -1),
    interval.everything,
    [stranger_pkh],
  )
}

test foreclose_ok_caps_lender_at_outstanding() {
  // Wallet holds 1000: the lender takes 720, the borrower gets 280 + the ADA.
  let refund = tagged_output(borrower_pkh, ada(3_000_000) |> plus(loan(280)))
  run(defaulted(), Foreclose, foreclose_tx(1_000, 720, refund))
}

test foreclose_ok_takes_whole_wallet_when_short() {
  let refund = tagged_output(borrower_pkh, ada(3_000_000))
  run(defaulted(), Foreclose, foreclose_tx(500, 500, refund))
}

test foreclose_fails_when_lender_overtakes() fail {
  let refund = tagged_output(borrower_pkh, ada(3_000_000) |> plus(loan(100)))
  run(defaulted(), Foreclose, foreclose_tx(1_000, 900, refund))
}

test foreclose_fails_when_closer_keeps_wallet_ada() fail {
  let refund = tagged_output(borrower_pkh, ada(1_000_000) |> plus(loan(280)))
  run(defaulted(), Foreclose, foreclose_tx(1_000, 720, refund))
}

test foreclose_fails_when_refund_carries_a_stake_credential() fail {
  // The forecloser may not attach its own stake key to the borrower's refund.
  let refund = tagged_output(borrower_pkh, ada(3_000_000) |> plus(loan(280)))
  let staked =
    Output {
      ..refund,
      address: address.from_verification_key(borrower_pkh)
        |> address.with_delegation_key(stranger_pkh),
    }
  run(defaulted(), Foreclose, foreclose_tx(1_000, 720, staked))
}

test foreclose_fails_with_untagged_refund() fail {
  let refund = key_output(borrower_pkh, ada(3_000_000) |> plus(loan(280)))
  run(defaulted(), Foreclose, foreclose_tx(1_000, 720, refund))
}

test foreclose_fails_without_closing_wallet() fail {
  let refund = tagged_output(borrower_pkh, ada(3_000_000) |> plus(loan(280)))
  let t = Transaction { ..foreclose_tx(1_000, 720, refund), mint: assets.zero }
  run(defaulted(), Foreclose, t)
}

// Anyone can deposit tokens into the wallet (its deposits are open), and
// once it is frozen nobody can take them out. Foreclosure must stay cheap
// enough to build however many there are, and must return them all.

/// `n` distinct native policies with one token each.
fn deposited_tokens(n: Int) -> assets.Assets {
  list.foldl(
    list.range(1, n),
    assets.zero,
    fn(i, acc) {
      assets.add(acc, crypto.blake2b_224(bytearray.from_int_big_endian(i, 4)), "", 1)
    },
  )
}

fn foreclose_with_tokens(in_wallet: assets.Assets, refunded: assets.Assets) -> Transaction {
  let refund =
    tagged_output(
      borrower_pkh,
      ada(3_000_000) |> plus(loan(280)) |> plus(refunded),
    )
  let t = foreclose_tx(1_000, 720, refund)
  expect [facility_in, wallet_in] = t.inputs
  let wallet_in =
    Input {
      ..wallet_in,
      output: Output {
        ..wallet_in.output,
        value: plus(wallet_in.output.value, in_wallet),
      },
    }
  Transaction { ..t, inputs: [facility_in, wallet_in] }
}

test foreclose_ok_with_150_deposited_tokens() {
  let tokens = deposited_tokens(150)
  run(defaulted(), Foreclose, foreclose_with_tokens(tokens, tokens))
}

test foreclose_fails_when_closer_keeps_deposited_tokens() fail {
  run(defaulted(), Foreclose, foreclose_with_tokens(deposited_tokens(10), assets.zero))
}

test foreclose_fails_when_refund_adds_tokens() fail {
  run(defaulted(), Foreclose, foreclose_with_tokens(assets.zero, deposited_tokens(1)))
}

test foreclose_fails_when_active() fail {
  let refund = tagged_output(borrower_pkh, ada(3_000_000) |> plus(loan(280)))
  run(active_datum(1), Foreclose, foreclose_tx(1_000, 720, refund))
}

// ==================================================================== Release

fn repaid() -> FacilityDatum {
  with_status(active_datum(3), Repaid)
}

fn release_tx(signers: List<ByteArray>) -> Transaction {
  tx(
    [facility_input(repaid(), 1_080), wallet_input(50)],
    [],
    [facility_output(FacilityDatum { ..repaid(), wallet_closed: True }, 1_080)],
    assets.from_asset(repaid().wallet, id(), -1),
    interval.everything,
    signers,
  )
}

test release_ok() {
  run(repaid(), Release, release_tx([borrower_pkh]))
}

test release_fails_without_borrower() fail {
  run(repaid(), Release, release_tx([stranger_pkh]))
}

test release_fails_before_repaid() fail {
  run(active_datum(2), Release, release_tx([borrower_pkh]))
}

// ====================================================================== Claim

fn claim_tx(signers: List<ByteArray>, out_datum: FacilityDatum) -> Transaction {
  tx(
    [facility_input(active_datum(1), 360)],
    [],
    [facility_output(out_datum, 0), key_output(lender_pkh, loan(360))],
    assets.zero,
    interval.everything,
    signers,
  )
}

test claim_ok_by_lender() {
  run(active_datum(1), Claim, claim_tx([lender_pkh], active_datum(1)))
}

test claim_fails_by_stranger() fail {
  run(active_datum(1), Claim, claim_tx([stranger_pkh], active_datum(1)))
}

test claim_fails_when_rewriting_state() fail {
  run(active_datum(1), Claim, claim_tx([lender_pkh], active_datum(0)))
}

// ============================================================= Finish, Cancel

fn burn_tx(
  d: FacilityDatum,
  signers: List<ByteArray>,
  burn_wallet: Bool,
) -> Transaction {
  let mint = if burn_wallet {
    assets.from_asset(facility_policy, id(), -1)
      |> plus(assets.from_asset(d.wallet, id(), -1))
  } else {
    assets.from_asset(facility_policy, id(), -1)
  }
  tx([facility_input(d, 0)], [], [], mint, interval.everything, signers)
}

test finish_ok_after_release() {
  let d = FacilityDatum { ..repaid(), wallet_closed: True }
  run(d, Finish, burn_tx(d, [lender_pkh], False))
}

test finish_fails_while_wallet_open() fail {
  run(repaid(), Finish, burn_tx(repaid(), [lender_pkh], False))
}

test finish_fails_when_active() fail {
  let d = FacilityDatum { ..active_datum(1), wallet_closed: True }
  run(d, Finish, burn_tx(d, [lender_pkh], False))
}

test cancel_ok_before_funding() {
  run(open_datum(), Cancel, burn_tx(open_datum(), [borrower_pkh], True))
}

test cancel_fails_after_funding() fail {
  run(active_datum(0), Cancel, burn_tx(active_datum(0), [borrower_pkh], True))
}

test cancel_fails_without_closing_wallet() fail {
  run(open_datum(), Cancel, burn_tx(open_datum(), [borrower_pkh], False))
}

test cancel_fails_by_stranger() fail {
  run(open_datum(), Cancel, burn_tx(open_datum(), [stranger_pkh], True))
}

/// Junk sent to the facility address without a beacon can never be spent.
test junk_utxo_is_unspendable() fail {
  let junk = Input {
    output_reference: facility_ref(),
    output: Output { ..facility_output(open_datum(), 0), value: ada(5_000_000) },
  }
  run(
    open_datum(),
    Cancel,
    tx([junk], [], [], assets.zero, interval.everything, [borrower_pkh]),
  )
}

// Silence unused-import warnings for fixtures only some tests need.
test fixtures_consistent() {
  facility_input(open_datum(), 0).output.address.stake_credential != None && stake_pkh != #""
}

// ================================================================ Test vector

/// The off-chain code derives the same id (see `off-chain/src/bollard.test.ts`).
test facility_id_matches_off_chain_vector() {
  let tx_hash = #"abababababababababababababababababababababababababababababababab"
  and {
    utils.facility_id(
      OutputReference { transaction_id: tx_hash, output_index: 7 },
    ) == #"ff2ffa1a997f44827ff071fcbe4be3f92883c4110d271d62c670461a357dec36",
    utils.facility_id(
      OutputReference { transaction_id: tx_hash, output_index: 300 },
    ) == #"98c4a4b5684c97aa8739d71fd193f330ad94f68c8690d72eb523eeba2f890fc0",
  }
}
