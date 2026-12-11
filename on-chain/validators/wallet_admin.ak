//// The smart wallet's `admin`, one instance per facility. The contracts-library
//// smart wallet lets only its admin create, reconfigure or close a wallet;
//// Bollard makes that admin a script that approves only while the facility
//// is opening, settling, foreclosing or cancelling. See `spec/bollard.md` §5.

use aiken/collection/pairs
use bollard/types.{Cancel, FacilitySpend, Foreclose, Release}
use bollard/utils.{find_beacon_input}
use cardano/address.{Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{Spend, Transaction}
use contracts_library/withdraw_zero.{accept_registration}

validator wallet_admin(facility_policy: PolicyId, facility_id: AssetName) {
  /// Invoked as a withdraw-0 whenever the wallet needs its admin.
  withdraw(_redeemer: Data, _account: Credential, tx: Transaction) {
    let opening = assets.quantity_of(tx.mint, facility_policy, facility_id) == 1
    opening || settling(tx, facility_policy, facility_id)
  }

  /// Registration only: the credential must stay registered for good.
  publish(_redeemer: Data, certificate: Certificate, _tx: Transaction) {
    accept_registration(certificate)
  }

  else(_) {
    fail
  }
}

/// The facility UTxO is spent here with a redeemer that closes the wallet.
/// Each of those redeemers makes the facility validator demand the wallet NFT
/// is burned and enforce where the wallet's funds go.
fn settling(
  tx: Transaction,
  facility_policy: PolicyId,
  facility_id: AssetName,
) -> Bool {
  when find_beacon_input(tx.inputs, facility_policy, facility_id) is {
    Some(input) ->
      when pairs.get_first(tx.redeemers, Spend(input.output_reference)) is {
        Some(raw) -> {
          expect redeemer: FacilitySpend = raw
          when redeemer is {
            Foreclose | Release | Cancel -> True
            _ -> False
          }
        }
        None -> False
      }
    None -> False
  }
}
