import type { Facility } from "bollard-off-chain";
import type { Me } from "./App";
import { assetLabel, formatAmount, shortHash } from "./chain";

const STATUS: Record<Facility["datum"]["status"], string> = {
  open: "Seeking a lender",
  active: "Repaying",
  repaid: "Repaid",
  defaulted: "In default",
};

export function FacilityList(props: {
  facilities: Facility[] | null;
  me: Me | null;
  selected: string | null;
  onSelect: (id: string | "new") => void;
  error: string | null;
}) {
  const { facilities, me } = props;
  return (
    <nav aria-label="Facilities">
      <div className="rail-head">
        <h2>Facilities</h2>
        <button className="secondary" onClick={() => props.onSelect("new")} aria-pressed={props.selected === "new"}>
          Open a facility
        </button>
      </div>
      {props.error && <p className="error">Could not load facilities: {props.error}</p>}
      {facilities === null && !props.error && <p className="quiet">Loading…</p>}
      {facilities?.length === 0 && <p className="quiet">None yet.</p>}
      <ul className="facilities">
        {facilities?.map((f) => {
          const d = f.datum;
          // Anyone can open a facility naming you as lender; it is yours only
          // once you fund it.
          const mine =
            me && ((d.borrower.kind === "key" && d.borrower.hash === me.keyHash) ||
              (d.status !== "open" && d.lender?.kind === "key" && d.lender.hash === me.keyHash));
          return (
            <li key={f.id}>
              <button
                className={`row status-${d.status}${d.walletClosed ? " closed" : ""}`}
                aria-current={props.selected === f.id}
                onClick={() => props.onSelect(f.id)}
              >
                <span className="row-amount">
                  {formatAmount(d.principal)} <small>{assetLabel(d)}</small>
                </span>
                <span className="row-status">
                  {d.walletClosed ? (d.status === "repaid" ? "Settled" : "Foreclosed") : STATUS[d.status]}
                  {d.status === "active" && `, ${d.paid} of ${d.installments} paid`}
                </span>
                <span className="row-id">
                  {shortHash(f.id, 4)}
                  {mine && <em> yours</em>}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
