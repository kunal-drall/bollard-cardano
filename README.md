# Bollard

[![CI](https://github.com/kunal-drall/bollard-cardano/actions/workflows/ci.yml/badge.svg)](https://github.com/kunal-drall/bollard-cardano/actions/workflows/ci.yml)

**Covenant credit facilities on Cardano.** A Bollard loan is paid into a smart
wallet that the borrower runs but cannot empty at will. Until the loan is
repaid, that wallet can pay only the suppliers named in the loan, must keep
the next instalment in reserve, and stops paying anyone the moment an
instalment is late. If the borrower misses the grace period, anyone can close
the wallet: the lender gets what is owed and the borrower gets the rest.

It is built for the alwaystrue Cardano DevX Hackathon on IOG's
[contracts-library](https://github.com/input-output-hk/contracts-library)
(v0.2.0), and runs on **preprod**.

- **Why it matters.** Working-capital loans to small businesses are expensive
  mostly because the lender cannot see or control what the money is spent on.
  On-chain lending today answers that with over-collateralisation, which
  excludes exactly the borrowers who need credit. Bollard replaces collateral
  with a covenant: the money can only go where both sides agreed.
- **What is new here.** Three validators (`facility`, `covenant`,
  `wallet_admin`) that turn the library's smart wallet into a loan account, a
  TypeScript client and CLI for the whole lifecycle, and a web app. See
  [What is reused and what is new](#what-is-reused-and-what-is-new).

## How a facility works

1. **Open (borrower).** The borrower proposes the terms: principal, instalment
   size and count, interval, grace period, and the payees the loan may pay.
   Opening creates the facility and an empty covenant wallet in one
   transaction (after a short transaction that registers the facility's wallet
   admin).
2. **Fund (lender).** The lender's client rebuilds the wallet's scripts from
   the facility's public data and checks they match what is on chain. Funding
   moves the principal into the wallet, minus the protocol's origination fee
   (capped at 2% of what the borrower repays), and starts the schedule.
3. **Spend (borrower).** The borrower pays suppliers from the wallet. The
   `covenant` script runs on every payment and rejects anything that pays an
   unapproved address, eats into the next instalment, or happens after an
   instalment fell due. It also runs on every deposit, and only lets ADA and
   the loan asset in.
4. **Repay (anyone).** Each repayment moves one instalment into the facility,
   from the wallet or from anywhere else. Repaying from the wallet is always
   allowed, even when the borrower is behind. The lender collects whenever
   they like.
5. **Settle.** After the last instalment the borrower releases the wallet and
   keeps what is left. If an instalment and its grace period pass unpaid,
   anyone can mark the default; the wallet freezes, and anyone can foreclose
   it, which sends the lender what is owed (at most the outstanding balance)
   and the borrower everything else.

The full protocol is in [`spec/bollard.md`](spec/bollard.md); what it does and
does not protect against is in [`spec/threat-model.md`](spec/threat-model.md).
The pitch, with unit economics and the path to profitability, is
[`pitch/bollard-pitch.pdf`](pitch/bollard-pitch.pdf).

## Quick start

Requirements: [Aiken](https://aiken-lang.org) 1.1.24, Node.js 20 or newer,
and [`just`](https://just.systems). The devnet test also needs
[Yaci DevKit](https://devkit.yaci.xyz) (`npm install -g @bloxbean/yaci-devkit`),
and on Apple silicon, Rosetta
(`softwareupdate --install-rosetta --agree-to-license`).

```bash
just build      # validators → blueprint/plutus.json, then the TypeScript client
just test       # Aiken tests, client tests, then the end-to-end test on a local devnet
just frontend   # the web app against preprod at http://localhost:5173
```

### The app

The app is hosted at **[bollard.credit](https://bollard.credit)** against
preprod. It reaches the chain through a small proxy on the same host
(`frontend/api/blockfrost.js`), which holds the provider key server-side and
only forwards the read and submit calls the app makes, so no key ships to
the browser. `just deploy-app` builds and deploys it to Vercel, and refuses
to upload a build that contains a provider key.

To run it locally, `just frontend` builds everything and serves the app. It needs a chain
provider key for preprod: either copy [`frontend/.env.example`](frontend/.env.example)
to `frontend/.env.local` and set `VITE_BLOCKFROST_PROJECT_ID` (or
`VITE_KOIOS_API_KEY`), or paste a key into the app when it asks; a pasted key
is kept only in your browser. Connect a CIP-30 wallet (Eternl, Lace, Nami)
set to preprod.

The app lists facilities, draws each one's repayment schedule, runs the
lender's checks before funding, and gives each party its actions: open, fund,
pay a supplier, repay, collect, mark a default, foreclose, release, finish
and cancel.

### The CLI

The same client drives a CLI in `off-chain/`. Copy
[`off-chain/.env.example`](off-chain/.env.example) to `off-chain/.env.local`,
set a provider key and the mnemonic of a throwaway preprod wallet, then:

```bash
cd off-chain
just status                                      # configuration and protocol settings
just wallet-config-init                          # once per borrower: who signs for your wallets
just open 1000000000 350000000 3 300 120 addr_test1…   # principal, instalment, count, interval s, grace s, payees
just list
just show <id>                                   # terms, balances and the lender's checks
just fund <id>                                   # as the lender; refuses if a check fails
just spend <id> <payee-address> <amount>         # as the borrower
just repay <id>                                  # from the wallet; `just repay <id> payer` from your own funds
just claim <id>                                  # as the lender
just mark-default <id> && just foreclose <id>    # after a missed instalment and its grace period
just release <id>                                # as the borrower, once repaid
just finish <id>                                 # as the lender, once settled
```

Amounts are in the loan asset's smallest unit (the preprod test stablecoin
`tUSD` has 6 decimals). `just help` lists every command.

### Deploying your own instance

With a provider key and the mnemonic of a throwaway preprod wallet in
`off-chain/.env.local`, and about 800 test ADA in that wallet from the
[faucet](https://docs.cardano.org/cardano-testnets/tools/faucet):

```bash
just deploy
```

It launches the protocol settings (0.5% fee, treasury = your address),
publishes the facility script, mints tUSD, seeds one demo facility in each
state, and rewrites the deployment section below. It records each step, so
re-running it after a failure continues where it stopped.

## Deployment (preprod)

`deployments/preprod.json` records the deployed instance; the client, CLI and
app all read it.

| Item | Value |
| --- | --- |
| Protocol settings policy (`settings_typed`) | to be filled in at deployment |
| Facility validator hash and beacon policy | to be filled in at deployment |
| Facility address | to be filled in at deployment |
| Facility reference script | to be filled in at deployment |
| Test stablecoin `tUSD` policy | to be filled in at deployment |

The smart wallet, covenant and wallet admin are parameterised per facility, so
each facility has its own addresses; `just show <id>` prints them.

## What is reused and what is new

| Piece | Source | Role |
| --- | --- | --- |
| Smart wallet | contracts-library v0.2.0, unchanged | The borrower's wallet: M-of-N members plus delegated spender scripts |
| Settings (untyped) | contracts-library, unchanged | Each borrower's M-of-N wallet config |
| Settings (typed) | contracts-library, unchanged | Bollard's protocol parameters, changed through propose, delay, apply |
| Withdraw-0 framework, `no_hidden_outflows`, authorization | `contracts-library-aiken` | Used inside Bollard's validators |
| Transaction builder and parts | `@contracts-library/meshjs` 0.2.0 | Every Bollard transaction is composed from library parts |
| Project scaffold | [cardano-init](https://github.com/input-output-hk/cardano-init) | First commit: Justfiles, devnet lifecycle, blueprint wiring |
| `facility` validator and beacon policy | **new** | The loan state machine |
| `covenant` validator | **new** | Delegated spender enforcing use of proceeds, the reserve and repayment first |
| `wallet_admin` validator | **new** | The wallet's admin, which allows closing only at settlement, foreclosure or cancellation |
| Client, CLI, emulator tests, devnet test | **new** | `off-chain/` |
| Web app | **new** | `frontend/` |

## Tests

- **On-chain:** 127 Aiken checks across `facility_test.ak` and
  `covenant_test.ak`: every redeemer's accept and reject paths, the attacks
  in the [threat model](spec/threat-model.md), and a shared test vector for
  the facility id. Each rule added after the security review was checked by
  disabling it and confirming a test fails.
- **Client:** codec round trips, plus eight lifecycles against the real
  scripts in an in-memory emulator that evaluates them: default and
  foreclosure, repayment and release, catching up from the wallet when two
  instalments behind on an ADA loan, cancellation, a paused protocol, an Open
  after someone registered the covenant first, a borrower whose wallet holds
  a single UTxO, and terms the facility would refuse. They include the
  covenant rejecting payments to the borrower, to a stranger, and below the
  reserve; refusing a deposit of 100 junk tokens; ADA pushed into the
  scripts' reward accounts; and the lender's checks flagging a payee who
  signs for the wallet.
- **Devnet:** `just test` starts a Yaci devnet and runs the whole lifecycle on
  it: launch the protocol, publish the reference script, mint a test
  stablecoin, open (after a griefer registers the covenant first), verify,
  fund, spend, a rejected self-payment, repay, default, foreclose and finish.
- **App:** unit tests for amount parsing and display, and for the hosted
  chain proxy's allow-list (`frontend/test/`).
- **Browser wallet:** on the same devnet, Playwright drives the built app in
  Chromium with a CIP-30 test wallet injected as `window.cardano`: the
  borrower creates a wallet config and opens a facility, the lender funds it,
  the borrower pays a supplier, a payment to the lender is rejected, and the
  borrower repays from the wallet (`frontend/e2e/`). A smoke test that needs
  no chain loads the built app and fails on any script error; `just
  deploy-app` runs it on the exact files before uploading. Extension wallets
  (Eternl, Lace) are tested by hand.
- **Deployment script:** tests for the README section it writes
  (`off-chain/src/report.test.ts`).

[CI](.github/workflows/ci.yml) runs `just build` and `just test` on every
push with the devnet required, so the end-to-end test can't skip. On the
same devnet it then rehearses `just deploy`, demo facilities included.

## Repository layout

```
on-chain/     Aiken validators (facility, covenant, wallet_admin) and tests
off-chain/    TypeScript client, CLI, emulator and tests (MeshJS + contracts-library)
frontend/     Web app (Vite + React, CIP-30 wallets)
devnet/       Yaci DevKit lifecycle for the end-to-end test
deployments/  Deployed instances per network
blueprint/    CIP-57 blueprint, built from on-chain/
spec/         Protocol specification and threat model
pitch/        Pitch deck (PDF and its HTML source)
```

## Notes on building with the contracts-library

Things we ran into, in case they help the library's next release:

- `walletMintParts` puts 1.5 ADA in the new wallet output. With a delegated
  spender in the datum that is below the minimum UTxO, so Bollard builds the
  wallet mint from lower-level parts with 2 ADA.
- `full_recipient_allow_list` checks every output, including the fee payer's
  change, so it can only be used by allow-listing the payer's change address.
  For a loan that would let the borrower take the money back as change.
  Bollard's covenant uses a value-conservation rule instead (spec §6).
- A withdraw-0 script has to be registered before it can authorize anything,
  so a per-instance admin script needs its own registration transaction ahead
  of the wallet mint.
- With `depositors = []`, anyone can deposit any token, and the wallet's own
  Spend check is quadratic in the number of tokens it holds: about 100
  deposited tokens push every spend past the execution budget. A wallet that
  holds a loan needs a depositor script that limits what can enter; Bollard's
  covenant doubles as one.
- `walletDepositParts` and `walletSpendParts` invoke delegated scripts as
  withdrawals of 0. Anyone can push ADA into a script's reward account, after
  which a withdrawal must take the whole balance, so Bollard builds those
  parts itself with the account's actual balance.

## Status

Hackathon project, preprod only. The validators and client were reviewed
internally for this submission (the findings and fixes are in the
[threat model](spec/threat-model.md), A12 and A17 to A23), but they have not
had an independent audit. Do not use it with real funds.

Next: stake the facility wallet's idle ADA. On an ADA loan, the money not yet
paid out and the reserve could earn staking rewards while they wait, without
leaving the wallet or being locked. The open question is who keeps the
rewards: the borrower, to lower the cost of the loan, or the lender, to raise
its return.

## Team

- [@kunal-drall](https://github.com/kunal-drall)
