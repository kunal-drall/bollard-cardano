//// The Bollard covenant: a delegated spender and depositor (withdraw-0)
//// plugged into the borrower's contracts-library smart wallet. The wallet runs
//// it on every `Spend`, so the loan terms hold however the borrower's signers
//// try to move money, and on every `Deposit`, so nothing but ADA and the loan
//// asset can be pushed into it. See `spec/bollard.md` §6.

use aiken/collection/list
use aiken/collection/pairs
use aiken/interval.{Finite}
use bollard/types.{Active, Defaulted, FacilityDatum, Open, Repaid}
use bollard/utils.{
  due, facility_datum, facility_state_after, find_beacon_input,
  find_wallet_output, loan_is_ada, loan_of,
}
use cardano/address.{Credential, Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate, UnregisterCredential}
use cardano/transaction.{InlineDatum, Output, Transaction}
use contracts_library/smart_wallet/checks
use contracts_library/smart_wallet/types as wallet_types
use contracts_library/smart_wallet/withdrawal
use contracts_library/smart_wallet/withdrawal_scripts/asset_list_logic.{
  only_allowed_assets_moved,
}
use contracts_library/smart_wallet/withdrawal_scripts/hidden_outflow_logic.{
  no_hidden_outflows,
}

validator covenant(
  wallet: Credential,
  wallet_token_name: AssetName,
  facility_policy: PolicyId,
  facility_id: AssetName,
) {
  /// Registered when the wallet is created (stateless: its `Data` is `0`);
  /// unregistered when the wallet closes. Also unregistered in a transaction
  /// that registers it again (it ends as it was): a legacy registration
  /// certificate needs no witness, so anyone can register this credential
  /// before the Open that creates the wallet, and the wallet mint needs it
  /// registered, with this witness, in that Open. Checked first, because the
  /// library's rule expects a wallet input, which an Open does not have.
  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    let undone_here = when certificate is {
      UnregisterCredential { credential: Script(own_hash), .. } ->
        checks.script_reregistered(own_hash, self)
      _ -> False
    }
    undone_here || withdrawal.reference_publish(
      certificate,
      self,
      wallet,
      wallet_token_name,
      withdrawal.Spender,
      withdrawal.stateless_data_valid,
    )
  }

  /// Runs on every wallet `Spend` and `Deposit`. It also approves any
  /// transaction that burns the wallet's NFT: only an admin-authorised `Close`
  /// can, and the facility checks those. Without that, a reward balance pushed
  /// into this script's stake account (a pool deposit refund, say) could never
  /// be withdrawn, the account never unregistered, and the wallet never closed.
  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    expect Script(wallet_hash) = wallet
    if assets.quantity_of(self.mint, wallet_hash, wallet_token_name) == -1 {
      True
    } else if is_deposit(self, wallet_hash, wallet_token_name) {
      withdrawal.reference_withdraw(
        self,
        wallet,
        wallet_token_name,
        own_hash,
        withdrawal.Depositor,
        fn(tx) {
          only_loan_asset_enters(
            tx,
            wallet,
            wallet_token_name,
            facility_policy,
            facility_id,
          )
        },
      )
    } else {
      withdrawal.reference_withdraw(
        self,
        wallet,
        wallet_token_name,
        own_hash,
        withdrawal.Spender,
        fn(tx) {
          loan_terms_hold(
            tx,
            wallet,
            wallet_token_name,
            facility_policy,
            facility_id,
            own_hash,
          )
        },
      )
    }
  }

  else(_) {
    fail
  }
}

/// Whether this transaction spends the wallet with the library's `Deposit`.
fn is_deposit(
  tx: Transaction,
  wallet_hash: PolicyId,
  wallet_token_name: AssetName,
) -> Bool {
  when
    list.find(
      tx.inputs,
      fn(i) {
        i.output.address.payment_credential == Script(wallet_hash) && assets.has_nft(
          i.output.value,
          wallet_hash,
          wallet_token_name,
        )
      },
    )
  is {
    Some(input) ->
      when
        pairs.get_first(tx.redeemers, transaction.Spend(input.output_reference))
      is {
        Some(raw) -> {
          expect redeemer: wallet_types.SpendRedeemer = raw
          when redeemer is {
            wallet_types.Deposit { .. } -> True
            _ -> False
          }
        }
        None -> False
      }
    None -> False
  }
}

/// The deposit rule: only ADA and the loan asset may enter the wallet (the
/// library's asset allow-list check). Otherwise anyone could push in tokens
/// until the wallet's own spend check no longer fits the execution budget,
/// freezing the borrower's money.
pub fn only_loan_asset_enters(
  tx: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  facility_policy: PolicyId,
  facility_id: AssetName,
) -> Bool {
  let d = facility_state_after(tx, facility_policy, facility_id)
  let allowed =
    if loan_is_ada(d) {
      []
    } else {
      [Pair(d.loan_policy, [d.loan_name])]
    }
  only_allowed_assets_moved(tx, wallet, wallet_token_name, allowed)
}

/// The covenant rule, against the facility state after this transaction.
pub fn loan_terms_hold(
  tx: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  facility_policy: PolicyId,
  facility_id: AssetName,
  own_hash: ByteArray,
) -> Bool {
  let d = facility_state_after(tx, facility_policy, facility_id)
  when d.status is {
    // Not funded yet, or fully repaid: the money is the borrower's.
    Open |
    Repaid -> True
    // Frozen until foreclosure.
    Defaulted -> False
    Active -> {
      expect Script(wallet_hash) = wallet
      expect Some(wallet_out) = find_wallet_output(
        tx.outputs,
        wallet_hash,
        wallet_token_name,
      )
      // ADA withdrawn from this script's own reward account was pushed there
      // by someone else (it holds no stake); for an ADA loan it may leave like
      // money brought in, rather than jam the wallet, which cannot gain value
      // on a spend.
      let rewards =
        if loan_is_ada(d) {
          when pairs.get_first(tx.withdrawals, Script(own_hash)) is {
            Some(amount) -> amount
            None -> 0
          }
        } else {
          0
        }
      and {
        no_hidden_outflows(tx),
        or {
          // Repaying alone (loan money only to this facility, as one more
          // instalment): any time, with no reserve. It only moves money to
          // the lender, so a borrower behind on instalments can catch up
          // from the wallet.
          and {
            repays(tx, facility_policy, facility_id, d),
            proceeds_to_approved(
              tx,
              wallet,
              facility_policy,
              facility_id,
              d,
              rewards,
              False,
            ),
          },
          // Paying payees: only while no instalment is due, and the next
          // instalment stays in the wallet as a debt-service reserve.
          and {
            before_next_due(tx, d),
            loan_of(wallet_out.value, d) >= d.installment,
            proceeds_to_approved(
              tx,
              wallet,
              facility_policy,
              facility_id,
              d,
              rewards,
              True,
            ),
          },
        },
      }
    }
  }
}

/// The whole validity range ends before the next instalment falls due.
fn before_next_due(tx: Transaction, d: FacilityDatum) -> Bool {
  when tx.validity_range.upper_bound.bound_type is {
    Finite(upper) -> upper < due(d, d.paid + 1)
    _ -> False
  }
}

/// The facility is spent here and leaves with one more instalment paid.
fn repays(
  tx: Transaction,
  facility_policy: PolicyId,
  facility_id: AssetName,
  after: FacilityDatum,
) -> Bool {
  when find_beacon_input(tx.inputs, facility_policy, facility_id) is {
    Some(input) -> after.paid == facility_datum(input.output).paid + 1
    None -> False
  }
}

/// Use of proceeds: the loan asset reaching outputs that are neither the
/// wallet nor an approved place is at most what the other inputs (and minting,
/// and pushed rewards) brought in. A fee payer can take back its own change,
/// but no loan money. Approved places are this facility (its beacon output)
/// and, with `payees_allowed`, a payee output tagged with this facility's id:
/// untagged, one payment could count for two facilities sharing a payee, each
/// covenant approving its own wallet's loss against it. Inputs at approved
/// places are ignored like outputs there: the facility's unclaimed repayments,
/// or a payee's own funds, are not the borrower's to take. When the loan asset
/// is ADA, the fee must also come from outside the wallet.
fn proceeds_to_approved(
  tx: Transaction,
  wallet: Credential,
  facility_policy: PolicyId,
  facility_id: AssetName,
  d: FacilityDatum,
  rewards: Int,
  payees_allowed: Bool,
) -> Bool {
  let tag: Data = facility_id
  let facility = fn(o: Output) {
    assets.quantity_of(o.value, facility_policy, facility_id) == 1
  }
  let payee = fn(o: Output) { list.has(d.payees, o.address.payment_credential) }
  let approved_output = fn(o: Output) {
    facility(o) || payees_allowed && payee(o) && o.datum == InlineDatum(tag)
  }
  let ignored_input = fn(o: Output) { facility(o) || payee(o) }
  let leaked = list.foldl(
    tx.outputs,
    0,
    fn(o, sum) {
      if o.address.payment_credential == wallet || approved_output(o) {
        sum
      } else {
        sum + loan_of(o.value, d)
      }
    },
  )
  let brought_in = list.foldl(
    tx.inputs,
    0,
    fn(i, sum) {
      if i.output.address.payment_credential == wallet || ignored_input(
        i.output,
      ) {
        sum
      } else {
        sum + loan_of(i.output.value, d)
      }
    },
  )
  let minted = if loan_is_ada(d) {
    0
  } else {
    assets.quantity_of(tx.mint, d.loan_policy, d.loan_name)
  }
  let fee = if loan_is_ada(d) {
    tx.fee
  } else {
    0
  }
  leaked <= brought_in + minted + rewards - fee
}
