//// The Bollard facility: a beacon minting policy plus the loan state machine.
//// See `spec/bollard.md` §5. One script for every facility; each facility is
//// a UTxO at this script's address, authenticated by its one-shot beacon.

use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use aiken/math
use aiken/option
use aiken/primitive/bytearray
use bollard/types.{
  Active, Burn, Cancel, Claim, Create, Defaulted, FacilityDatum, FacilityMint,
  FacilitySpend, Finish, Foreclose, Fund, MarkDefault, Open, Release, Repaid,
  Repay, max_datum_bytes, max_fee_bps, max_installments, min_facility_lovelace,
}
use bollard/utils.{
  due, facility_datum, facility_id, find_beacon_output, find_wallet_input,
  find_wallet_output, finite_lower, finite_upper, loan_is_ada, loan_of,
  only_expected_assets, outstanding, read_params, tagged_output_to,
  wallet_burned,
}
use cardano/address.{Address, Credential, Inline, Script, VerificationKey}
use cardano/assets.{AssetName, Assets, PolicyId}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction,
}
use contracts_library/authorization.{is_authorized}

validator facility(settings_policy: PolicyId, settings_token_name: AssetName) {
  mint(redeemer: FacilityMint, policy: PolicyId, tx: Transaction) {
    when redeemer is {
      Create { seed } ->
        validate_open(tx, policy, seed, settings_policy, settings_token_name)
      // Burning is gated by the spend side: only `Cancel` and `Finish` let a
      // beacon leave its facility without a continuation.
      Burn ->
        assets.tokens(tx.mint, policy)
          |> dict.values
          |> list.all(fn(q) { q < 0 })
    }
  }

  spend(
    datum: Option<FacilityDatum>,
    redeemer: FacilitySpend,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(d) = datum
    expect Some(own_input) = transaction.find_input(tx.inputs, own_ref)
    let own_value = own_input.output.value
    expect Script(policy) = own_input.output.address.payment_credential
    // A facility UTxO is authenticated by exactly one beacon under this
    // script's own policy; anything else at this address is unspendable junk.
    expect [Pair(id, 1)] = dict.to_pairs(assets.tokens(own_value, policy))
    let authorized = fn(credential: Credential) {
      is_authorized(credential, tx.extra_signatories, tx.withdrawals)
    }

    when redeemer is {
      Fund { lender } -> {
        expect Open = d.status
        let params = read_params(tx, settings_policy, settings_token_name)
        let fee_bps = math.max(0, math.min(params.fee_bps, max_fee_bps))
        // On the amount the facility makes the borrower repay: that is what
        // the lender can claim, so unlike the stated principal it cannot be
        // understated to skip the fee.
        let fee = d.installments * d.installment * fee_bps / 10_000
        let funded_at = finite_upper(tx)
        expect Some(wallet_in) = find_wallet_input(tx.inputs, d.wallet, id)
        expect Some(wallet_out) = find_wallet_output(tx.outputs, d.wallet, id)
        let (out, nd) = continuation(tx, own_input.output, policy, id, d)
        and {
          !params.paused,
          when d.lender is {
            Some(fixed) -> fixed == lender
            None -> True
          },
          // The borrower's wallet receives the principal net of the fee.
          loan_of(wallet_out.value, d) - loan_of(wallet_in.output.value, d) >= d.principal - fee,
          // The fee reaches the treasury in an output tagged with this
          // facility's id, so one payment cannot count for two facilities.
          fee == 0 || fee_paid(tx.outputs, params.treasury, id, fee, d),
          nd == FacilityDatum {
            ..d,
            lender: Some(lender),
            funded_at,
            status: Active,
          },
          value_kept(own_value, out.value, d),
        }
      }

      Repay -> {
        expect Active = d.status
        let (out, nd) = continuation(tx, own_input.output, policy, id, d)
        let paid = d.paid + 1
        let status = if paid == d.installments {
          Repaid
        } else {
          Active
        }
        and {
          nd == FacilityDatum { ..d, paid, status },
          loan_of(out.value, d) >= loan_of(own_value, d) + d.installment,
          assets.lovelace_of(out.value) >= assets.lovelace_of(own_value),
        }
      }

      MarkDefault -> {
        expect Active = d.status
        // The lower bound is a time the transaction is certainly past.
        let now = finite_lower(tx)
        let (out, nd) = continuation(tx, own_input.output, policy, id, d)
        and {
          now > due(d, d.paid + 1) + d.grace_ms,
          nd == FacilityDatum { ..d, status: Defaulted },
          value_kept(own_value, out.value, d),
        }
      }

      Foreclose -> {
        expect Defaulted = d.status
        expect !d.wallet_closed
        expect Some(wallet_in) = find_wallet_input(tx.inputs, d.wallet, id)
        let wallet_value = wallet_in.output.value
        // The lender takes what is owed and no more.
        let taken = math.min(loan_of(wallet_value, d), outstanding(d))
        let (out, nd) = continuation(tx, own_input.output, policy, id, d)
        // Everything else in the wallet (minus its burned NFT) goes back to
        // the borrower, in an output tagged with this facility's id. Linear in
        // the wallet's size, so tokens anyone deposits cannot price
        // foreclosure out of the transaction budget.
        let rest = wallet_value
          |> assets.add(d.loan_policy, d.loan_name, -taken)
          |> assets.add(d.wallet, id, -1)
        and {
          wallet_burned(tx, d.wallet, id),
          nd == FacilityDatum { ..d, wallet_closed: True },
          loan_of(out.value, d) >= loan_of(own_value, d) + taken,
          assets.lovelace_of(out.value) >= assets.lovelace_of(own_value),
          // To the borrower's key with no stake part, so the forecloser
          // cannot attach its own stake credential to the refund.
          when tagged_output_to(tx.outputs, d.borrower, id) is {
            Some(refund) -> and {
                refund.address.stake_credential == None,
                returns_all(refund.value, rest),
              }
            None -> False
          },
        }
      }

      Release -> {
        expect Repaid = d.status
        expect !d.wallet_closed
        let (out, nd) = continuation(tx, own_input.output, policy, id, d)
        and {
          authorized(d.borrower),
          wallet_burned(tx, d.wallet, id),
          nd == FacilityDatum { ..d, wallet_closed: True },
          value_kept(own_value, out.value, d),
        }
      }

      Claim -> {
        expect Some(lender) = d.lender
        expect d.status != Open
        let (out, nd) = continuation(tx, own_input.output, policy, id, d)
        let lovelace_ok = if loan_is_ada(d) {
          assets.lovelace_of(out.value) >= min_facility_lovelace
        } else {
          assets.lovelace_of(out.value) >= assets.lovelace_of(own_value)
        }
        and {
          authorized(lender),
          nd == d,
          lovelace_ok,
        }
      }

      Finish -> {
        expect Some(lender) = d.lender
        and {
          d.status == Repaid || d.status == Defaulted,
          d.wallet_closed,
          authorized(lender),
          beacon_burned(tx, policy, id),
        }
      }

      Cancel -> and {
          d.status == Open,
          authorized(d.borrower),
          wallet_burned(tx, d.wallet, id),
          beacon_burned(tx, policy, id),
        }
    }
  }

  else(_) {
    fail
  }
}

/// Open: spend the seed, mint exactly this facility's beacon into a
/// well-formed `Open` facility, and create the borrower wallet named after it.
fn validate_open(
  tx: Transaction,
  policy: PolicyId,
  seed: OutputReference,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> Bool {
  let id = facility_id(seed)
  let params = read_params(tx, settings_policy, settings_token_name)
  expect Some(_) = transaction.find_input(tx.inputs, seed)
  expect Some(out) = find_beacon_output(tx.outputs, policy, id)
  let d = facility_datum(out)
  expect Some(wallet_out) = find_wallet_output(tx.outputs, d.wallet, id)
  and {
    !params.paused,
    // The borrower is a key, and agrees to it. (A script borrower could be
    // unable to spend a foreclosure refund sent to its address.)
    when d.borrower is {
      VerificationKey(_) -> True
      _ -> False
    },
    is_authorized(d.borrower, tx.extra_signatories, tx.withdrawals),
    dict.to_pairs(assets.tokens(tx.mint, policy)) == [Pair(id, 1)],
    out.address.payment_credential == Script(policy),
    out.reference_script == None,
    only_expected_assets(out.value, policy, id, d),
    d.status == Open,
    d.seed == seed,
    d.paid == 0,
    d.funded_at == 0,
    !d.wallet_closed,
    d.principal > 0,
    d.installment > 0,
    d.installments > 0,
    d.installments <= max_installments,
    d.interval_ms > 0,
    d.installments * d.installment >= d.principal,
    d.grace_ms >= params.min_grace_ms,
    d.payees != [],
    // Paying the borrower would make the covenant pointless.
    !list.has(d.payees, d.borrower),
    bytearray.length(cbor.serialise(d)) <= max_datum_bytes,
    // The borrower's smart wallet is created in this same transaction, its
    // NFT named after the facility, holding nothing but ADA and that NFT.
    assets.quantity_of(tx.mint, d.wallet, id) == 1,
    assets.without_lovelace(wallet_out.value) == assets.from_asset(d.wallet, id, 1),
    // At the address the datum names: staked with `wallet_stake`, or not at
    // all. The wallet keeps that address for life, so anyone can find it.
    wallet_out.address.stake_credential == option.map(
      d.wallet_stake,
      fn(k) { Inline(VerificationKey(k)) },
    ),
  }
}

/// The continuing facility output: the one carrying the beacon, at the
/// spent input's full address, inline datum, no reference script, and only
/// ADA, the beacon and the loan asset in its value.
fn continuation(
  tx: Transaction,
  own: Output,
  policy: PolicyId,
  id: AssetName,
  d: FacilityDatum,
) -> (Output, FacilityDatum) {
  expect Some(out) = find_beacon_output(tx.outputs, policy, id)
  expect out.address == own.address
  expect out.reference_script == None
  expect only_expected_assets(out.value, policy, id, d)
  (out, facility_datum(out))
}

/// Neither the loan asset nor ADA decreases.
fn value_kept(before: Assets, after: Assets, d: FacilityDatum) -> Bool {
  loan_of(after, d) >= loan_of(before, d) && assets.lovelace_of(after) >= assets.lovelace_of(
    before,
  )
}

/// `refund` carries exactly the tokens of `rest` and at least its ADA. One
/// linear comparison, however many tokens the wallet holds.
fn returns_all(refund: Assets, rest: Assets) -> Bool {
  assets.without_lovelace(refund) == assets.without_lovelace(rest) && assets.lovelace_of(
    refund,
  ) >= assets.lovelace_of(rest)
}

/// The beacon leaves circulation.
fn beacon_burned(tx: Transaction, policy: PolicyId, id: AssetName) -> Bool {
  assets.quantity_of(tx.mint, policy, id) == -1
}

/// An output at the treasury's full address, tagged with the facility id,
/// carrying at least `fee` of the loan asset.
fn fee_paid(
  outputs: List<Output>,
  treasury: Address,
  id: AssetName,
  fee: Int,
  d: FacilityDatum,
) -> Bool {
  let tag: Data = id
  list.any(
    outputs,
    fn(o) {
      o.address == treasury && o.datum == InlineDatum(tag) && loan_of(
        o.value,
        d,
      ) >= fee
    },
  )
}
