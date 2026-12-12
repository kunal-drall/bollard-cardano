// Bollard command line: one command per protocol action. Every command signs
// with the wallet in MNEMONIC and submits through the configured provider
// (see .env.example). Run `npx tsx src/cli.ts help` for the list.

import type { BuiltTx } from "@meshsdk/core";
import { type Bollard, type Facility, type FacilityTerms, tooLarge } from "./bollard.js";
import { type Credential, dueAt, loanUnit, outstanding } from "./codec.js";
import { getBundledCode, hasBundledBlueprint } from "./contract.js";
import {
  type BollardEnv,
  createBollardFromEnv,
  createWalletFromEnv,
  type Deployment,
  demoRecordPath,
  deploymentPath,
  loadDeployment,
  loadEnv,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
  walletConfigPath,
} from "./node.js";
import { facilityScript, paymentCredential, scriptAddress, scriptHash } from "./scripts.js";
import {
  launchProtocol,
  launchWalletConfig,
  ProtocolSettings,
  protocolRefFor,
  type SettingsDeployment,
} from "./settings.js";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const TEST_TOKEN_NAME = Buffer.from("tUSD").toString("hex");

function fail(message: string): never {
  console.error(`✗ ${message}`);
  process.exit(1);
}

function requireEnv(): BollardEnv {
  const result = loadEnv();
  if (!result.ok) {
    fail(`Missing configuration (see off-chain/.env.example): ${result.missing.join(", ")}`);
  }
  return result.env;
}

function requireDeployment(env: BollardEnv): Deployment {
  const d = loadDeployment(deploymentPath(env));
  if (!d) fail(`No deployment at ${deploymentPath(env)}. Run \`just protocol-init\` first.`);
  return d;
}

async function send(
  built: BuiltTx,
  provider: Parameters<typeof waitForTx>[0],
  label: string,
): Promise<string> {
  await built.sign();
  await built.submit();
  console.log(`→ ${label}: ${built.txHash}`);
  await waitForTx(provider, built.txHash);
  console.log("  confirmed");
  return built.txHash;
}

function credentialOf(address: string): Credential {
  try {
    return paymentCredential(address);
  } catch (e) {
    fail((e as Error).message);
  }
}

const fmt = (n: bigint, unit: string) => (unit === "lovelace" ? `${Number(n) / 1e6} ADA` : `${n}`);

function describe(f: Facility): string {
  const d = f.datum;
  const unit = loanUnit(d);
  const lines = [
    `facility ${f.id}`,
    `  status        ${d.status}${d.walletClosed ? " (wallet closed)" : ""}`,
    `  principal     ${fmt(d.principal, unit)}  (${unit === "lovelace" ? "ADA" : unit})`,
    `  repayments    ${d.paid}/${d.installments} × ${fmt(d.installment, unit)} every ${Number(d.intervalMs) / 1000}s, grace ${Number(d.graceMs) / 1000}s`,
    `  borrower      ${d.borrower.kind}:${d.borrower.hash}`,
    `  lender        ${d.lender ? `${d.lender.kind}:${d.lender.hash}` : "(open to any lender)"}`,
    `  wallet        ${f.scripts.walletAddress}`,
    `  staking       ${d.walletStake ? `stake key ${d.walletStake} earns the wallet's rewards` : "wallet not staked"}`,
    `  payees        ${d.payees.map((p) => `${p.kind}:${p.hash}`).join(", ")}`,
  ];
  if (d.status === "active") {
    lines.push(`  next due      ${new Date(Number(dueAt(d, d.paid + 1n))).toISOString()}`);
    lines.push(`  outstanding   ${fmt(outstanding(d), unit)}`);
  }
  return lines.join("\n");
}

async function client(env: BollardEnv) {
  return createBollardFromEnv(env, requireDeployment(env));
}

async function facilityArg(bollard: Bollard, id: string | undefined): Promise<Facility> {
  if (!id) fail("Give the facility id (see `just list`).");
  const matches = (await bollard.listFacilities()).filter((f) => f.id.startsWith(id));
  if (matches.length !== 1) fail(matches.length ? `Ambiguous id ${id}` : `No facility ${id}`);
  return matches[0]!;
}

// ------------------------------------------------------------- commands

async function status() {
  if (!hasBundledBlueprint()) {
    fail("No blueprint bundled. Build the on-chain component first: just build");
  }
  const result = loadEnv();
  if (!result.ok) {
    console.log("Set the following to submit transactions (see off-chain/.env.example):");
    for (const key of result.missing) console.log(`  - ${key}`);
    return;
  }
  const env = result.env;
  const deployment = loadDeployment(deploymentPath(env));
  if (!deployment) {
    console.log(`No deployment for this network yet (${deploymentPath(env)}).`);
    console.log("Launch the protocol settings with:  just protocol-init");
    return;
  }
  const { bollard } = await client(env);
  const me = await bollard.me();
  const { params } = await bollard.protocolState();
  console.log(`network         ${env.provider.kind === "yaci" ? "devnet" : env.network}`);
  console.log(`you             ${me.address}`);
  console.log(`facility script ${bollard.facilityHash}`);
  console.log(`facility addr   ${bollard.facilityAddress}`);
  console.log(`protocol        paused=${params.paused} fee=${params.feeBps}bps minGrace=${params.minGraceMs}ms`);
  console.log(`treasury        ${params.treasury}`);
  if (deployment.testToken) {
    console.log(`test token      ${deployment.testToken.policyId}.${deployment.testToken.name} (${deployment.testToken.ticker})`);
  }
  const facilities = await bollard.listFacilities();
  console.log(`facilities      ${facilities.length}`);
}

async function protocolInit(args: string[]) {
  const env = requireEnv();
  const path = deploymentPath(env);
  if (existsSync(path) && !args.includes("--force")) {
    fail(`${path} exists. Pass --force to launch a new protocol instance.`);
  }
  const feeBps = Number(args[0] ?? 50);
  const minGraceMs = Number(args[1] ?? 60_000);
  const applyDelay = Number(args[2] ?? 0);
  const { wallet, provider } = await createWalletFromEnv(env);
  const network = await resolveNetwork(env, provider);
  const treasury = await wallet.getChangeAddress();
  await topupOnDevnet(provider, treasury, "10000");
  const { built, deployment } = await launchProtocol({
    provider,
    wallet,
    network,
    applyDelay,
    params: { paused: false, feeBps, treasury, minGraceMs },
  });
  const launchTx = await send(built, provider, "protocol settings launched");
  const ref = protocolRefFor(deployment, env.networkId);
  const facility = facilityScript(getBundledCode(), ref);
  const record: Deployment = {
    network: env.provider.kind === "yaci" ? "devnet" : env.network,
    protocol: deployment,
    scripts: {
      protocolPolicy: ref.policyId,
      facilityHash: scriptHash(facility),
      facilityAddress: scriptAddress(facility, env.networkId),
    },
    txs: { protocolLaunch: launchTx },
  };
  saveDeployment(record, path);
  await publishFacility(env, record);
}

/** Publish the facility script as a reference script and record it. */
async function publishFacility(env: BollardEnv, record: Deployment) {
  const { bollard, provider } = await createBollardFromEnv(env, record);
  const published = await bollard.publishFacilityScript();
  const tx = await send(published.built, provider, "facility script published as a reference script");
  record.facilityRef = published.ref;
  record.txs = { ...record.txs, facilityScript: tx };
  saveDeployment(record, deploymentPath(env));
  console.log(`Saved ${deploymentPath(env)}`);
}

const ADA = 1_000_000n;

/**
 * The on-chain part of `just deploy`, resumable: checks the operator holds
 * enough test ADA, then launches the protocol, publishes the facility script
 * and mints tUSD, skipping whatever an earlier run finished.
 */
async function deploy() {
  const env = requireEnv();
  const path = deploymentPath(env);
  const existing = loadDeployment(path);
  const demo = existsSync(demoRecordPath(env))
    ? (JSON.parse(readFileSync(demoRecordPath(env), "utf8")) as { steps?: Record<string, unknown> })
    : null;
  const needed =
    (existing?.facilityRef && existing.testToken ? 0n : 60n * ADA) +
    (demo?.steps?.["fund demo wallets"] ? 0n : 700n * ADA);
  if (env.provider.kind !== "yaci" && needed > 0n) {
    const { wallet, provider } = await createWalletFromEnv(env);
    const address = await wallet.getChangeAddress();
    const utxos = await provider.fetchAddressUTxOs(address);
    const held = utxos.reduce(
      (n, u) => n + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
      0n,
    );
    if (held < needed) {
      fail(
        `The operator wallet holds ${held / ADA} test ADA and the deployment needs about ${needed / ADA}.\n` +
          `Send test ADA to ${address}\n` +
          "from the faucet: https://docs.cardano.org/cardano-testnets/tools/faucet",
      );
    }
    console.log(`Operator ${address} holds ${held / ADA} test ADA`);
  }
  if (!existing) await protocolInit([]);
  else if (!existing.facilityRef) await publishFacility(env, existing);
  else console.log(`✓ protocol and facility script already deployed (${path})`);
  if (!loadDeployment(path)?.testToken) await testTokenMint([]);
  else console.log("✓ tUSD already minted");
}

async function protocolSet(args: string[]) {
  const env = requireEnv();
  const deployment = requireDeployment(env);
  const { wallet, provider } = await createWalletFromEnv(env);
  const network = await resolveNetwork(env, provider);
  const settings = new ProtocolSettings({ provider, wallet, network, deployment: deployment.protocol });
  const update: Record<string, unknown> = {};
  for (const arg of args) {
    const [key, value] = arg.split("=");
    if (key === "paused") update.paused = value === "true";
    else if (key === "feeBps") update.feeBps = Number(value);
    else if (key === "minGraceMs") update.minGraceMs = Number(value);
    else if (key === "treasury") update.treasury = value;
    else fail(`Unknown setting ${key} (paused, feeBps, minGraceMs, treasury)`);
  }
  const proposal = await settings.propose(update);
  await send(proposal.built, provider, "proposed");
  console.log(`  can apply after ${new Date(proposal.applyAfter).toISOString()}`);
  await waitUntil(provider, proposal.applyAfter);
  await send(await settings.apply(), provider, "applied");
  console.log(JSON.stringify((await settings.read()).params, null, 2));
}

async function testTokenMint(args: string[]) {
  const env = requireEnv();
  const deployment = requireDeployment(env);
  const { bollard, provider } = await client(env);
  const me = await bollard.me();
  await topupOnDevnet(provider, me.address, "1000");
  const amount = BigInt(args[0] ?? "1000000000000");
  const { built, policyId } = await bollard.mintTestToken(TEST_TOKEN_NAME, amount);
  const tx = await send(built, provider, `minted ${amount} tUSD`);
  if (!deployment.testToken) {
    deployment.testToken = { policyId, name: TEST_TOKEN_NAME, ticker: "tUSD" };
    deployment.txs = { ...deployment.txs, testTokenMint: tx };
    saveDeployment(deployment, deploymentPath(env));
    console.log(`Recorded the test token in ${deploymentPath(env)}`);
  }
}

async function walletConfigInit() {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);
  const network = await resolveNetwork(env, provider);
  await topupOnDevnet(provider, await wallet.getChangeAddress(), "1000");
  const { built, deployment, ref } = await launchWalletConfig({ provider, wallet, network });
  await send(built, provider, "wallet config launched (1-of-1, your key)");
  writeFileSync(walletConfigPath(env), `${JSON.stringify({ deployment, ref }, null, 2)}\n`);
  console.log(`Saved ${walletConfigPath(env)} (policy ${ref.policyId})`);
}

function loadWalletConfig(env: BollardEnv): { deployment: SettingsDeployment; ref: { policyId: string } } {
  const path = walletConfigPath(env);
  if (!existsSync(path)) fail("No wallet config yet. Run `just wallet-config-init` first.");
  return JSON.parse(readFileSync(path, "utf-8"));
}

async function open(args: string[]) {
  const env = requireEnv();
  const deployment = requireDeployment(env);
  const ada = args.includes("--ada");
  const rest = args.filter((a) => a !== "--ada");
  const [principal, installment, installments, intervalSec, graceSec, ...payees] = rest;
  if (!principal || !installment || !installments || !intervalSec || !graceSec || payees.length === 0) {
    fail("Usage: open <principal> <installment> <installments> <interval-sec> <grace-sec> <payee-address>... [--ada]");
  }
  if (!ada && !deployment.testToken) fail("No loan token recorded: run `just test-token-mint`, or pass --ada.");
  const { bollard, provider } = await client(env);
  const config = loadWalletConfig(env);
  const terms: FacilityTerms = {
    loanPolicy: ada ? "" : deployment.testToken!.policyId,
    loanName: ada ? "" : deployment.testToken!.name,
    principal: BigInt(principal),
    installment: BigInt(installment),
    installments: BigInt(installments),
    intervalMs: BigInt(intervalSec) * 1000n,
    graceMs: BigInt(graceSec) * 1000n,
    payees: payees.map(credentialOf),
  };
  const aside = await bollard.setAsideSeed();
  if (aside) await send(aside, provider, "5 ADA set aside as the facility's seed");
  const prepared = await bollard.prepare();
  if (prepared.built) await send(prepared.built, provider, "wallet admin registered");
  const opened = await bollard.open({ seed: prepared.seed, walletConfig: config.ref.policyId, terms });
  await send(opened.built, provider, "facility opened");
  console.log(`facility id ${opened.id}`);
}

async function list() {
  const env = requireEnv();
  const { bollard } = await client(env);
  const facilities = await bollard.listFacilities();
  if (facilities.length === 0) console.log("No facilities.");
  for (const f of facilities) console.log(`${describe(f)}\n`);
}

async function show(args: string[]) {
  const env = requireEnv();
  const { bollard } = await client(env);
  const f = await facilityArg(bollard, args[0]);
  console.log(describe(f));
  if (!f.datum.walletClosed) {
    console.log(`  wallet holds  ${await bollard.walletBalance(f)}`);
  }
  console.log("\nLender checks:");
  for (const c of await bollard.verify(f)) {
    console.log(`  ${c.ok ? "✓" : "✗"} ${c.name}\n      ${c.detail}`);
  }
}

async function fund(args: string[]) {
  const env = requireEnv();
  const { bollard, provider } = await client(env);
  const f = await facilityArg(bollard, args[0]);
  const checks = await bollard.verify(f);
  const failed = checks.filter((c) => !c.ok);
  if (failed.length > 0) fail(`Refusing to fund: ${failed.map((c) => c.name).join("; ")}`);
  await send(await bollard.fund(f), provider, "funded");
}

async function spendCmd(args: string[]) {
  const env = requireEnv();
  const { bollard, provider } = await client(env);
  const f = await facilityArg(bollard, args[0]);
  const [address, amount] = [args[1], args[2]];
  if (!address || !amount) fail("Usage: spend <id> <address> <amount>");
  await send(await bollard.spend(f, [{ address, amount: BigInt(amount) }]), provider, "paid");
}

async function simple(
  args: string[],
  action: (b: Bollard, f: Facility) => Promise<BuiltTx>,
  label: string,
) {
  const env = requireEnv();
  const { bollard, provider } = await client(env);
  const f = await facilityArg(bollard, args[0]);
  await send(await action(bollard, f), provider, label);
}

/**
 * Foreclose. If the transaction is too large with the wallet's scripts
 * inline, they are published as reference scripts at your own address first
 * (the ADA stays yours).
 */
async function forecloseCmd(args: string[]) {
  const env = requireEnv();
  const { bollard, provider } = await client(env);
  const f = await facilityArg(bollard, args[0]);
  let built: BuiltTx;
  try {
    built = await bollard.foreclose(f);
  } catch (e) {
    if (!tooLarge(e)) throw e;
    console.log("Too large to foreclose with the wallet's scripts inline; publishing them as reference scripts at your address first.");
    const published = await bollard.publishWalletScripts(f);
    await send(published.built, provider, "wallet scripts published");
    built = await bollard.foreclose(f, published.refs);
  }
  await send(built, provider, "foreclosed");
}

const COMMANDS: Record<string, [string, (args: string[]) => Promise<void>]> = {
  status: ["Blueprint, configuration, protocol settings", () => status()],
  "protocol-init": ["[feeBps] [minGraceMs] [applyDelayMs]  launch protocol settings (operator)", protocolInit],
  deploy: ["check the operator's balance, then deploy what is missing (protocol, facility script, tUSD)", () => deploy()],
  "protocol-set": ["key=value...  propose and apply new protocol params (operator)", protocolSet],
  "test-token-mint": ["[amount]  mint test stablecoin (tUSD) to yourself", testTokenMint],
  "wallet-config-init": ["launch your smart-wallet config (borrower, once)", () => walletConfigInit()],
  open: ["<principal> <installment> <n> <interval-s> <grace-s> <payee>... [--ada]  open a facility", open],
  list: ["list facilities", () => list()],
  show: ["<id>  show a facility and the lender checks", show],
  fund: ["<id>  verify, then fund a facility (lender)", fund],
  spend: ["<id> <address> <amount>  pay a payee from the wallet (borrower)", spendCmd],
  repay: ["<id> [wallet|payer]  pay the next instalment", (a) =>
    simple(a, (b, f) => b.repay(f, (a[1] as "wallet" | "payer") ?? "wallet"), "repaid")],
  "mark-default": ["<id>  record a missed instalment (anyone)", (a) => simple(a, (b, f) => b.markDefault(f), "defaulted")],
  foreclose: ["<id>  close a defaulted wallet (anyone)", forecloseCmd],
  release: ["<id>  close the wallet after full repayment (borrower)", (a) => simple(a, (b, f) => b.release(f), "released")],
  claim: ["<id>  collect repayments so far (lender)", (a) => simple(a, (b, f) => b.claim(f), "claimed")],
  finish: ["<id>  burn the beacon of a settled facility (lender)", (a) => simple(a, (b, f) => b.finish(f), "finished")],
  cancel: ["<id>  withdraw an unfunded facility (borrower)", (a) => simple(a, (b, f) => b.cancel(f), "cancelled")],
};

async function main() {
  const [command = "status", ...args] = process.argv.slice(2);
  const entry = COMMANDS[command];
  if (!entry || command === "help") {
    console.log("Commands:");
    for (const [name, [help]] of Object.entries(COMMANDS)) console.log(`  ${name.padEnd(19)} ${help}`);
    return;
  }
  await entry[1](args);
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
