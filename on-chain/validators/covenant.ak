//// The Bollard covenant: a delegated spender (withdraw-0) plugged into the
//// borrower's contracts-library smart wallet. The wallet runs it on every
//// `Spend`, so the loan terms hold however the borrower's signers try to move
//// money. See `spec/bollard.md` §6.

use aiken/collection/list
use aiken/interval.{Finite}
use bollard/types.{Active, Defaulted, FacilityDatum, Open, Repaid}
use bollard/utils.{
  due, facility_state_after, find_wallet_output, loan_is_ada, loan_of,
}
use cardano/address.{Credential, Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate, UnregisterCredential}
use cardano/transaction.{Output, Transaction}
use contracts_library/smart_wallet/checks
use contracts_library/smart_wallet/withdrawal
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

  /// Runs on every wallet `Spend`. It also approves any transaction that
  /// burns the wallet's NFT: only an admin-authorised `Close` can, and the
  /// facility checks those. Without that, a reward balance pushed into this
  /// script's stake account (a pool deposit refund, say) could never be
  /// withdrawn, the account never unregistered, and the wallet never closed.
  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    expect Script(wallet_hash) = wallet
    assets.quantity_of(self.mint, wallet_hash, wallet_token_name) == -1 || withdrawal.reference_withdraw(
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
        )
      },
    )
  }

  else(_) {
    fail
  }
}

/// The covenant rule, against the facility state after this transaction.
pub fn loan_terms_hold(
  tx: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  facility_policy: PolicyId,
  facility_id: AssetName,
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
      and {
        no_hidden_outflows(tx),
        before_next_due(tx, d),
        // Debt-service reserve: the next instalment stays in the wallet.
        loan_of(wallet_out.value, d) >= d.installment,
        proceeds_to_payees(tx, wallet, facility_policy, facility_id, d),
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

/// Use of proceeds: the loan asset reaching outputs that are neither the
/// wallet, an approved payee nor the facility is at most what the other
/// inputs (and minting) brought in. A fee payer can take back its own change,
/// but no loan money. Inputs at approved places are ignored like outputs
/// there: the facility's unclaimed repayments, or a payee's own funds, are not
/// the borrower's to take. When the loan asset is ADA, the fee must also come
/// from outside the wallet.
fn proceeds_to_payees(
  tx: Transaction,
  wallet: Credential,
  facility_policy: PolicyId,
  facility_id: AssetName,
  d: FacilityDatum,
) -> Bool {
  let approved = fn(o: Output) {
    list.has(d.payees, o.address.payment_credential) || assets.quantity_of(
      o.value,
      facility_policy,
      facility_id,
    ) == 1
  }
  let leaked = list.foldl(
    tx.outputs,
    0,
    fn(o, sum) {
      if o.address.payment_credential == wallet || approved(o) {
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
      if i.output.address.payment_credential == wallet || approved(i.output) {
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
  leaked <= brought_in + minted - fee
}
