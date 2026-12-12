import {
  type Bollard,
  type Check,
  dueAt,
  type Facility,
  loanUnit,
  originationFee,
  type ProtocolParams,
  TOKEN_OUTPUT_LOVELACE,
  tooLarge,
  type WalletScriptRefs,
} from "bollard-off-chain";
import { useEffect, useState } from "react";
import type { Me, Run } from "./App";
import {
  assetLabel,
  credentialLabel,
  explorerAddress,
  formatAmount,
  formatDuration,
  formatTime,
  parseAmount,
  stakeLabel,
} from "./chain";
import { Schedule } from "./Schedule";

type Props = {
  f: Facility;
  client: Bollard;
  me: Me | null;
  params: ProtocolParams | null;
  now: number;
  run: Run;
};

export function FacilityView({ f, client, me, params, now, run }: Props) {
  const d = f.datum;
  const asset = assetLabel(d);
  const unit = loanUnit(d);
  const [walletHolds, setWalletHolds] = useState<bigint | null>(null);
  const [checks, setChecks] = useState<Check[] | null>(null);

  useEffect(() => {
    setWalletHolds(null);
    setChecks(null);
    if (!d.walletClosed) client.walletBalance(f).then(setWalletHolds, () => setWalletHolds(null));
    if (d.status === "open") client.verify(f).then(setChecks, () => setChecks([]));
  }, [f.utxo.input.txHash, f.utxo.input.outputIndex]);

  const isBorrower = !!me && d.borrower.kind === "key" && d.borrower.hash === me.keyHash;
  const isLender = !!me && d.lender?.kind === "key" && d.lender.hash === me.keyHash;
  const collected = f.utxo.output.amount
    .filter((a) => a.unit === unit)
    .reduce((n, a) => n + BigInt(a.quantity), 0n) - (unit === "lovelace" ? 3_000_000n : 0n);
  const nextDue = d.status === "active" ? Number(dueAt(d, d.paid + 1n)) : null;
  const defaultAfter = nextDue !== null ? nextDue + Number(d.graceMs) : null;
  const total = d.installment * d.installments;
  const lastInstallment = d.paid + 1n === d.installments;
  // After a repayment from the wallet, the covenant still wants the next
  // instalment held in reserve, unless that repayment was the last one.
  const repayFromWalletNeeds = lastInstallment ? d.installment : 2n * d.installment;

  return (
    <article className="facility">
      <header className="facility-head">
        <h1>
          {formatAmount(d.principal)} {asset}
        </h1>
        <p className={`state state-${d.status}`}>{stateLine(d, now)}</p>
        <p className="terms">
          Repaid in {Number(d.installments)} instalments of {formatAmount(d.installment)} {asset}, one every{" "}
          {formatDuration(d.intervalMs)}, with {formatDuration(d.graceMs)} of grace. The borrower repays{" "}
          {formatAmount(total)} {asset} in all.
        </p>
      </header>

      <Schedule d={d} now={now} asset={asset} />

      <dl className="facts">
        <div>
          <dt>Borrower</dt>
          <dd>{credentialLabel(d.borrower, me?.keyHash)}</dd>
        </div>
        <div>
          <dt>Lender</dt>
          <dd>{d.lender ? credentialLabel(d.lender, me?.keyHash) : "Any lender may fund it"}</dd>
        </div>
        <div>
          <dt>Covenant wallet</dt>
          <dd>
            {d.walletClosed ? (
              "Closed"
            ) : (
              <>
                <a href={explorerAddress(f.scripts.walletAddress) ?? undefined} target="_blank" rel="noreferrer">
                  {walletHolds === null ? "…" : `${formatAmount(walletHolds)} ${asset}`}
                </a>
              </>
            )}
          </dd>
        </div>
        {!d.walletClosed && (
          <div>
            <dt>Staking rewards</dt>
            <dd>{stakeLabel(d.walletStake, me?.stakeKeyHash)}</dd>
          </div>
        )}
        {d.status !== "open" && (
          <div>
            <dt>Repaid, not yet collected</dt>
            <dd>
              {formatAmount(collected > 0n ? collected : 0n)} {asset}
            </dd>
          </div>
        )}
      </dl>

      <section className="covenant">
        <h2>What the wallet may do</h2>
        <p>
          While the loan is being repaid, money leaves the wallet only to the payees below or to the
          facility itself. Paying a payee keeps the next instalment in the wallet and stops once an
          instalment is due; repaying the facility from the wallet is always allowed. Only ADA and the
          loan asset can be deposited into it.
        </p>
        <ul className="payees">
          {d.payees.map((p) => (
            <li key={p.hash}>
              <span>{credentialLabel(p, me?.keyHash)}</span>
              <code>{p.hash}</code>
              {p.kind === "key" && p.hash === d.borrower.hash && <strong> is the borrower</strong>}
            </li>
          ))}
        </ul>
      </section>

      <section className="actions" aria-label="Actions">
        <h2>{me ? "What you can do" : "Connect a wallet to act on this facility"}</h2>

        {d.status === "open" && !isBorrower && (
          <FundAction f={f} client={client} me={me} checks={checks} params={params} run={run} asset={asset} />
        )}
        {d.status === "open" && isBorrower && (
          <Action
            label="Cancel the facility"
            note="Closes the wallet and burns the facility token. Possible only before it is funded."
            onClick={() => run("Cancel", () => client.cancel(f))}
          />
        )}

        {d.status === "active" && isBorrower && (
          <>
            <PayForm f={f} client={client} run={run} asset={asset} holds={walletHolds} />
            <Action
              label={`Repay ${formatAmount(d.installment)} ${asset} from the wallet`}
              note={
                lastInstallment
                  ? "This is the last instalment."
                  : `The wallet must still hold the next instalment afterwards, so it needs ${formatAmount(repayFromWalletNeeds)} ${asset}.`
              }
              disabled={walletHolds === null || walletHolds < repayFromWalletNeeds}
              onClick={() => run("Repay", () => client.repay(f, "wallet"))}
            />
            <Action
              label={`Repay ${formatAmount(d.installment)} ${asset} from your own funds`}
              onClick={() => run("Repay", () => client.repay(f, "payer"))}
            />
          </>
        )}

        {(isLender && (d.status === "active" || d.status === "repaid" || d.status === "defaulted") && !d.walletClosed && collected > 0n) && (
          <Action
            label={`Collect ${formatAmount(collected)} ${asset} repaid so far`}
            onClick={() => run("Collect", () => client.claim(f))}
          />
        )}

        {d.status === "active" && me && !isBorrower && defaultAfter !== null && (
          <Action
            label="Mark as defaulted"
            note={
              now > defaultAfter
                ? "An instalment is past due and its grace period is over. Anyone may record the default."
                : `Possible after ${formatTime(defaultAfter)} if instalment ${d.paid + 1n} is not paid by then.`
            }
            disabled={now <= defaultAfter}
            onClick={() => run("Mark default", () => client.markDefault(f))}
          />
        )}

        {d.status === "defaulted" && !d.walletClosed && me && (
          <Action
            label="Foreclose the wallet"
            note="Moves what is owed (up to the wallet's balance) to the facility for the lender and returns the rest to the borrower. Anyone may do this."
            onClick={() => foreclose(client, f, run)}
          />
        )}

        {d.status === "repaid" && !d.walletClosed && isBorrower && (
          <Action
            label="Release the wallet"
            note="The loan is repaid: close the covenant wallet and keep what is left in it."
            onClick={() => run("Release", () => client.release(f))}
          />
        )}

        {d.walletClosed && isLender && (
          <Action
            label="Collect everything and close the facility"
            onClick={() => run("Finish", () => client.finish(f))}
          />
        )}
      </section>

      <p className="ids">
        Facility {f.id}
      </p>
    </article>
  );
}

function stateLine(d: Facility["datum"], now: number): string {
  if (d.walletClosed) return d.status === "repaid" ? "Repaid and settled." : "Defaulted and foreclosed.";
  if (d.status === "open") return "Waiting for a lender.";
  if (d.status === "repaid") return "Repaid in full.";
  if (d.status === "defaulted") return "In default: the wallet is frozen until it is foreclosed.";
  const due = Number(d.fundedAt + (d.paid + 1n) * d.intervalMs);
  const when = formatTime(due);
  if (now > due + Number(d.graceMs)) return `Instalment ${d.paid + 1n} is overdue and out of grace.`;
  if (now > due) return `Instalment ${d.paid + 1n} is overdue (in grace).`;
  return `Next instalment due ${when}.`;
}

function Action(props: {
  label: string;
  note?: string;
  disabled?: boolean;
  primary?: boolean;
  onClick: () => void;
}) {
  return (
    <div className="action">
      <button className={props.primary ? "primary" : "secondary"} disabled={props.disabled} onClick={props.onClick}>
        {props.label}
      </button>
      {props.note && <p>{props.note}</p>}
    </div>
  );
}

function FundAction(props: {
  f: Facility;
  client: Bollard;
  me: Me | null;
  checks: Check[] | null;
  params: ProtocolParams | null;
  run: Run;
  asset: string;
}) {
  const { f, checks, params } = props;
  const d = f.datum;
  const fee = params ? originationFee(d, params.feeBps) : null;
  // The treasury's share travels in its own output, which needs at least
  // 1.5 ADA: for a token loan the lender adds that, for a small ADA fee the
  // lender tops it up.
  const isAda = loanUnit(d) === "lovelace";
  const treasuryAda = fee === null ? null : isAda ? (fee > TOKEN_OUTPUT_LOVELACE ? fee : TOKEN_OUTPUT_LOVELACE) : TOKEN_OUTPUT_LOVELACE;
  const extra = fee === null || treasuryAda === null ? null : isAda ? treasuryAda - fee : treasuryAda;
  const ok = !!checks && checks.length > 0 && checks.every((c) => c.ok);
  const fixedLender = d.lender && props.me && !(d.lender.kind === "key" && d.lender.hash === props.me.keyHash);
  return (
    <div className="fund">
      <h3>Checks before funding</h3>
      <p>
        The validators cannot see whether the wallet in this facility is really its covenant wallet, so
        your browser rebuilds it from the facility&apos;s public data and compares.
      </p>
      {checks === null ? (
        <p className="quiet">Checking…</p>
      ) : (
        <ul className="checks">
          {checks.map((c) => (
            <li key={c.name} className={c.ok ? "pass" : "fail"}>
              <strong>{c.ok ? "Passed" : "Failed"}: {c.name}</strong>
              <span>{c.detail}</span>
            </li>
          ))}
        </ul>
      )}
      <Action
        primary
        label={`Fund ${formatAmount(d.principal)} ${props.asset}`}
        note={
          fixedLender
            ? "This facility names a different lender."
            : fee !== null
              ? `The wallet receives ${formatAmount(d.principal - fee)} ${props.asset}; ${formatAmount(fee)} goes to the protocol treasury` +
                (extra && extra > 0n ? `, with ${formatAmount(extra)} ADA more so its output holds the minimum.` : ".") +
                " You also pay the network fee."
              : undefined
        }
        disabled={!props.me || !ok || !!fixedLender || params?.paused}
        onClick={() => props.run("Fund", () => props.client.fund(f))}
      />
    </div>
  );
}

function PayForm(props: { f: Facility; client: Bollard; run: Run; asset: string; holds: bigint | null }) {
  const [address, setAddress] = useState("");
  const [amount, setAmount] = useState("");
  const [error, setError] = useState<string | null>(null);
  const d = props.f.datum;
  const max = props.holds !== null ? props.holds - d.installment : null;
  return (
    <form
      className="pay"
      onSubmit={async (e) => {
        e.preventDefault();
        setError(null);
        let value: bigint;
        try {
          value = parseAmount(amount);
        } catch (err) {
          setError((err as Error).message);
          return;
        }
        const tx = await props.run("Pay supplier", () =>
          props.client.spend(props.f, [{ address: address.trim(), amount: value }]),
        );
        if (tx) setAmount("");
      }}
    >
      <h3>Pay a supplier from the wallet</h3>
      <label className="field">
        <span>Payee address</span>
        <input value={address} onChange={(e) => setAddress(e.target.value)} spellCheck={false} placeholder="addr_test1…" required />
      </label>
      <label className="field">
        <span>Amount ({props.asset})</span>
        <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" required />
      </label>
      {max !== null && (
        <p className="quiet">
          Up to {formatAmount(max > 0n ? max : 0n)} {props.asset}: the wallet keeps {formatAmount(d.installment)} for the
          next instalment.
        </p>
      )}
      {error && <p className="error">{error}</p>}
      <button className="secondary" type="submit">Pay supplier</button>
    </form>
  );
}

/**
 * Foreclose. If the transaction is too large with the wallet's scripts
 * inline, they are published as reference scripts at the caller's address
 * first (a second transaction; the ADA stays theirs).
 */
async function foreclose(client: Bollard, f: Facility, run: Run): Promise<void> {
  let refs: WalletScriptRefs | undefined;
  const first = await run("Foreclose", async (relabel) => {
    try {
      return await client.foreclose(f);
    } catch (e) {
      if (!tooLarge(e)) throw e;
      relabel("Foreclose, step 1 of 2: publish the wallet's scripts");
      const published = await client.publishWalletScripts(f);
      refs = published.refs;
      return published.built;
    }
  });
  const scripts = refs;
  if (first && scripts) await run("Foreclose, step 2 of 2", () => client.foreclose(f, scripts));
}
