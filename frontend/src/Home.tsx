// The overview: what Bollard is, what the chain enforces, and the live
// facilities on this network.

import type { Facility, ProtocolParams } from "bollard-off-chain";
import { assetLabel, formatAmount, NETWORK, shortHash } from "./chain";

const STATUS: Record<Facility["datum"]["status"], string> = {
  open: "Seeking a lender",
  active: "Repaying",
  repaid: "Repaid",
  defaulted: "In default",
};

export function Home(props: {
  facilities: Facility[] | null;
  params: ProtocolParams | null;
  ready: boolean;
  onOpen: () => void;
  onBrowse: () => void;
  onSelect: (id: string) => void;
}) {
  const fee = props.params ? props.params.feeBps / 100 : null;
  return (
    <main className="home">
      <section className="hero">
        <div className="streaks" aria-hidden="true" />
        <div className="hero-copy">
          <span className="badge">
            <i aria-hidden="true" />
            Covenant credit on Cardano {NETWORK}
          </span>
          <h1>
            <span className="thin">Loans that can only be spent</span>
            <span className="heavy">on what they were for.</span>
          </h1>
          <p className="hero-lede">
            The loan goes into a smart wallet the borrower runs but can&apos;t empty. It pays only the
            suppliers named in the loan, keeps the next instalment in reserve, and can only repay
            once an instalment is due.
          </p>
          <div className="hero-cta">
            <button className="primary glow large" onClick={props.onOpen}>Open a facility</button>
            <button className="ghost large" onClick={props.onBrowse}>Browse facilities</button>
          </div>
          <dl className="hero-stats">
            <div>
              <dt>Collateral</dt>
              <dd>None</dd>
            </div>
            <div>
              <dt>Protocol fee</dt>
              <dd>{fee !== null ? `${fee}%` : "≤ 2%"}</dd>
            </div>
            <div>
              <dt>Chain cost per loan</dt>
              <dd>≈ 9 ADA</dd>
            </div>
          </dl>
        </div>
        <WalletMock />
      </section>

      <section className="rules-section" aria-labelledby="rules-title">
        <h2 id="rules-title">
          <span className="thin">Four rules, checked</span> <span className="heavy">on every payment.</span>
        </h2>
        <ul className="rule-cards">
          <Rule glyph="payee" title="Use of proceeds">
            Loan money leaves the wallet only to the suppliers both sides named, or back to the loan.
            Sending it to yourself as change is caught too.
          </Rule>
          <Rule glyph="reserve" title="Repayment reserve">
            Every payment to a supplier must leave the next instalment in the wallet. Repaying the
            loan never needs it.
          </Rule>
          <Rule glyph="clock" title="Repayment first">
            Once an instalment is due, the wallet can only repay, one instalment at a time, so a
            borrower who falls behind can still catch up.
          </Rule>
          <Rule glyph="lock" title="Default and foreclosure" tone="breach">
            After the grace period anyone can record the default. The lender gets what is owed, the
            borrower keeps the rest.
          </Rule>
        </ul>
      </section>

      <section className="live" aria-labelledby="live-title">
        <div className="live-head">
          <h2 id="live-title">
            <span className="thin">Live on</span> <span className="heavy">{NETWORK}</span>
          </h2>
          <button className="ghost" onClick={props.onBrowse}>All facilities</button>
        </div>
        {!props.ready ? (
          <p className="quiet">Add a provider key in Facilities to load what is on chain.</p>
        ) : props.facilities === null ? (
          <p className="quiet">Loading facilities…</p>
        ) : props.facilities.length === 0 ? (
          <p className="quiet">No facilities yet.</p>
        ) : (
          <ul className="live-cards">
            {props.facilities.slice(0, 6).map((f) => (
              <li key={f.id}>
                <button className={`live-card status-${f.datum.status}`} onClick={() => props.onSelect(f.id)}>
                  <span className={`chip chip-${f.datum.status}`}>
                    {f.datum.walletClosed ? (f.datum.status === "repaid" ? "Settled" : "Foreclosed") : STATUS[f.datum.status]}
                  </span>
                  <span className="live-amount">
                    {formatAmount(f.datum.principal)} <small>{assetLabel(f.datum)}</small>
                  </span>
                  <Progress paid={f.datum.paid} of={f.datum.installments} />
                  <span className="live-id">{shortHash(f.id, 5)}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <footer className="home-foot">
        <span>Bollard is built on IOG&apos;s contracts-library. Testnet only, not audited.</span>
        <a href="https://github.com/kunal-drall/bollard-cardano" target="_blank" rel="noreferrer">Source on GitHub ↗</a>
      </footer>
    </main>
  );
}

function Rule(props: { glyph: Glyph; title: string; tone?: "breach"; children: React.ReactNode }) {
  return (
    <li className={`rule-card${props.tone ? ` ${props.tone}` : ""}`}>
      <span className="glyph" aria-hidden="true">
        <GlyphIcon name={props.glyph} />
      </span>
      <h3>{props.title}</h3>
      <p>{props.children}</p>
    </li>
  );
}

type Glyph = "payee" | "reserve" | "clock" | "lock";

function GlyphIcon({ name }: { name: Glyph }) {
  const common = { width: 22, height: 22, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  switch (name) {
    case "payee":
      return (
        <svg {...common}>
          <path d="M4 12h11" />
          <path d="M11 7l5 5-5 5" />
          <rect x="17" y="5" width="3" height="14" rx="1.5" />
        </svg>
      );
    case "reserve":
      return (
        <svg {...common}>
          <rect x="4" y="6" width="16" height="12" rx="3" />
          <path d="M4 14h16" />
          <path d="M8 10h3" />
        </svg>
      );
    case "clock":
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="8" />
          <path d="M12 7v5l3 2" />
        </svg>
      );
    case "lock":
      return (
        <svg {...common}>
          <rect x="5" y="11" width="14" height="9" rx="2" />
          <path d="M8 11V8a4 4 0 0 1 8 0v3" />
        </svg>
      );
  }
}

/** An illustration of a covenant wallet mid-loan. */
function WalletMock() {
  return (
    <div className="mock" aria-hidden="true">
      <div className="device">
        <div className="device-top">
          <span className="device-title">Covenant wallet</span>
          <span className="chip chip-active">Repaying</span>
        </div>
        <div className="device-balance">
          <small>Balance</small>
          <strong>445.00</strong>
          <span>tUSD</span>
        </div>
        <div className="device-reserve">
          <span>Held for instalment 2</span>
          <b>350.00</b>
        </div>
        <ul className="device-rows">
          <li>
            <span>Loan received</span>
            <b className="in">+995.00</b>
          </li>
          <li>
            <span>Paid Acme Supplies</span>
            <b>−200.00</b>
          </li>
          <li>
            <span>Instalment 1 repaid</span>
            <b>−350.00</b>
          </li>
          <li className="blocked">
            <span>Pay own address</span>
            <b>Blocked</b>
          </li>
        </ul>
        <svg className="device-road" viewBox="0 0 300 48">
          <rect x="0" y="30" width="300" height="8" rx="2" className="mock-road" />
          <line x1="6" x2="294" y1="34" y2="34" className="mock-marking" />
          <rect x="66" y="8" width="10" height="22" rx="5" className="mock-paid" />
          <rect x="146" y="8" width="10" height="22" rx="5" className="mock-next" />
          <rect x="146" y="14" width="10" height="4" className="mock-band" />
          <rect x="226" y="8" width="10" height="22" rx="5" className="mock-future" />
          <line x1="116" x2="116" y1="2" y2="42" className="mock-now" />
        </svg>
      </div>
      <div className="float float-a">
        <b>Covenant</b>
        <span>payee not approved</span>
      </div>
      <div className="float float-b">
        <b>Instalment 1</b>
        <span>repaid on time</span>
      </div>
    </div>
  );
}

/** One mark per instalment, or a single bar once there are too many to draw. */
function Progress({ paid, of }: { paid: bigint; of: bigint }) {
  const label = `${paid} of ${of} instalments paid`;
  if (of > 24n) {
    const pct = Number((paid * 100n) / of);
    return (
      <span className="progress" aria-label={label}>
        <i className="paid" style={{ flex: `0 0 ${pct}%` }} />
        <i />
      </span>
    );
  }
  return (
    <span className="progress" aria-label={label}>
      {Array.from({ length: Number(of) }, (_, k) => (
        <i key={k} className={k < Number(paid) ? "paid" : ""} />
      ))}
    </span>
  );
}
