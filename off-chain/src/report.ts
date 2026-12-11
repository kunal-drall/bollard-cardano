// Rewrite the README's deployment section from the committed public records,
// deployments/<network>.json and deployments/<network>-demo.json:
//
//   just report [network]   (run by `just deploy`; needs no keys)

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { type Deployment, deploymentPath, loadEnv, REPO_ROOT } from "./node.js";

type Step = { txs: Record<string, string>; facility?: string; note?: string };
type DemoRecord = { network: string; walletConfig?: string; steps: Record<string, Step> };

const TX_LABELS: Record<string, string> = {
  transfer: "transfer",
  launch: "launch",
  seed: "set aside seed",
  prepare: "prepare",
  open: "open",
  fund: "fund",
  spend: "pay supplier",
  repay: "repay",
  repay1: "repay 1",
  repay2: "repay 2",
  claim: "collect",
  release: "release",
  finish: "finish",
  markDefault: "mark default",
  foreclose: "foreclose",
};

/** What each demo step leaves on chain, in words. */
const OUTCOMES: Record<string, string> = {
  "active facility: open, fund, pay supplier, repay":
    "1,000 tUSD in 3 instalments. Funded, paid a supplier 200 tUSD, repaid instalment 1 from the wallet, lender collected. A 10 tUSD payment from the wallet to the borrower was rejected by the covenant.",
  "settled facility: open, fund, pay, repay all, release, finish":
    "300 tUSD in 2 instalments. Funded, paid a supplier, repaid in full from the borrower's own funds, wallet released, lender finished.",
  "defaulted facility: open, fund, pay, miss, mark default, foreclose":
    "400 tUSD in 2 four-minute instalments. Funded, paid a supplier, missed instalment 1; the supplier (any third party) marked the default and foreclosed.",
  "open facility in tUSD, seeking a lender": "2,500 tUSD in 5 monthly instalments, waiting for a lender.",
  "open facility in ADA, seeking a lender": "50 test ADA in 2 instalments, waiting for a lender. Anyone can fund it from the app.",
};

export function deploymentSection(d: Deployment, demo: DemoRecord | null): string {
  const net = d.network;
  const base = `https://${net}.cardanoscan.io`;
  const tx = (hash: string, label = `\`${hash.slice(0, 10)}…\``) => `[${label}](${base}/transaction/${hash})`;
  const code = (s: string) => `\`${s}\``;
  const txs = d.txs ?? {};
  const rows: [string, string][] = [];
  if (d.scripts) {
    rows.push(["Protocol settings policy (`settings_typed`)", code(d.scripts.protocolPolicy)]);
    rows.push(["Facility validator hash and beacon policy", code(d.scripts.facilityHash)]);
    rows.push(["Facility address", `[${code(d.scripts.facilityAddress)}](${base}/address/${d.scripts.facilityAddress})`]);
  }
  if (d.facilityRef) {
    rows.push(["Facility reference script", tx(d.facilityRef.txHash, code(`${d.facilityRef.txHash}#${d.facilityRef.outputIndex}`))]);
  }
  rows.push(["Protocol settings seed UTxO", code(`${d.protocol.seedUtxo.txHash}#${d.protocol.seedUtxo.outputIndex}`)]);
  if (d.testToken) {
    rows.push([`Test stablecoin ${code(d.testToken.ticker)} policy`, `[${code(d.testToken.policyId)}](${base}/tokenPolicy/${d.testToken.policyId})`]);
  }
  const launched = [
    txs.protocolLaunch && `protocol launch ${tx(txs.protocolLaunch)}`,
    txs.facilityScript && `facility script ${tx(txs.facilityScript)}`,
    txs.testTokenMint && `tUSD mint ${tx(txs.testTokenMint)}`,
  ].filter(Boolean);

  const out = [
    `## Deployment (${net})`,
    "",
    `\`deployments/${net}.json\` records the deployed instance; the client, CLI and`,
    "app all read it. `just deploy` produced it and this section.",
    "",
    "| Item | Value |",
    "| --- | --- |",
    ...rows.map(([k, v]) => `| ${k} | ${v} |`),
    "",
  ];
  if (launched.length) out.push(`Deployment transactions: ${launched.join(", ")}.`, "");
  out.push(
    "The smart wallet, covenant and wallet admin are parameterised per facility, so",
    "each facility has its own addresses; `just show <id>` prints them.",
    "",
  );
  const facilities = Object.entries(demo?.steps ?? {}).filter(([, s]) => s.facility);
  if (facilities.length) {
    out.push(
      "### Demo facilities",
      "",
      "`just demo` left one facility in each state, signed by three throwaway demo",
      "wallets (borrower, lender, supplier). Every transaction is on the explorer.",
      "",
      "| Facility | What happened | Transactions |",
      "| --- | --- | --- |",
    );
    for (const [name, s] of facilities) {
      const links = Object.entries(s.txs).map(([k, h]) => tx(h, TX_LABELS[k] ?? k));
      out.push(`| ${code(`${s.facility!.slice(0, 12)}…`)} | ${OUTCOMES[name] ?? name} | ${links.join(", ")} |`);
    }
    out.push("");
  }
  return out.join("\n");
}

/** Replace the README's `## Deployment (…)` section, up to the next `## ` heading. */
export function replaceSection(readme: string, section: string): string {
  const start = readme.search(/^## Deployment \(/m);
  if (start < 0) throw new Error("README has no '## Deployment (…)' section");
  const rest = readme.slice(start + 1);
  const next = rest.search(/^## /m);
  const end = next < 0 ? readme.length : start + 1 + next;
  return `${readme.slice(0, start)}${section}\n${readme.slice(end)}`;
}

function main() {
  const loaded = loadEnv();
  const network =
    process.argv[2] ?? (loaded.ok ? basename(deploymentPath(loaded.env), ".json") : "preprod");
  const dPath = resolve(REPO_ROOT, "deployments", `${network}.json`);
  if (!existsSync(dPath)) throw new Error(`No ${dPath}. Run \`just deploy\` first.`);
  const d = JSON.parse(readFileSync(dPath, "utf8")) as Deployment;
  const demoPath = resolve(REPO_ROOT, "deployments", `${network}-demo.json`);
  const demo = existsSync(demoPath) ? (JSON.parse(readFileSync(demoPath, "utf8")) as DemoRecord) : null;
  const section = deploymentSection(d, demo);
  if (network === "devnet") {
    // A throwaway devnet is not worth recording in the README.
    console.log(section);
    return;
  }
  const readmePath = resolve(REPO_ROOT, "README.md");
  writeFileSync(readmePath, replaceSection(readFileSync(readmePath, "utf8"), section));
  console.log(`Updated the deployment section of ${readmePath}`);
}

if (process.argv[1]?.endsWith("report.ts")) main();
