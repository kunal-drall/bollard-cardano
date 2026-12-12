//// Bollard on-chain types. See `spec/bollard.md` §2 and §4.

use aiken/crypto.{ScriptHash, VerificationKeyHash}
use cardano/address.{Address, Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference}

/// Lifecycle of one facility.
pub type Status {
  /// Created, not yet funded: the wallet holds only the borrower's money.
  Open
  /// Funded: the covenant enforces the loan terms on every wallet spend.
  Active
  /// Every instalment paid.
  Repaid
  /// An instalment was missed past its grace period.
  Defaulted
}

/// State of one facility, held inline at the facility UTxO next to its beacon.
pub type FacilityDatum {
  /// Who may cancel (before funding) and release (after repayment).
  borrower: Credential,
  /// Who may claim repayments. Fixed at Open for a bilateral deal, or set by
  /// whoever funds.
  lender: Option<Credential>,
  /// The borrower's smart-wallet script hash: its payment credential and the
  /// policy of its NFT, which is named after the facility id.
  wallet: ScriptHash,
  /// The stake key the wallet's address carries, if any. The ADA in the
  /// wallet stays where it is but counts as that key's stake, so its staking
  /// rewards go to that key's holder (the borrower's own key by default).
  /// Fixed for the wallet's life: Open checks the wallet's address against it.
  wallet_stake: Option<VerificationKeyHash>,
  /// The UTxO spent to open the facility; its hash is the facility id.
  seed: OutputReference,
  /// Policy of the borrower's wallet config (a contracts-library settings
  /// instance). Not checked on-chain: lenders use it with `seed` to rebuild
  /// the wallet's script hash off-chain and compare it with `wallet`.
  wallet_config: PolicyId,
  /// The asset lent and repaid (`""`/`""` for ADA).
  loan_policy: PolicyId,
  loan_name: AssetName,
  /// Amount lent.
  principal: Int,
  /// Amount due each period.
  installment: Int,
  /// Number of periods.
  installments: Int,
  /// Period length (POSIX ms).
  interval_ms: Int,
  /// Grace after each due date before a default can be marked (POSIX ms).
  grace_ms: Int,
  /// Payment credentials the borrower may pay with the loan asset.
  payees: List<Credential>,
  /// Funding time (POSIX ms); 0 until funded.
  funded_at: Int,
  /// Instalments repaid so far.
  paid: Int,
  status: Status,
  /// Whether the borrower's wallet has been closed (released or foreclosed).
  wallet_closed: Bool,
}

/// Redeemer of the facility beacon minting policy.
pub type FacilityMint {
  /// Create a facility: spend `seed`, mint its beacon.
  Create { seed: OutputReference }
  /// Burn beacons (only possible through `Cancel` / `Finish`).
  Burn
}

/// Redeemer of the facility spend validator. See `spec/bollard.md` §5.
pub type FacilitySpend {
  Fund { lender: Credential }
  Repay
  MarkDefault
  Foreclose
  Release
  Claim
  Finish
  Cancel
}

/// Bollard protocol parameters, stored in the contracts-library
/// `settings_typed` UTxO. `settings_typed` requires a single-field record, so
/// the parameters are wrapped in `params`.
pub type ProtocolSettings {
  params: Params,
}

pub type Params {
  /// Blocks opening and funding new facilities (never repayments or defaults).
  paused: Bool,
  /// Origination fee in basis points (hard-capped on-chain, see `max_fee_bps`).
  fee_bps: Int,
  /// Where origination fees go.
  treasury: Address,
  /// Shortest grace period a new facility may use (POSIX ms).
  min_grace_ms: Int,
}

/// Hard ceiling on the origination fee, whatever the settings say.
pub const max_fee_bps = 200

/// Most instalments a facility may have (weekly for about 19 years).
pub const max_installments = 1_000

/// Largest facility datum, serialised. Keeps every facility transaction,
/// foreclosure included, far inside the transaction size limit, whatever the
/// terms (it bounds the payee list and the size of every number).
pub const max_datum_bytes = 2_048

/// Minimum lovelace a facility UTxO keeps when the lender claims ADA.
pub const min_facility_lovelace = 2_000_000
