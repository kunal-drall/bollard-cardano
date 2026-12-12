# Bollard: covenant-enforced credit lines

> Status: hackathon v1 (preprod). Not audited.

Bollard lends money into a **smart wallet the borrower operates but cannot
empty at will**. Each loan's terms are enforced on every spend from that
wallet. The terms are written into the facility datum before the lender funds:

- **Use of proceeds:** the loan asset may only be paid to approved payees, or
  back to the loan.
- **Debt-service reserve:** every spend must leave the next instalment in the
  wallet.
- **Repayment first:** once an instalment is due, the borrower can only spend
  in a transaction that repays.
- **Default:** after the grace period, anyone can mark the loan defaulted. The
  wallet then freezes and is foreclosed: the lender takes what is owed and the
  borrower gets the rest.

Bollard is composed from the [contracts-library](https://github.com/input-output-hk/contracts-library)
(v0.2.0). The table shows what Bollard reuses and what it adds.

| Piece | Source | Role in Bollard |
| --- | --- | --- |
| `smart_wallet` | ContractsLibrary, unchanged (precompiled in `@contracts-library/meshjs`) | The borrower's wallet. A spend needs the borrower's M-of-N **and** every delegated spender script. Only the wallet's `admin` can reconfigure or close it. |
| `settings` | ContractsLibrary, unchanged | Holds the borrower's M-of-N `WalletConfig`, which the smart wallet reads. |
| `settings_typed` | ContractsLibrary, unchanged | Bollard protocol parameters (§2), changed only through the library's propose → delay → apply flow. |
| withdraw-0 framework, `no_hidden_outflows`, `is_authorized`, `accept_registration` | `contracts-library-aiken` | Used inside the Bollard validators. |
| `facility` | **new** | The loan state machine and the beacon minting policy. |
| `wallet_admin` | **new** | The smart wallet's `admin`, one per facility. It approves a close only while the facility settles or forecloses. |
| `covenant` | **new** | A delegated spender plugged into the smart wallet. It enforces the loan terms on every spend. |

## 1. Actors

- **Borrower**: operates the smart wallet through its M-of-N members, and is
  named as a `Credential` in the facility datum.
- **Lender**: funds the facility. It is a `Credential`, so it can be a key, a
  multisig, a DAO or another smart wallet (library `authorization`).
- **Payees**: the payment credentials the borrower may pay with loan funds
  (suppliers, payroll and so on). Both sides agree on them before funding.
- **Anyone**: can repay, mark a default once the deadline has passed, or
  foreclose a defaulted facility.
- **Protocol governance**: proposes and applies `settings_typed` changes.

## 2. Protocol settings (`settings_typed` `current`)

```
ProtocolSettings { params: Params }        -- single field, as settings_typed requires
Params { paused: Bool, fee_bps: Int, treasury: Address, min_grace_ms: Int }
```

- While `paused` is true, no facility can be opened or funded. Repayments,
  defaults, foreclosure, release and claims are **never** pausable.
- `fee_bps` is the origination fee, charged at funding on what the borrower
  will repay (`n × installment`) and taken out of the principal. The base is
  the repayment total rather than `principal`, which the borrower could
  understate (it only has to be at most `n × installment`). The `facility`
  validator hard-caps the rate at **200 bps** whatever the settings say, so a
  governance key cannot raise it past that.
- `min_grace_ms` is the shortest grace period a new facility may use.
- The library's `settings_typed` does not check `apply_delay` itself, so the
  deployment picks a positive delay. Bollard's own validators assume nothing
  about the delay.

## 3. Assets

| Asset | Policy | Notes |
| --- | --- | --- |
| Facility beacon | `facility` (mint) | One per facility, named `facility_id = blake2b_256(cbor(seed))`. It authenticates the facility UTxO and makes every facility unique. |
| Wallet NFT | `smart_wallet` (per wallet) | Named `facility_id`. It identifies the borrower wallet. |
| Loan asset | any (`loan_policy`, `loan_name`) | A stablecoin or ADA (`""`, `""`). The devnet and the preprod demo use a test USD token. |

## 4. Facility datum

```
FacilityDatum {
  borrower: Credential,
  lender: Option<Credential>,     -- fixed at Open (bilateral) or set by Fund
  wallet: ScriptHash,             -- smart wallet script hash (payment credential = NFT policy)
  wallet_stake: Option<VerificationKeyHash>, -- stake key the wallet's address carries (None: unstaked)
  seed: OutputReference,          -- the UTxO spent at Open; facility_id = blake2b_256(cbor(seed))
  wallet_config: PolicyId,        -- policy of the borrower's WalletConfig settings UTxO
  loan_policy: PolicyId, loan_name: AssetName,
  principal: Int,                 -- amount lent
  installment: Int,               -- amount due each period
  installments: Int,              -- number of periods, n
  interval_ms: Int,
  grace_ms: Int,
  payees: List<Credential>,       -- approved payment credentials
  funded_at: Int,                 -- POSIX ms, 0 until funded
  paid: Int,                      -- instalments repaid
  status: Open | Active | Repaid | Defaulted,
  wallet_closed: Bool,
}
due(k) = funded_at + k * interval_ms       (k = 1..n)
outstanding = (n - paid) * installment
```

Interest is implied: `n * installment - principal`. The validator requires
`n * installment >= principal`.

`seed` and `wallet_config` are never read by the validators after Open. They
are recorded so that anyone can rebuild the wallet script from public data:
the smart wallet is parameterised by the seed, its settings token and its
admin, and a lender needs all three to check the wallet (§8).

## 5. Transactions

Every transaction that continues a facility outputs exactly one UTxO carrying
its beacon. That output sits at the input's **full** address (payment and stake
credential), with an inline datum and **no reference script**, and holds only
ADA, the beacon and the loan asset.

| Tx | Facility redeemer | Who | Rules |
| --- | --- | --- | --- |
| **Prepare** | n/a | borrower | Registers the `wallet_admin(facility_policy, facility_id)` stake credential. This needs a transaction of its own, because the admin must be registered before the wallet mint can invoke it. The client picks the seed at random among the borrower's plain-ADA UTxOs of at least 3 ADA (leaving enough to pay for Prepare), and skips this step when the admin is already registered. The seed must exist before Prepare and stay unspent until Open, so a wallet with nothing to spare (often a single UTxO) first sends 5 ADA to itself. |
| **Open** | mint `Create{seed}` | borrower | Spends `seed` and mints the beacon. Creates the facility (`Open`, `d.seed = seed`, `paid 0`, `funded_at 0`, `wallet_closed False`) and, in the same transaction, the smart wallet (NFT `facility_id`, `spenders = [covenant ↦ 0]`, `depositors = [covenant ↦ 0]`), and registers `covenant`. The borrower is a key and signs. Not paused; terms valid (`principal`, `installment`, `n`, `interval > 0`, `n*installment ≥ principal`, `grace ≥ min_grace_ms`, `n ≤ 1,000`); `payees` non-empty and without the borrower; the datum is at most 2,048 bytes; the new wallet holds only ADA and its NFT `(wallet, facility_id)`, minted in this transaction, at the address `(Script(wallet), wallet_stake)`: staked with that key, or not at all. |
| **Fund** | `Fund{lender}` | lender | `Open → Active`. Not paused. `fee = n * installment * min(fee_bps, 200) / 10000`. The wallet is spent with `Deposit` (the covenant runs as its depositor) and its loan-asset balance rises by at least `principal - fee`. When `fee > 0`, an output at `treasury`, tagged with inline datum `facility_id`, carries at least `fee`. `funded_at` is the finite validity **upper** bound. If `lender` was fixed at Open, the redeemer must match it. |
| **Spend** | n/a (wallet `Spend`) | borrower | `covenant` rules (§6). The facility is a reference input. |
| **Repay** | `Repay` | anyone | `Active`. The facility gains at least `installment` of the loan asset; `paid + 1`, and `Repaid` once `paid = n`. A late repayment is accepted until someone marks the default. |
| **MarkDefault** | `MarkDefault` | anyone | `Active` and validity lower bound `> due(paid+1) + grace_ms` (finite). Status becomes `Defaulted`; value unchanged. |
| **Foreclose** | `Foreclose` | anyone | `Defaulted`, wallet not yet closed. The wallet is closed through `wallet_admin`, which burns its NFT. The facility gains `taken = min(wallet loan balance, outstanding)`. An output at the borrower's key, with no stake credential and tagged with `facility_id`, carries exactly the wallet's other tokens (all of them except its NFT and `taken`) and at least the rest of its ADA. That check is linear in the wallet's size. Sets `wallet_closed`. |
| **Release** | `Release` | borrower | `Repaid` and the borrower authorized. The wallet closes (NFT burned) and its funds go wherever the borrower chooses. Sets `wallet_closed`. |
| **Claim** | `Claim` | lender | Any status after Open. The lender may withdraw the facility's loan asset; the datum is unchanged and the beacon and minimum ADA stay. |
| **Finish** | `Finish` (burn) | lender | `Repaid` or `Defaulted` with `wallet_closed`. Burns the beacon. |
| **Cancel** | `Cancel` (burn) | borrower | `Open` only (unfunded). Burns the beacon and closes the wallet. |

`wallet_admin(facility_policy, facility_id)` approves (withdraw-0) only when
one of these holds:

1. the beacon `(facility_policy, facility_id)` is minted in this transaction
   (Open, which creates the wallet); or
2. the facility UTxO carrying that beacon is spent with `Foreclose`,
   `Release` or `Cancel`.

Every one of those facility redeemers requires the wallet NFT to be burned, so
an active loan's wallet can never be reconfigured (`UpdatePermissions`) or
closed outside these paths.

A withdraw-0 script runs as a withdrawal of its reward account's whole
balance, which is normally 0. Anyone can push ADA into a script's reward
account (a stake pool's deposit refund goes wherever its owner names), so the
client reads each balance and withdraws exactly that. What a Spend withdraws
from the covenant's account goes to the payer's change: the wallet cannot
gain value on a spend, and for an ADA loan the covenant counts it as money
brought in (§6). A reward
account can only be unregistered empty, so the covenant also approves any
transaction that burns the wallet's NFT (only an admin-approved `Close` can):
a Close then withdraws the covenant's balance and unregisters it.

### Registration by someone else

A legacy registration certificate needs no witness, so anyone can register a
script's stake credential. That cannot take over a script, but it could block
a step that registers one:

- `wallet_admin` only accepts registration, so Prepare is skipped when the
  admin is already registered (by an earlier attempt or anyone else).
- The wallet mint requires the covenant to be registered **with its witness**
  in the Open transaction. If someone registered it first, Open unregisters
  and registers it again in one transaction. The covenant accepts an
  unregistration that the same transaction undoes, and the borrower collects
  the other party's deposit.

The client reads registration state from Blockfrost or Koios. Yaci Store
doesn't report it, so on a devnet `open` takes it as an option
(`covenantRegistered`).

### Deposits

Anyone may deposit into the wallet, but the covenant is also its only
depositor, so every deposit runs it: only ADA and the loan asset may enter
(the library's asset allow-list check). Without that, a griefer could push in
tokens until the library's own Spend check, which is quadratic in the number
of tokens in the wallet, no longer fits the execution budget: at about 100
tokens every spend and every repayment from the wallet fails, which would
freeze the borrower's money and force a default. Open requires the new
wallet to hold only ADA and its NFT, so it starts clean.

A foreclosure normally fits with the wallet's scripts inline. If it ever does
not, the client publishes the wallet and covenant scripts as reference
scripts at the forecloser's own address first (the ADA stays theirs) and
forecloses with them.

### Staking

The wallet's address carries the stake key in `wallet_stake`, so its ADA
counts as that key's stake and earns that key's rewards. Staking never moves
or locks the ADA, and the rewards build up in the key's own reward account,
outside the wallet, so nothing the covenant or the lender relies on changes.
The client uses the stake key in the borrower's own address, so the wallet's
ADA earns along with the rest of the borrower's; the borrower may name
another key, or none. Only a key may be named.

The rewards go to the borrower, not the lender, because the stake part is
fixed when the wallet is created (the library keeps the wallet at its full
address on every spend and deposit), and that happens at Open, before any
lender exists. It matters for ADA loans: a wallet holding a token loan holds
only its minimum ADA. Open checks the wallet's address against the datum, so
clients find the wallet at the address the datum names.

### Reference script

The facility validator is too large to include in every transaction (with
the smart wallet and the other scripts, an Open would exceed the 16 KB limit).
Each deployment publishes it once as a reference script, in an output at the
facility address with no beacon and no datum. The facility spend handler
requires a datum and exactly one beacon, so that output can never be spent and
the reference cannot be removed. Its location is `facilityRef` in
`deployments/<network>.json`.

### Minimum ADA

The library's `walletMintParts` puts 1.5 ADA in a new wallet output. A wallet
output with Bollard's datum (one spender) needs more, so Bollard builds the
wallet mint itself with 2 ADA. The facility output holds 3 ADA from the
borrower, which stays with it for the facility's life: Cancel returns it to the
borrower, and Finish releases it to the lender with the rest of the facility's
value. The `wallet_admin` registration deposit is never refunded (see the
threat model).

## 6. Covenant (delegated spender and depositor)

Parameters: `wallet`, `wallet_token_name`, `facility_policy`, `facility_id`.
The rule reads the facility **state after this transaction**: the
beacon-carrying output if the facility is spent here, otherwise the facility
reference input.

On a wallet `Deposit`, it checks only that no asset other than ADA and the
loan asset moves into or out of the wallet (§5, Deposits). On a `Close` (the
wallet's NFT burns) it approves, so its own reward balance can be withdrawn.
On every other wallet spend, it applies the rules below.

| Status | Rule |
| --- | --- |
| `Open` | allow (the wallet holds only the borrower's own funds) |
| `Repaid` | allow |
| `Defaulted` | **deny**: the wallet is frozen until foreclosure |
| `Active` | rule 1, and either a repayment (rule 2) or a payment (rule 3) |

1. **No hidden outflows**: library `no_hidden_outflows`; no deposit-taking
   certificates, proposals or treasury donations.
2. **Repayment**, at any time and with no reserve: the facility is spent and
   leaves with `paid` one higher, and use of proceeds (rule 4) holds with only
   the facility approved. It only moves money to the lender, so a borrower
   who is behind can catch up from the wallet, one instalment per
   transaction.
3. **Payment to payees**, while no instalment is due:
   - the validity upper bound is finite and `< due(paid+1)`;
   - **reserve**: the wallet continuation holds at least `installment` of the
     loan asset;
   - use of proceeds (rule 4), with the facility and tagged payee outputs
     approved.
4. **Use of proceeds** (loan asset only):
   `sent to unapproved outputs ≤ brought in by other inputs + minted + rewards − (fee if the loan asset is ADA)`.
   The facility's output (it carries the beacon) is approved. A payee output
   counts only when its payment credential is in `payees` **and** it carries
   inline datum `facility_id`: untagged, one payment could count for two
   facilities sharing a payee, each covenant approving its own wallet's loss
   against it. Outputs at the wallet's own credential are the continuation.
   Inputs from the wallet, the facility or a payee don't count as brought in:
   the facility's unclaimed repayments and a payee's own funds are not the
   borrower's to take. `rewards` is what this transaction withdraws from the
   covenant's own reward account, for an ADA loan (pushed there by someone
   else; the wallet cannot keep it, since it may not gain value on a spend).

**Why rule 4 instead of the library `full_recipient_allow_list`:** that
script checks *every* output, including the change of whoever pays the fee.
The library's own e2e test therefore allow-lists the signer's change address
(and the CSDK fee-estimation placeholder), and that would let a borrower route
loan money to itself as "change". Rule 4 lets a fee payer get back only what
it put in, without listing its address.

## 7. Invariants

- **I1**: Exactly one facility UTxO per beacon; the beacon never leaves the
  facility address except to be burned (Cancel/Finish).
- **I2**: While `Active`, the wallet's loan asset leaves only to payees or to
  the facility, and only while the next instalment is not due and stays
  reserved.
- **I3**: An active loan's wallet cannot be closed or reconfigured; the only
  path is Release (repaid), Foreclose (defaulted) or Cancel (unfunded).
- **I4**: In foreclosure, the lender's recovery is capped at `outstanding`
  and the excess goes to the borrower.
- **I5**: `funded_at`, `paid` and the terms change only as the table in §5
  states; time comes from finite validity bounds in the direction that
  favours the other party.
- **I6**: The fee is capped at 200 bps whatever the settings say.

## 8. Off-chain verification (lenders)

On-chain, the facility cannot recompute the hash of a parameterised script.
So **before funding, the lender's client re-derives** the wallet script hash
from the datum's `seed` and `wallet_config`, with admin =
`wallet_admin(facility_policy, facility_id)`, and the covenant hash. It then
checks:

1. the facility is `Open`;
2. `d.wallet` equals the re-derived wallet hash;
3. the on-chain wallet carries `spenders = [covenant ↦ 0]` and
   `depositors = [covenant ↦ 0]`;
4. the borrower's `WalletConfig` UTxO exists under `d.wallet_config`;
5. `n * installment >= principal`;
6. `payees` is non-empty;
7. no payee is the borrower or one of the wallet config's signers (the
   facility refuses the borrower, but only the lender can see the config).

`Bollard.verify` returns these checks, and `Bollard.fund` runs them again on
fresh data and refuses unless all of them pass, so neither the CLI nor the
app can fund past a failed check. See
[`threat-model.md`](threat-model.md).
