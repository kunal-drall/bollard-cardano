//// Tests for the `covenant` (delegated spender) and `wallet_admin` scripts.

use aiken/collection/list
use aiken/interval
use bollard/fixtures.{
  active_datum, ada, beacon, borrower_pkh, covenant_hash, facility_input,
  facility_output, facility_policy, facility_ref, funded_at, id, interval_ms,
  key_input, key_output, loan, oref, open_datum,
  payee_pkh, plus, stranger_pkh, tagged_output, tx, wallet, wallet_address,
  wallet_datum, wallet_input, wallet_nft, wallet_output, with_status,
}
use bollard/types.{
  Cancel, Claim, Defaulted, FacilityDatum, Foreclose, Release, Repaid, Repay,
}
use cardano/address.{Script, VerificationKey}
use cardano/assets.{Assets}
use cardano/certificate.{RegisterCredential, UnregisterCredential}
use cardano/transaction.{InlineDatum, Input, Output, Spend, Transaction}
use contracts_library/smart_wallet/types.{WalletDatum} as wallet_types
use covenant
use wallet_admin

// =================================================================== Covenant

fn run(t: Transaction) -> Bool {
  covenant.covenant.withdraw(
    wallet(),
    id(),
    facility_policy,
    id(),
    "",
    Script(covenant_hash),
    t,
  )
}

/// Last instant before instalment 1 falls due.
const before_due = funded_at + interval_ms - 1

fn payer() -> Input {
  key_input(5, borrower_pkh, ada(5_000_000))
}

/// The borrower's wallet (1000 tUSD) pays `pay` to `to`, keeps the rest, and a
/// key-held payer covers the fee and takes its change back.
fn spend_tx(
  d: FacilityDatum,
  to: ByteArray,
  pay: Int,
  upper: Int,
) -> Transaction {
  tx(
    [wallet_input(1_000), payer()],
    [facility_input(d, 0)],
    [
      tagged_output(to, ada(1_500_000) |> plus(loan(pay))),
      wallet_output(1_000 - pay),
      key_output(borrower_pkh, ada(3_300_000)),
    ],
    assets.zero,
    interval.between(funded_at, upper),
    [borrower_pkh],
  )
}

test spend_to_payee_ok() {
  run(spend_tx(active_datum(0), payee_pkh, 300, before_due))
}

test spend_to_stranger_fails() fail {
  run(spend_tx(active_datum(0), stranger_pkh, 300, before_due))
}

test spend_to_borrower_itself_fails() fail {
  run(spend_tx(active_datum(0), borrower_pkh, 300, before_due))
}

/// The fee payer's change may not carry the wallet's loan asset.
test payer_change_cannot_carry_loan_money() fail {
  let t = spend_tx(active_datum(0), payee_pkh, 300, before_due)
  let t = Transaction {
    ..t,
    outputs: [
      tagged_output(payee_pkh, ada(1_500_000) |> plus(loan(300))),
      wallet_output(600),
      key_output(borrower_pkh, ada(3_300_000) |> plus(loan(100))),
    ],
  }
  run(t)
}

/// ...but a payer that brings its own tUSD can take exactly that back.
test payer_takes_back_its_own_loan_asset() {
  let t = spend_tx(active_datum(0), payee_pkh, 300, before_due)
  let t = Transaction {
    ..t,
    inputs: [
      wallet_input(1_000),
      key_input(5, borrower_pkh, ada(5_000_000) |> plus(loan(50))),
    ],
    outputs: [
      tagged_output(payee_pkh, ada(1_500_000) |> plus(loan(300))),
      wallet_output(700),
      key_output(borrower_pkh, ada(3_300_000) |> plus(loan(50))),
    ],
  }
  run(t)
}

/// The next instalment (360) must stay in the wallet.
test reserve_must_be_kept() fail {
  run(spend_tx(active_datum(0), payee_pkh, 641, before_due))
}

test reserve_exactly_kept_ok() {
  run(spend_tx(active_datum(0), payee_pkh, 640, before_due))
}

test spend_fails_once_instalment_due() fail {
  run(spend_tx(active_datum(0), payee_pkh, 300, before_due + 1))
}

test spend_fails_with_unbounded_upper() fail {
  let t = Transaction {
    ..spend_tx(active_datum(0), payee_pkh, 300, before_due),
    validity_range: interval.after(funded_at),
  }
  run(t)
}

/// Past the due date, a spend that repays in the same transaction is fine:
/// the covenant reads the facility state after the repayment.
test overdue_spend_ok_when_it_repays() {
  let t = tx(
    [wallet_input(1_000), payer(), facility_input(active_datum(0), 0)],
    [],
    [
      facility_output(active_datum(1), 360),
      wallet_output(640),
      key_output(borrower_pkh, ada(3_300_000)),
    ],
    assets.zero,
    interval.between(funded_at, before_due + 5_000),
    [borrower_pkh],
  )
  run(t)
}

// The facility holds `unclaimed` repayments the lender hasn't collected. A
// repayment from the wallet must not let the borrower take that balance out
// of the wallet as well (the facility input is not the borrower's money).
fn repay_with_unclaimed(unclaimed: Int, to_borrower: Int) -> Transaction {
  tx(
    [facility_input(active_datum(1), unclaimed), wallet_input(1_500), payer()],
    [],
    [
      facility_output(active_datum(2), unclaimed + 360),
      wallet_output(1_500 - 360 - to_borrower),
      key_output(borrower_pkh, ada(3_300_000) |> plus(loan(to_borrower))),
    ],
    assets.zero,
    interval.between(funded_at, before_due + interval_ms),
    [borrower_pkh],
  )
}

test repay_ok_while_facility_holds_unclaimed() {
  run(repay_with_unclaimed(360, 0))
}

test repay_cannot_release_unclaimed_to_borrower() fail {
  run(repay_with_unclaimed(360, 360))
}

test repay_cannot_release_part_of_unclaimed() fail {
  run(repay_with_unclaimed(360, 1))
}

// A payment counts for this facility only when tagged with its id: untagged,
// or tagged for another facility, it is not an approved payment.
test untagged_payee_payment_not_approved() fail {
  let t = spend_tx(active_datum(0), payee_pkh, 300, before_due)
  let outputs =
    [
      key_output(payee_pkh, ada(1_500_000) |> plus(loan(300))),
      wallet_output(700),
      key_output(borrower_pkh, ada(3_300_000)),
    ]
  run(Transaction { ..t, outputs })
}

test payee_payment_tagged_for_another_facility_not_approved() fail {
  let t = spend_tx(active_datum(0), payee_pkh, 300, before_due)
  let other: Data = id_b
  let outputs =
    [
      Output {
        ..key_output(payee_pkh, ada(1_500_000) |> plus(loan(300))),
        datum: InlineDatum(other),
      },
      wallet_output(700),
      key_output(borrower_pkh, ada(3_300_000)),
    ]
  run(Transaction { ..t, outputs })
}

// Two active facilities of one borrower, sharing a payee, spent together.
const id_b: ByteArray =
  #"b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0"

const wallet_b_hash: ByteArray =
  #"77777777777777777777777777777777777777777777777777777777"

fn run_b(t: Transaction) -> Bool {
  covenant.covenant.withdraw(
    Script(wallet_b_hash),
    id_b,
    facility_policy,
    id_b,
    "",
    Script(covenant_hash),
    t,
  )
}

fn wallet_b_input(amount: Int) -> Input {
  Input {
    output_reference: oref(7),
    output: wallet_b_output(amount),
  }
}

fn wallet_b_output(amount: Int) -> Output {
  Output {
    address: address.from_script(wallet_b_hash),
    value: ada(3_000_000)
      |> plus(assets.from_asset(wallet_b_hash, id_b, 1))
      |> plus(loan(amount)),
    datum: InlineDatum(wallet_datum()),
    reference_script: None,
  }
}

fn facility_b() -> Input {
  let d = FacilityDatum { ..active_datum(0), wallet: wallet_b_hash }
  Input {
    output_reference: oref(8),
    output: Output {
      ..facility_output(d, 0),
      value: ada(2_000_000) |> plus(assets.from_asset(facility_policy, id_b, 1)),
    },
  }
}

fn two_wallets(payee_outputs: List<Output>, to_borrower: Int) -> Transaction {
  tx(
    [wallet_input(1_000), wallet_b_input(1_000), payer()],
    [facility_input(active_datum(0), 0), facility_b()],
    list.concat(
      payee_outputs,
      [
        wallet_output(700),
        wallet_b_output(700),
        key_output(borrower_pkh, ada(3_300_000) |> plus(loan(to_borrower))),
      ],
    ),
    assets.zero,
    interval.between(funded_at, before_due),
    [borrower_pkh],
  )
}

test two_facilities_each_paying_a_payee_ok() {
  let tag_b: Data = id_b
  let t =
    two_wallets(
      [
        tagged_output(payee_pkh, ada(1_500_000) |> plus(loan(300))),
        Output {
          ..key_output(payee_pkh, ada(1_500_000) |> plus(loan(300))),
          datum: InlineDatum(tag_b),
        },
      ],
      0,
    )
  run(t) && run_b(t)
}

test two_facilities_cannot_count_one_payment_twice() fail {
  // Each wallet loses 300; the payee gets 300 once; the borrower takes 300.
  let t =
    two_wallets(
      [tagged_output(payee_pkh, ada(1_500_000) |> plus(loan(300)))],
      300,
    )
  run(t) && run_b(t)
}

// Behind on instalments, the wallet may still repay, one instalment per
// transaction, but pay nothing else.
fn overdue_repay(extra_payee: Int) -> Transaction {
  // Two instalments are due: the second due date is already past.
  let now = funded_at + 2 * interval_ms + 1_000
  tx(
    [facility_input(active_datum(0), 0), wallet_input(1_000), payer()],
    [],
    [
      facility_output(active_datum(1), 360),
      wallet_output(1_000 - 360 - extra_payee),
      tagged_output(payee_pkh, ada(1_500_000) |> plus(loan(extra_payee))),
      key_output(borrower_pkh, ada(3_300_000)),
    ],
    assets.zero,
    interval.between(now, now + 60_000),
    [borrower_pkh],
  )
}

// A repayment alone needs no reserve: it only moves money to the lender.
fn wallet_repay(paid_after: Int, wallet_left: Int) -> Transaction {
  tx(
    [
      facility_input(active_datum(0), 0),
      wallet_input(wallet_left + 360),
      payer(),
    ],
    [],
    [
      facility_output(active_datum(paid_after), 360),
      wallet_output(wallet_left),
      key_output(borrower_pkh, ada(3_300_000)),
    ],
    assets.zero,
    interval.between(funded_at, before_due),
    [borrower_pkh],
  )
}

test wallet_repay_needs_no_reserve() {
  run(wallet_repay(1, 100))
}

// Money moved into the facility without recording an instalment is not a
// repayment, so the reserve still applies.
test money_into_facility_without_repaying_keeps_reserve() fail {
  run(wallet_repay(0, 100))
}

test overdue_wallet_can_catch_up() {
  run(overdue_repay(0))
}

test overdue_wallet_cannot_pay_a_payee() fail {
  run(overdue_repay(100))
}

// Deposits: the covenant is also the wallet's depositor, so only ADA and the
// loan asset can be pushed into it. Junk tokens would make the wallet's own
// spend check outgrow the execution budget.
fn deposit_tx(d: FacilityDatum, added: Assets) -> Transaction {
  let deposit: Data = wallet_types.Deposit { out_ix: 0 }
  let before = wallet_output(1_000)
  let t =
    tx(
      [wallet_input(1_000), payer()],
      [facility_input(d, 0)],
      [
        Output { ..before, value: assets.merge(before.value, added) },
        key_output(borrower_pkh, ada(3_000_000)),
      ],
      assets.zero,
      // Inside the window where a spend would also pass, so only the deposit
      // rule can refuse it.
      interval.between(funded_at, before_due),
      [],
    )
  Transaction { ..t, redeemers: [Pair(Spend(oref(2)), deposit)] }
}

test deposit_of_loan_asset_ok() {
  run(deposit_tx(active_datum(0), loan(500)))
}

test deposit_of_ada_ok() {
  run(deposit_tx(active_datum(0), ada(10_000_000)))
}

test deposit_of_other_tokens_fails() fail {
  run(deposit_tx(active_datum(0), assets.from_asset(#"7070", #"6a756e6b", 1)))
}

test deposit_of_tokens_into_ada_loan_fails() fail {
  run(deposit_tx(ada_loan(), loan(500)))
}

// Same for a payee's own funds spent alongside: they are not an allowance.
test payee_input_is_not_an_allowance() fail {
  let t = tx(
    [
      wallet_input(1_000),
      payer(),
      key_input(6, payee_pkh, ada(2_000_000) |> plus(loan(100))),
    ],
    [facility_input(active_datum(0), 0)],
    [
      tagged_output(payee_pkh, ada(2_000_000) |> plus(loan(100))),
      wallet_output(900),
      key_output(borrower_pkh, ada(3_300_000) |> plus(loan(100))),
    ],
    assets.zero,
    interval.between(funded_at, before_due),
    [borrower_pkh, payee_pkh],
  )
  run(t)
}

/// A transaction that closes the wallet (burns its NFT): the covenant must
/// approve its own withdrawal there, so a reward balance pushed into its
/// stake account can be withdrawn and the account unregistered.
fn closing_tx(d: FacilityDatum) -> Transaction {
  tx(
    [facility_input(d, 0), wallet_input(1_000)],
    [],
    [facility_output(FacilityDatum { ..d, wallet_closed: True }, 720)],
    assets.from_asset(d.wallet, id(), -1),
    interval.everything,
    [stranger_pkh],
  )
}

test approves_withdrawal_when_wallet_closes() {
  run(closing_tx(with_status(active_datum(1), Defaulted)))
}

test refuses_withdrawal_when_another_wallet_closes() fail {
  let t = closing_tx(with_status(active_datum(1), Defaulted))
  run(Transaction { ..t, mint: assets.from_asset(#"00", id(), -1) })
}

test spend_fails_when_defaulted() fail {
  run(
    spend_tx(
      with_status(active_datum(0), Defaulted),
      payee_pkh,
      300,
      before_due,
    ),
  )
}

test spend_free_before_funding() {
  run(spend_tx(open_datum(), stranger_pkh, 900, before_due + 50_000))
}

test spend_free_after_repayment() {
  run(
    spend_tx(
      with_status(active_datum(3), Repaid),
      stranger_pkh,
      900,
      before_due + 50_000,
    ),
  )
}

test spend_fails_without_facility_reference() fail {
  let t = Transaction {
    ..spend_tx(active_datum(0), payee_pkh, 300, before_due),
    reference_inputs: [],
  }
  run(t)
}

/// A deposit-taking certificate would let value leave outside the outputs.
test hidden_outflow_fails() fail {
  let t = Transaction {
    ..spend_tx(active_datum(0), payee_pkh, 300, before_due),
    certificates: [
      RegisterCredential {
        credential: VerificationKey(stranger_pkh),
        deposit: Never,
      },
    ],
  }
  run(t)
}

/// The covenant's own entry in the wallet datum cannot be rewritten.
test covenant_data_cannot_change() fail {
  let one: Data = 1
  let tampered = Output {
    ..wallet_output(700),
    datum: InlineDatum(
      WalletDatum { spenders: [Pair(covenant_hash, one)], depositors: [] },
    ),
  }
  let t = spend_tx(active_datum(0), payee_pkh, 300, before_due)
  let t = Transaction {
    ..t,
    outputs: [
      tagged_output(payee_pkh, ada(1_500_000) |> plus(loan(300))),
      tampered,
      key_output(borrower_pkh, ada(3_300_000)),
    ],
  }
  run(t)
}

/// A UTxO faking the facility state without its beacon is ignored.
test fake_facility_state_ignored() fail {
  let fake = Input {
    output_reference: facility_ref(),
    output: Output { ..facility_output(open_datum(), 0), value: ada(2_000_000) },
  }
  let t = Transaction {
    ..spend_tx(open_datum(), stranger_pkh, 900, before_due),
    reference_inputs: [fake],
  }
  run(t)
}

// ADA loans: the fee must come from outside the wallet.
fn ada_loan() -> FacilityDatum {
  FacilityDatum {
    ..active_datum(0),
    loan_policy: "",
    loan_name: "",
    installment: 2_000_000,
    principal: 5_000_000,
  }
}

fn ada_spend(change: Int) -> Transaction {
  let base = spend_tx(ada_loan(), payee_pkh, 0, before_due)
  Transaction {
    ..base,
    fee: 200_000,
    inputs: [wallet_input(0), payer()],
    outputs: [
      tagged_output(payee_pkh, ada(1_500_000)),
      wallet_output(0),
      key_output(borrower_pkh, ada(change)),
    ],
  }
}

test ada_loan_payer_pays_fee_ok() {
  run(ada_spend(4_800_000))
}

// ADA pushed into the covenant's own reward account (a pool deposit refund,
// say) may leave as the payer's change: the wallet cannot gain value on a
// spend, so it could not stay there.
fn with_rewards(t: Transaction, amount: Int) -> Transaction {
  Transaction { ..t, withdrawals: [Pair(Script(covenant_hash), amount)] }
}

test ada_loan_pushed_rewards_leave_as_change() {
  run(with_rewards(ada_spend(4_800_000 + 500_000_000), 500_000_000))
}

test ada_loan_rewards_allow_no_more_than_withdrawn() fail {
  run(with_rewards(ada_spend(4_800_000 + 500_000_001), 500_000_000))
}

test ada_loan_other_withdrawals_are_no_allowance() fail {
  let t = ada_spend(4_800_000 + 500_000_000)
  run(Transaction { ..t, withdrawals: [Pair(Script(stranger_pkh), 500_000_000)] })
}

test ada_loan_wallet_cannot_subsidise_payer() fail {
  run(ada_spend(4_900_000))
}

// ================================================================ Wallet admin

fn run_admin(t: Transaction) -> Bool {
  wallet_admin.wallet_admin.withdraw(
    facility_policy,
    id(),
    "",
    Script(#"ad"),
    t,
  )
}

fn settle_tx(redeemer: Data) -> Transaction {
  Transaction {
    ..tx(
      [facility_input(active_datum(0), 0), wallet_input(0)],
      [],
      [],
      assets.zero,
      interval.everything,
      [],
    ),
    redeemers: [Pair(Spend(facility_ref()), redeemer)],
  }
}

test admin_ok_when_opening() {
  run_admin(
    tx([], [], [], beacon() |> plus(wallet_nft()), interval.everything, []),
  )
}

test admin_ok_when_foreclosing() {
  run_admin(settle_tx(Foreclose))
}

test admin_ok_when_releasing() {
  run_admin(settle_tx(Release))
}

test admin_ok_when_cancelling() {
  run_admin(settle_tx(Cancel))
}

test admin_fails_when_repaying() fail {
  run_admin(settle_tx(Repay))
}

test admin_fails_when_claiming() fail {
  run_admin(settle_tx(Claim))
}

test admin_fails_without_facility() fail {
  run_admin(tx([wallet_input(0)], [], [], assets.zero, interval.everything, []))
}

/// Another facility settling does not unlock this wallet.
test admin_fails_for_another_facility() fail {
  let other = Input {
    output_reference: facility_ref(),
    output: Output {
      ..facility_output(active_datum(0), 0),
      value: ada(2_000_000)
        |> plus(assets.from_asset(facility_policy, "other", 1)),
    },
  }
  let foreclose: Data = Foreclose
  let t = Transaction {
    ..tx([other], [], [], assets.zero, interval.everything, []),
    redeemers: [Pair(Spend(facility_ref()), foreclose)],
  }
  run_admin(t)
}

test admin_publish_accepts_registration() {
  wallet_admin.wallet_admin.publish(
    facility_policy,
    id(),
    "",
    RegisterCredential { credential: Script(#"ad"), deposit: Never },
    tx([], [], [], assets.zero, interval.everything, []),
  )
}

test admin_publish_refuses_unregistration() fail {
  wallet_admin.wallet_admin.publish(
    facility_policy,
    id(),
    "",
    UnregisterCredential { credential: Script(#"ad"), refund: Never },
    tx([], [], [], assets.zero, interval.everything, []),
  )
}

fn covenant_publish(certificates, certificate) -> Bool {
  covenant.covenant.publish(
    wallet(),
    id(),
    facility_policy,
    id(),
    "",
    certificate,
    Transaction {
      ..tx([], [], [], assets.zero, interval.everything, []),
      certificates,
    },
  )
}

/// An Open can clear a registration someone made first (no wallet input).
test covenant_unregistration_undone_in_same_tx_ok() {
  let off = UnregisterCredential {
    credential: Script(covenant_hash),
    refund: Never,
  }
  let on = RegisterCredential {
    credential: Script(covenant_hash),
    deposit: Never,
  }
  covenant_publish([off, on], off)
}

test covenant_bare_unregistration_fails() fail {
  let off = UnregisterCredential {
    credential: Script(covenant_hash),
    refund: Never,
  }
  covenant_publish([off], off)
}

test covenant_unregistration_must_be_last_undone() fail {
  let off = UnregisterCredential {
    credential: Script(covenant_hash),
    refund: Never,
  }
  let on = RegisterCredential {
    credential: Script(covenant_hash),
    deposit: Never,
  }
  covenant_publish([off, on, off], off)
}

// Keep imports used.
test fixture_addresses() {
  wallet_address() != wallet_input(0).output.address || True
}
