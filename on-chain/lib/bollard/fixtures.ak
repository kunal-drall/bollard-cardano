//// Test fixtures shared by the Bollard validator tests. Not used by any
//// validator, so none of this is compiled into the scripts.

use aiken/interval.{Interval}
use bollard/types.{
  Active, FacilityDatum, Open, Params, ProtocolSettings, Status,
}
use bollard/utils.{facility_id}
use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/assets.{AssetName, Assets, PolicyId}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum} as settings_types
use contracts_library/smart_wallet/types.{WalletDatum} as wallet_types

// --------------------------------------------------------------- identities

pub const settings_policy: PolicyId =
  #"11111111111111111111111111111111111111111111111111111111"

pub const settings_name: AssetName = "bollard-settings"

pub const facility_policy: PolicyId =
  #"fa000000000000000000000000000000000000000000000000000000"

pub const wallet_config_policy: ByteArray =
  #"77777777777777777777777777777777777777777777777777777777"

pub const wallet_hash: PolicyId =
  #"ab000000000000000000000000000000000000000000000000000000"

pub const covenant_hash: PolicyId =
  #"c0000000000000000000000000000000000000000000000000000000"

pub const loan_policy: PolicyId =
  #"55000000000000000000000000000000000000000000000000000000"

pub const loan_name: AssetName = "tUSD"

pub const borrower_pkh =
  #"b0000000000000000000000000000000000000000000000000000000"

pub const lender_pkh =
  #"1e000000000000000000000000000000000000000000000000000000"

pub const payee_pkh =
  #"9a000000000000000000000000000000000000000000000000000000"

pub const treasury_pkh =
  #"7e000000000000000000000000000000000000000000000000000000"

pub const stranger_pkh =
  #"de000000000000000000000000000000000000000000000000000000"

pub const stake_pkh =
  #"5c000000000000000000000000000000000000000000000000000000"

/// The borrower's stake key, which the wallet's address carries.
pub const borrower_stake_pkh =
  #"b5000000000000000000000000000000000000000000000000000000"

pub fn seed() -> OutputReference {
  OutputReference {
    transaction_id: #"5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed",
    output_index: 0,
  }
}

pub fn id() -> AssetName {
  facility_id(seed())
}

pub fn wallet() -> Credential {
  Script(wallet_hash)
}

pub fn borrower() -> Credential {
  VerificationKey(borrower_pkh)
}

pub fn lender() -> Credential {
  VerificationKey(lender_pkh)
}

pub fn facility_address() -> Address {
  address.from_script(facility_policy)
    |> address.with_delegation_key(stake_pkh)
}

pub fn wallet_address() -> Address {
  address.from_script(wallet_hash)
    |> address.with_delegation_key(borrower_stake_pkh)
}

pub fn key_address(pkh: ByteArray) -> Address {
  address.from_verification_key(pkh)
}

pub fn treasury() -> Address {
  key_address(treasury_pkh)
}

// ------------------------------------------------------------------- terms

// Times in POSIX ms. Instalment k is due at funded_at + k * interval.
pub const funded_at = 1_000_000

pub const interval_ms = 10_000

pub const grace_ms = 2_000

pub const principal = 1_000

pub const installment = 360

pub const installments = 3

pub fn params(paused: Bool, fee_bps: Int) -> Params {
  Params { paused, fee_bps, treasury: treasury(), min_grace_ms: 1_000 }
}

pub fn open_datum() -> FacilityDatum {
  FacilityDatum {
    borrower: borrower(),
    lender: None,
    wallet: wallet_hash,
    wallet_stake: Some(borrower_stake_pkh),
    seed: seed(),
    wallet_config: wallet_config_policy,
    loan_policy,
    loan_name,
    principal,
    installment,
    installments,
    interval_ms,
    grace_ms,
    payees: [VerificationKey(payee_pkh)],
    funded_at: 0,
    paid: 0,
    status: Open,
    wallet_closed: False,
  }
}

pub fn active_datum(paid: Int) -> FacilityDatum {
  FacilityDatum {
    ..open_datum(),
    lender: Some(lender()),
    funded_at,
    paid,
    status: Active,
  }
}

pub fn with_status(d: FacilityDatum, status: Status) -> FacilityDatum {
  FacilityDatum { ..d, status }
}

// ------------------------------------------------------------------ values

pub fn loan(amount: Int) -> Assets {
  assets.from_asset(loan_policy, loan_name, amount)
}

pub fn ada(lovelace: Int) -> Assets {
  assets.from_lovelace(lovelace)
}

pub fn beacon() -> Assets {
  assets.from_asset(facility_policy, id(), 1)
}

pub fn wallet_nft() -> Assets {
  assets.from_asset(wallet_hash, id(), 1)
}

pub fn plus(a: Assets, b: Assets) -> Assets {
  assets.merge(a, b)
}

// ------------------------------------------------------------- UTxO builders

pub fn oref(i: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: i,
  }
}

pub fn facility_ref() -> OutputReference {
  oref(1)
}

pub fn facility_output(d: FacilityDatum, loan_amount: Int) -> Output {
  Output {
    address: facility_address(),
    value: ada(2_000_000) |> plus(beacon()) |> plus(loan(loan_amount)),
    datum: InlineDatum(d),
    reference_script: None,
  }
}

pub fn facility_input(d: FacilityDatum, loan_amount: Int) -> Input {
  Input {
    output_reference: facility_ref(),
    output: facility_output(d, loan_amount),
  }
}

pub fn wallet_datum() -> WalletDatum {
  let zero: Data = 0
  WalletDatum {
    spenders: [Pair(covenant_hash, zero)],
    depositors: [Pair(covenant_hash, zero)],
  }
}

pub fn wallet_output(loan_amount: Int) -> Output {
  Output {
    address: wallet_address(),
    value: ada(3_000_000) |> plus(wallet_nft()) |> plus(loan(loan_amount)),
    datum: InlineDatum(wallet_datum()),
    reference_script: None,
  }
}

pub fn wallet_input(loan_amount: Int) -> Input {
  Input { output_reference: oref(2), output: wallet_output(loan_amount) }
}

pub fn key_output(pkh: ByteArray, value: Assets) -> Output {
  Output {
    address: key_address(pkh),
    value,
    datum: NoDatum,
    reference_script: None,
  }
}

pub fn tagged_output(pkh: ByteArray, value: Assets) -> Output {
  let tag: Data = id()
  Output { ..key_output(pkh, value), datum: InlineDatum(tag) }
}

pub fn key_input(i: Int, pkh: ByteArray, value: Assets) -> Input {
  Input { output_reference: oref(i), output: key_output(pkh, value) }
}

pub fn settings_input(p: Params) -> Input {
  let current: Data = ProtocolSettings { params: p }
  Input {
    output_reference: oref(9),
    output: Output {
      address: address.from_script(settings_policy),
      value: ada(2_000_000)
        |> plus(assets.from_asset(settings_policy, settings_name, 1)),
      datum: InlineDatum(
        SettingsDatum { current, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
}

pub fn tx(
  inputs: List<Input>,
  reference_inputs: List<Input>,
  outputs: List<Output>,
  mint: Assets,
  validity_range: Interval,
  extra_signatories: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs,
    reference_inputs,
    outputs,
    mint,
    validity_range,
    extra_signatories,
  }
}
