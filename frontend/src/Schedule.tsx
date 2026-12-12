// The repayment schedule drawn as posts along a road: one bollard per
// instalment, filled when paid, banded amber when it is the next one due, red
// when it was missed. The hatched stretch after the next due date is the
// grace period; the amber line is now.

import type { FacilityDatum } from "bollard-off-chain";
import { formatAmount } from "./chain";

const W = 720;
const H = 132;
const ROAD_Y = 84;
const PAD = 28;

type Props = { d: FacilityDatum; now: number; asset: string };

/** Beyond this many instalments the posts would merge; a sentence says it instead. */
const MAX_POSTS = 48;

export function Schedule({ d, now, asset }: Props) {
  const n = Number(d.installments);
  if (n > MAX_POSTS) {
    const next = Number(d.paid) + 1;
    return (
      <figure className="schedule">
        <figcaption>
          {describe(d, n, next)}: {n} instalments of {formatAmount(d.installment)} {asset}, one every{" "}
          {formatOffset(Number(d.intervalMs))}
          {d.status !== "open" && `, ${Number(d.paid)} paid`}.
        </figcaption>
      </figure>
    );
  }
  const started = d.status !== "open";
  const t0 = started ? Number(d.fundedAt) : 0;
  const due = (k: number) => t0 + k * Number(d.intervalMs);
  const tEnd = due(n) + Number(d.graceMs);
  const x = (t: number) => PAD + ((t - t0) / (tEnd - t0)) * (W - 2 * PAD);
  const next = Number(d.paid) + 1;
  const missed = d.status === "defaulted";
  const showGrace = (d.status === "active" || missed) && next <= n;

  const date = (t: number) =>
    started
      ? new Date(t).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
      : `+${formatOffset(t - t0)}`;

  return (
    <figure className="schedule">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={describe(d, n, next)}>
        <defs>
          <pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="6" className="hatch-line" />
          </pattern>
        </defs>
        {/* the road */}
        <rect x={PAD - 12} y={ROAD_Y} width={W - 2 * PAD + 24} height={10} rx={2} className="road" />
        <line x1={PAD - 6} x2={W - PAD + 6} y1={ROAD_Y + 5} y2={ROAD_Y + 5} className="road-marking" />
        {/* funding point */}
        <circle cx={x(t0)} cy={ROAD_Y + 5} r={4} className="start" />
        <text x={x(t0)} y={ROAD_Y + 30} className="tick" textAnchor="start">
          {started ? "funded" : "on funding"}
        </text>
        {showGrace && (
          <rect
            x={x(due(next))}
            y={ROAD_Y - 46}
            width={Math.max(2, x(due(next) + Number(d.graceMs)) - x(due(next)))}
            height={46}
            fill="url(#hatch)"
            className="grace"
          />
        )}
        {Array.from({ length: n }, (_, i) => {
          const k = i + 1;
          const cx = x(due(k));
          const state =
            k <= Number(d.paid) ? "paid" : k === next && missed ? "missed" : k === next && started ? "next" : "future";
          return (
            <g key={k} className={`post post-${state}`}>
              <rect x={cx - 7} y={ROAD_Y - 40} width={14} height={40} rx={7} className="post-body" />
              <rect x={cx - 7} y={ROAD_Y - 30} width={14} height={6} className="post-band" />
              <text x={cx} y={ROAD_Y + 30} textAnchor="middle" className="tick">
                {date(due(k))}
              </text>
              <text x={cx} y={ROAD_Y - 48} textAnchor="middle" className="post-label">
                {formatAmount(d.installment)}
              </text>
            </g>
          );
        })}
        {started && d.status === "active" && now >= t0 && (
          <g className="now">
            <line x1={x(Math.min(now, tEnd))} x2={x(Math.min(now, tEnd))} y1={14} y2={ROAD_Y + 12} />
            <text x={x(Math.min(now, tEnd)) + 4} y={22}>now</text>
          </g>
        )}
      </svg>
      <figcaption>
        {started
          ? `${Number(d.paid)} of ${n} instalments of ${formatAmount(d.installment)} ${asset} paid`
          : `${n} instalments of ${formatAmount(d.installment)} ${asset}, the first due one interval after funding`}
        {showGrace && (missed ? "; the grace period ran out" : "; the hatched stretch is the grace period")}
      </figcaption>
    </figure>
  );
}

function formatOffset(ms: number): string {
  const s = ms / 1000;
  if (s >= 86_400) return `${Math.round(s / 86_400)}d`;
  if (s >= 3_600) return `${Math.round(s / 3_600)}h`;
  if (s >= 60) return `${Math.round(s / 60)}m`;
  return `${Math.round(s)}s`;
}

function describe(d: FacilityDatum, n: number, next: number): string {
  if (d.status === "open") return `Proposed schedule: ${n} instalments, starting when funded`;
  if (d.status === "repaid") return `All ${n} instalments paid`;
  if (d.status === "defaulted") return `Instalment ${next} of ${n} was missed`;
  return `Instalment ${next} of ${n} is next`;
}
