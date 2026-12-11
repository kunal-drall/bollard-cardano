# Bollard threat model

> Status: hackathon v1 (preprod). Not audited. This document lists what the
> validators guarantee, what they rely on the off-chain client for, and what
> they do not protect against. Section numbers (§) refer to
> [`bollard.md`](bollard.md).

## What is at stake

| Party | Holds | Wants protection from |
| --- | --- | --- |
| Lender | The loan, once funded, sitting in the borrower's covenant wallet; repayments at the facility | A borrower who spends the loan on something other than the agreed payees, skips repayments, or empties the wallet before a default is recorded |
| Borrower | Their own funds deposited in the wallet; whatever is left after repaying | A lender or third party who seizes more than is owed, or freezes the wallet while the loan is performing |
| Protocol | The treasury fee | Fee evasion on funding |

## Trust assumptions

1. **The lender verifies before funding.** The facility validator cannot
   recompute the hash of a parameterised script, so it cannot prove on-chain
   that `d.wallet` is a contracts-library smart wallet whose admin is this
   facility's `wallet_admin` and whose only spender is this facility's
   `covenant`. The lender's client re-derives both from the datum's `seed` and
   `wallet_config` and compares (§8). A lender who funds without that check
   can be paying into a wallet the borrower fully controls. The CLI and the
   app refuse to fund when a check fails, but a hand-built transaction can
   skip them.
2. **The contracts-library v0.2.0 smart wallet and settings validators behave
   as documented.** Bollard uses them unchanged. The library is pre-release
   and not audited.
3. **Protocol governance is honest within its limits.** The `settings_typed`
   auth key can pause opening and funding, move the treasury, change the
   minimum grace and set the fee up to the hard cap. Changes wait out the
   deployment's apply delay. It cannot touch an existing facility's terms,
   block repayment, default, foreclosure, release or claims, or raise the
   fee above 200 bps.
4. **Time comes from validity bounds, in the direction that favours the
   other party.** `funded_at` is the Fund transaction's upper bound, which
   cannot be earlier than the moment the transaction is accepted. A lender
   who sets a distant upper bound only delays every due date, in the
   borrower's favour; the client uses a 3-minute window. A default needs the
   lower bound past the grace period, so nobody can record one early.

## Attacks considered

| # | Attack | Outcome | Where it is stopped |
| --- | --- | --- | --- |
| A1 | Borrower pays loan money to themselves, or to anyone not in `payees` | Rejected | Covenant rule 4 (use of proceeds); exercised in `off-chain/src/lifecycle.test.ts` and `on-chain/validators/covenant_test.ak` |
| A2 | Borrower routes loan money to themselves as transaction "change" | Rejected: an unapproved output can only take back what non-wallet inputs brought in | Covenant rule 4. This is why Bollard does not use the library's `full_recipient_allow_list`, which would have to allow-list the fee payer's change address (§6). |
| A3 | Borrower drains the wallet below the next instalment | Rejected | Covenant rule 3 (reserve) |
| A4 | Borrower keeps spending after an instalment falls due | Rejected unless the same transaction repays | Covenant rule 2 |
| A5 | Borrower reconfigures the wallet (adds a spender, removes the covenant) or closes it during the loan | Rejected | The wallet's admin is `wallet_admin`, which approves only at Open, or when the facility is spent with Foreclose, Release or Cancel; each of those burns the wallet NFT (§5) |
| A6 | Borrower destroys their `WalletConfig` settings UTxO to block foreclosure | No effect on foreclosure | The library's `Close` needs only the admin and the NFT burn, not the wallet config. Spending from the wallet does need it, which only hurts the borrower. |
| A7 | Borrower hides value outside outputs (certificates with deposits, proposals, treasury donations) | Rejected | Covenant rule 1, library `no_hidden_outflows` |
| A8 | Lender (or anyone) marks a default early | Rejected | MarkDefault requires the finite lower bound to be past `due(paid+1) + grace` |
| A9 | Foreclosure takes more than is owed | Rejected | Foreclose caps the facility's gain at `outstanding` and sends the remainder of the wallet to the borrower, tagged with the facility id |
| A10 | Someone forges a facility UTxO, or adds a second one for the same id | Rejected | The beacon is minted only with its seed spent, once; each continuation carries exactly one beacon to the same full address (I1) |
| A11 | Someone spends the published facility reference script | Not possible | The spend handler requires a datum and exactly one beacon; the reference output has neither (§5) |
| A12 | Lender funds less than the principal, or skips the fee | Rejected | Fund requires the wallet's loan balance to rise by at least `principal − fee`, and a treasury output tagged with the facility id carrying at least `fee` |
| A13 | Governance raises the fee on facilities already open | Bounded at 200 bps | The fee is read at Fund time and capped in the validator (I6) |
| A14 | A third party front-runs Fund on an open facility | Allowed by design when `lender` is `None`: whoever funds names the lender and pays the principal. When the borrower names a lender at Open, the facility can only be funded for that lender | Facility datum `lender` |
| A15 | Borrower opens a facility over a fake wallet (wrong admin or extra spenders) | Not stopped on-chain; caught by the lender's checks | Trust assumption 1 |

## Known limitations

- **Late repayment is accepted until someone records the default.** That is
  deliberate: it lets a borrower cure a miss within or just after the grace
  period without a separate transaction. A lender who wants strict
  enforcement has to call MarkDefault promptly; anyone may do it.
- **Only the loan asset is covenanted.** Other assets the borrower puts in
  the wallet can leave freely, subject to rule 1. ADA in the wallet is the
  loan asset when the facility lends ADA.
- **`wallet_admin` stays registered for good.** Its publish handler accepts
  registration only, so the stake-credential deposit paid at Prepare is not
  refunded. The covenant's deposit is refunded when the wallet closes.
- **Anyone can register a facility's `wallet_admin` first.** That only spends
  their own deposit; the borrower's Prepare transaction then fails because
  the credential is already registered, and the borrower can go straight to
  Open.
- **The payee list is fixed at Open.** Changing suppliers means repaying or
  opening another facility.
- **No partial instalments.** Each Repay must bring at least one full
  instalment.
- **Single loan asset per facility,** one wallet per facility.
- **Not audited.** Bollard's validators have unit and property tests (Aiken)
  and full-lifecycle tests against the real scripts in an emulator and on a
  local devnet, but no independent review.
