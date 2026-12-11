//// Helpers shared by the Bollard validators.

use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{blake2b_256}
use aiken/interval.{Finite}
use bollard/types.{FacilityDatum, Params, ProtocolSettings}
use cardano/address.{Credential, Script}
use cardano/assets.{AssetName, Assets, PolicyId}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction,
}
use contracts_library/settings/utils.{get_settings_datum}

/// A facility's id, which is also its beacon's and its wallet NFT's asset
/// name: the hash of the seed UTxO consumed at Open, so it is unique.
pub fn facility_id(seed: OutputReference) -> AssetName {
  blake2b_256(cbor.serialise(seed))
}

/// Due date of instalment `k` (1-based).
pub fn due(d: FacilityDatum, k: Int) -> Int {
  d.funded_at + k * d.interval_ms
}

/// What the borrower still owes.
pub fn outstanding(d: FacilityDatum) -> Int {
  ( d.installments - d.paid ) * d.installment
}

/// Quantity of the loan asset in `value`.
pub fn loan_of(value: Assets, d: FacilityDatum) -> Int {
  assets.quantity_of(value, d.loan_policy, d.loan_name)
}

/// Whether the loan asset is ADA.
pub fn loan_is_ada(d: FacilityDatum) -> Bool {
  d.loan_policy == assets.ada_policy_id
}

/// The finite upper bound of the validity range, or fail.
pub fn finite_upper(tx: Transaction) -> Int {
  expect Finite(upper) = tx.validity_range.upper_bound.bound_type
  upper
}

/// The finite lower bound of the validity range, or fail.
pub fn finite_lower(tx: Transaction) -> Int {
  expect Finite(lower) = tx.validity_range.lower_bound.bound_type
  lower
}

/// The output carrying exactly one facility beacon, if any.
pub fn find_beacon_output(
  outputs: List<Output>,
  policy: PolicyId,
  id: AssetName,
) -> Option<Output> {
  list.find(outputs, fn(o) { assets.quantity_of(o.value, policy, id) == 1 })
}

/// The input carrying the facility beacon, if any.
pub fn find_beacon_input(
  inputs: List<Input>,
  policy: PolicyId,
  id: AssetName,
) -> Option<Input> {
  list.find(
    inputs,
    fn(i) { assets.quantity_of(i.output.value, policy, id) == 1 },
  )
}

/// The facility datum of an output (inline, or fail).
pub fn facility_datum(output: Output) -> FacilityDatum {
  expect InlineDatum(raw) = output.datum
  expect d: FacilityDatum = raw
  d
}

/// The facility state after this transaction: the beacon-carrying output when
/// the facility is spent here, otherwise the beacon-carrying reference input.
pub fn facility_state_after(
  tx: Transaction,
  policy: PolicyId,
  id: AssetName,
) -> FacilityDatum {
  when find_beacon_output(tx.outputs, policy, id) is {
    Some(output) -> facility_datum(output)
    None -> {
      expect Some(input) = find_beacon_input(tx.reference_inputs, policy, id)
      facility_datum(input.output)
    }
  }
}

/// The smart-wallet UTxO (identified by its NFT) among `outputs`.
pub fn find_wallet_output(
  outputs: List<Output>,
  wallet: PolicyId,
  wallet_token_name: AssetName,
) -> Option<Output> {
  list.find(
    outputs,
    fn(o) {
      o.address.payment_credential == Script(wallet) && assets.has_nft(
        o.value,
        wallet,
        wallet_token_name,
      )
    },
  )
}

/// The smart-wallet input (identified by its NFT), if spent here.
pub fn find_wallet_input(
  inputs: List<Input>,
  wallet: PolicyId,
  wallet_token_name: AssetName,
) -> Option<Input> {
  list.find(
    inputs,
    fn(i) {
      i.output.address.payment_credential == Script(wallet) && assets.has_nft(
        i.output.value,
        wallet,
        wallet_token_name,
      )
    },
  )
}

/// Whether the wallet NFT is burned in this transaction (the wallet closes).
pub fn wallet_burned(
  tx: Transaction,
  wallet: PolicyId,
  wallet_token_name: AssetName,
) -> Bool {
  assets.quantity_of(tx.mint, wallet, wallet_token_name) == -1
}

/// An output paying `to` (by payment credential), tagged with the facility id
/// as inline datum so it cannot satisfy two facilities at once.
pub fn tagged_output_to(
  outputs: List<Output>,
  to: Credential,
  id: AssetName,
) -> Option<Output> {
  let tag: Data = id
  list.find(
    outputs,
    fn(o) { o.address.payment_credential == to && o.datum == InlineDatum(tag) },
  )
}

/// Whether `value` holds only ADA, exactly this facility's beacon, and the
/// loan asset: no other beacon can be merged in, and no junk tokens can bloat
/// the UTxO.
pub fn only_expected_assets(
  value: Assets,
  policy: PolicyId,
  id: AssetName,
  d: FacilityDatum,
) -> Bool {
  value
    |> assets.policies
    |> list.all(
        fn(p) {
          if p == assets.ada_policy_id {
            True
          } else if p == policy {
            dict.to_pairs(assets.tokens(value, p)) == [Pair(id, 1)]
          } else {
            p == d.loan_policy && dict.keys(assets.tokens(value, p)) == [
              d.loan_name,
            ]
          }
        },
      )
}

/// Read the Bollard protocol parameters from the `settings_typed` reference
/// input identified by its NFT.
pub fn read_params(
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> Params {
  let datum = get_settings_datum(tx, settings_policy, settings_token_name)
  expect settings: ProtocolSettings = datum.current
  settings.params
}
