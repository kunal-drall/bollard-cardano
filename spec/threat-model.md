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
   facility's `wallet_admin` and whose only spender and depositor is this
   facility's `covenant`. The lender's client re-derives both from the datum's `seed` and
   `wallet_config` and compares (§8). A lender who funds without that check
   can be paying into a wallet the borrower fully controls. The CLI and the
   app refuse to fund when a check fails (`Bollard.fund` runs them itself),
   but a hand-built transaction can skip them.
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
| A3 | Borrower drains the wallet below the next instalment | Rejected | Covenant rule 3 (reserve); a repayment alone needs no reserve, since it only pays the lender |
| A4 | Borrower keeps paying payees after an instalment falls due | Rejected; only repayment can leave the wallet then, one instalment per transaction | Covenant rules 2 and 3; `covenant_test.ak` `overdue_wallet_cannot_pay_a_payee`, `overdue_wallet_can_catch_up` |
| A5 | Borrower reconfigures the wallet (adds a spender, removes the covenant) or closes it during the loan | Rejected | The wallet's admin is `wallet_admin`, which approves only at Open, or when the facility is spent with Foreclose, Release or Cancel; each of those burns the wallet NFT (§5) |
| A6 | Borrower destroys their `WalletConfig` settings UTxO to block foreclosure | No effect on foreclosure | The library's `Close` needs only the admin and the NFT burn, not the wallet config. Spending from the wallet does need it, which only hurts the borrower. |
| A7 | Borrower hides value outside outputs (certificates with deposits, proposals, treasury donations) | Rejected | Covenant rule 1, library `no_hidden_outflows` |
| A8 | Lender (or anyone) marks a default early | Rejected | MarkDefault requires the finite lower bound to be past `due(paid+1) + grace` |
| A9 | Foreclosure takes more than is owed | Rejected | Foreclose caps the facility's gain at `outstanding` and sends the remainder of the wallet to the borrower, tagged with the facility id |
| A10 | Someone forges a facility UTxO, or adds a second one for the same id | Rejected | The beacon is minted only with its seed spent, once; each continuation carries exactly one beacon to the same full address (I1) |
| A11 | Someone spends the published facility reference script | Not possible | The spend handler requires a datum and exactly one beacon; the reference output has neither (§5) |
| A12 | Lender funds less than the principal, or skips the fee; or the borrower understates `principal` to shrink the fee | Rejected | Fund requires the wallet's loan balance to rise by at least `principal − fee`, and a treasury output tagged with the facility id carrying at least `fee`. The fee is charged on `n × installment`, what the borrower repays, not on the stated principal; `facility_test.ak` `fund_fee_cannot_be_skipped_by_understating_principal` |
| A13 | Governance raises the fee between Open and Fund | Bounded at 200 bps, and visible to the lender | The fee is read at Fund time and capped in the validator (I6); the lender's app shows the fee before funding. A facility already funded is never charged again |
| A14 | A third party front-runs Fund on an open facility | Allowed by design when `lender` is `None`: whoever funds names the lender and pays the principal. When the borrower names a lender at Open, the facility can only be funded for that lender | Facility datum `lender` |
| A15 | Borrower opens a facility over a fake wallet (wrong admin or extra spenders) | Not stopped on-chain; caught by the lender's checks | Trust assumption 1 |
| A16 | Borrower spends the facility UTxO (Repay) alongside a wallet spend, so its unclaimed repayments count as money the borrower "brought in", and takes that much loan money to themselves. Same with a payee's own input | Rejected | Covenant rule 4 counts only inputs that are neither the wallet nor an approved place; `covenant_test.ak` `repay_cannot_release_unclaimed_to_borrower`, `payee_input_is_not_an_allowance` |
| A17 | Anyone deposits junk tokens into the wallet until the library's Spend check (quadratic in the wallet's tokens) exceeds the execution budget: at about 100 tokens no spend or repayment from the wallet fits, the borrower is pushed into default, and foreclosure grows | Rejected | The covenant is the wallet's depositor and lets only ADA and the loan asset in; Open requires a wallet holding only ADA and its NFT (§5, Deposits). `covenant_test.ak` `deposit_of_other_tokens_fails`, `facility_test.ak` `create_fails_when_wallet_starts_with_tokens`, `lifecycle.test.ts` (a 100-token deposit is refused) |
| A18 | Anyone pushes ADA into the covenant's or the admin's reward account so that every withdraw-0 invocation, and closing the wallet, fails, or so that an ADA loan's wallet would have to grow on a spend | No effect | The client withdraws each account's exact balance and sends it to the payer's change; for an ADA loan the covenant counts it as brought in; the covenant approves its own withdrawal when the wallet's NFT burns (§5). Tested in `lifecycle.test.ts` and `covenant_test.ak` `ada_loan_pushed_rewards_leave_as_change`, `approves_withdrawal_when_wallet_closes` |
| A19 | Someone opens a facility naming another person as its borrower | Rejected | Open requires the borrower's authorization; `facility_test.ak` `create_fails_without_borrower_signature` |
| A20 | A griefer registers the facility's covenant (or admin) credential first with a legacy certificate, which needs no witness, to block Open (or Prepare) | Retry succeeds | Open unregisters and re-registers the covenant in one transaction, which the covenant allows; the borrower collects the griefer's deposit. Prepare is skipped when the admin is already registered. Exercised on the devnet in `bollard.integration.test.ts` |
| A21 | A borrower with two active facilities that share a payee spends both wallets in one transaction and pays the payee once, so each covenant approves its wallet's loss against the same output, and the borrower keeps the other half | Rejected | A payee output counts only for the facility whose id it carries as inline datum (covenant rule 4); the client tags every payment. `covenant_test.ak` `two_facilities_cannot_count_one_payment_twice` |
| A22 | Borrower opens a facility with so many instalments or payees that the datum, or any transaction carrying it, no longer fits, making foreclosure impossible | Rejected | Open caps instalments at 1,000 and the datum at 2,048 bytes; `facility_test.ak` `create_fails_with_too_many_instalments`, `create_fails_with_oversized_datum` |
| A23 | Borrower names itself as a payee, or a script it controls as the borrower, or a refund address whose stake credential someone else holds | Rejected; payees that sign for the wallet are flagged to the lender | Open requires a key borrower that is not a payee; Foreclose sends the refund to the borrower's key with no stake credential; `verify` fails when a payee is one of the wallet config's signers. `facility_test.ak` `create_fails_when_borrower_is_a_payee`, `create_fails_with_script_borrower`, `foreclose_fails_when_refund_carries_a_stake_credential` |
| A24 | Borrower creates the wallet at an address other than the one the datum names (another stake key, a script stake credential, or none), so clients cannot find it to fund, check or foreclose | Rejected | Open requires the wallet's address to carry exactly `wallet_stake`, which must be a key, or no stake credential when it is `None`; the library keeps that address for the wallet's life. Whichever key it names only earns the rewards on the wallet's ADA, which never moves or locks it. `facility_test.ak` `create_fails_when_wallet_staked_with_another_key`, `create_fails_when_wallet_unstaked_but_datum_names_a_key`, `create_fails_when_wallet_staked_but_datum_names_none`, `create_fails_when_wallet_staked_with_a_script` |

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
- **The covenant's registration deposit goes to whoever closes the wallet.**
  The borrower pays it at Open. Release and Cancel are the borrower's own
  transactions, so it comes back to them; in a foreclosure it is the
  forecloser's tip for doing it.
- **Anyone can deposit ADA or the loan asset into the wallet.** The covenant
  runs on every deposit and refuses anything else (A17). Each deposit spends
  and recreates the wallet UTxO, so a borrower's payment built on the old one
  fails and has to be rebuilt. A griefer can delay payments that way, paying
  a fee and leaving money behind each time, but cannot block them or take
  anything. The ADA in a deposit goes back to the borrower at foreclosure.
- **A wallet-config signer as payee is not refused on-chain.** The facility
  only knows the borrower's key; the lender's checks flag the config's other
  signers (A23).
- **The payee list is fixed at Open.** Changing suppliers means repaying or
  opening another facility.
- **No partial instalments.** Each Repay must bring at least one full
  instalment.
- **Single loan asset per facility,** one wallet per facility.
- **Not audited.** Bollard's validators have unit and property tests (Aiken)
  and full-lifecycle tests against the real scripts in an emulator and on a
  local devnet, but no independent review.
