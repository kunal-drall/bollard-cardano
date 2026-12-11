// Seed a deployed network with demo facilities in every state, signed by
// throwaway demo wallets (borrower, lender, supplier) that the operator funds.
//
//   just demo          (after `just protocol-init` and `just test-token-mint`)
//
// Every finished step is recorded in deployments/<network>-demo.json with its
// public transaction hashes, so the run can be resumed after a failure and
// the README can link to each transaction. The demo wallets' mnemonics live in
// off-chain/.demo-wallets.json (gitignored), created on the first run.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { type Asset, type BuiltTx, MeshWallet, output, TxBuilder } from "@meshsdk/core";
import { Bollard, type Facility, type FacilityTerms } from "./bollard.js";
import { dueAt } from "./codec.js";
import {
  createProvider,
  demoRecordPath,
  deploymentPath,
  loadDeployment,
  loadEnv,
  REPO_ROOT,
  resolveNetwork,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { paymentCredential } from "./scripts.js";
import { launchWalletConfig, protocolRefFor } from "./settings.js";

const TUSD = 1_000_000n; // tUSD has 6 decimals
const ADA = 1_000_000n;
const MINUTE = 60_000n;
const DAY = 86_400_000n;

type Role = "operator" | "borrower" | "lender" | "supplier";
type Party = { role: Role; wallet: MeshWallet; address: string; bollard: Bollard };
type Step = { txs: Record<string, string>; facility?: string; note?: string };
type DemoRecord = {
  network: string;
  wallets: Record<Exclude<Role, "operator">, string>;
  walletConfig?: string;
  steps: Record<string, Step>;
};

const WALLETS_PATH = resolve(REPO_ROOT, "off-chain", ".demo-wallets.json");

async function main() {
  const loaded = loadEnv();
  if (!loaded.ok) throw new Error(`Missing configuration: ${loaded.missing.join(", ")}`);
  const env = loaded.env;
  const deployment = loadDeployment(deploymentPath(env));
  if (!deployment?.facilityRef || !deployment.testToken) {
    throw new Error("Deploy first: `just protocol-init`, then `just test-token-mint`.");
  }
  const tusdUnit = deployment.testToken.policyId + deployment.testToken.name;
  const provider = createProvider(env.provider);
  const network = await resolveNetwork(env, provider);
  const protocol = protocolRefFor(deployment.protocol, env.networkId);

  // ----------------------------------------------------------- parties
  const mnemonics = loadOrCreateMnemonics();
  const party = async (role: Role, words: string[]): Promise<Party> => {
    const wallet = new MeshWallet({
      networkId: env.networkId,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words },
    });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    const bollard = new Bollard({ provider, network, wallet, protocol, facilityRef: deployment.facilityRef });
    return { role, wallet, address, bollard };
  };
  const operator = await party("operator", env.mnemonic);
  const borrower = await party("borrower", mnemonics.borrower);
  const lender = await party("lender", mnemonics.lender);
  const supplier = await party("supplier", mnemonics.supplier);

  const recordPath = demoRecordPath(env);
  const record: DemoRecord = existsSync(recordPath)
    ? JSON.parse(readFileSync(recordPath, "utf8"))
    : {
        network: deployment.network,
        wallets: { borrower: borrower.address, lender: lender.address, supplier: supplier.address },
        steps: {},
      };
  const save = () => writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`);

  const send = async (who: Party, label: string, built: BuiltTx): Promise<string> => {
    await built.sign();
    await built.submit();
    console.log(`  ${label} (${who.role}): ${built.txHash}`);
    await waitForTx(provider, built.txHash, who.address);
    return built.txHash;
  };
  const step = async (name: string, run: (s: Step) => Promise<void>) => {
    if (record.steps[name]) {
      console.log(`✓ ${name} (done earlier)`);
      return record.steps[name]!;
    }
    console.log(`▶ ${name}`);
    const s: Step = { txs: {} };
    await run(s);
    record.steps[name] = s;
    save();
    return s;
  };
  const reload = (who: Party, id: string) => who.bollard.getFacility(id);
  const open = async (s: Step, terms: FacilityTerms): Promise<Facility> => {
    const aside = await borrower.bollard.setAsideSeed();
    if (aside) s.txs.seed = await send(borrower, "set aside a seed", aside);
    const prepared = await borrower.bollard.prepare();
    if (prepared.built) s.txs.prepare = await send(borrower, "prepare", prepared.built);
    const opened = await borrower.bollard.open({ seed: prepared.seed, walletConfig: record.walletConfig!, terms });
    s.txs.open = await send(borrower, "open", opened.built);
    s.facility = opened.id;
    await waitForTx(provider, s.txs.open, borrower.bollard.facilityAddress);
    return reload(borrower, opened.id);
  };
  const tusdTerms = (over: Partial<FacilityTerms>): FacilityTerms => ({
    loanPolicy: deployment.testToken!.policyId,
    loanName: deployment.testToken!.name,
    principal: 1_000n * TUSD,
    installment: 350n * TUSD,
    installments: 3n,
    intervalMs: 14n * DAY,
    graceMs: 3n * DAY,
    payees: [paymentCredential(supplier.address)],
    ...over,
  });

  console.log(`Demo on ${deployment.network}`);
  await topupOnDevnet(provider, operator.address, "10000");

  // ------------------------------------------------------------ setup
  await step("fund demo wallets", async (s) => {
    const lovelace = (n: bigint): Asset => ({ unit: "lovelace", quantity: (n * ADA).toString() });
    const tusd = (n: bigint): Asset => ({ unit: tusdUnit, quantity: (n * TUSD).toString() });
    const built = await new TxBuilder({ network, provider }).build(
      [
        output({ address: borrower.address, value: [lovelace(300n), tusd(2_000n)] }),
        output({ address: lender.address, value: [lovelace(300n), tusd(100_000n)] }),
        output({ address: supplier.address, value: [lovelace(20n)] }),
      ],
      { payer: operator.wallet },
    );
    s.txs.transfer = await send(operator, "transfer", built);
    await waitForTx(provider, s.txs.transfer, borrower.address);
    await waitForTx(provider, s.txs.transfer, lender.address);
  });

  if (!record.walletConfig) {
    await step("borrower wallet config", async (s) => {
      const { built, ref } = await launchWalletConfig({ provider, wallet: borrower.wallet, network });
      s.txs.launch = await send(borrower, "wallet config", built);
      s.note = `policy ${ref.policyId}`;
      record.walletConfig = ref.policyId;
    });
  }

  // ---------------------------------------- an active, performing loan
  await step("active facility: open, fund, pay supplier, repay", async (s) => {
    let f = await open(s, tusdTerms({}));
    s.txs.fund = await send(lender, "fund", await lender.bollard.fund(f));
    f = await reload(borrower, f.id);
    s.txs.spend = await send(
      borrower,
      "pay supplier 200 tUSD",
      await borrower.bollard.spend(f, [{ address: supplier.address, amount: 200n * TUSD }]),
    );
    f = await reload(borrower, f.id);
    try {
      await borrower.bollard.spend(f, [{ address: borrower.address, amount: 10n * TUSD }]);
      throw new Error("the covenant accepted a payment to the borrower");
    } catch (e) {
      const message = (e as Error).message;
      if (!/script evaluation failed|evaluat/i.test(message)) throw e;
      s.note = "A payment of 10 tUSD from the wallet to the borrower was rejected by the covenant script.";
      console.log("  pay the borrower: rejected by the covenant, as expected");
    }
    s.txs.repay = await send(borrower, "repay from the wallet", await borrower.bollard.repay(f, "wallet"));
    f = await reload(lender, f.id);
    s.txs.claim = await send(lender, "collect", await lender.bollard.claim(f));
  });

  // ------------------------------------------------ repaid and settled
  await step("settled facility: open, fund, pay, repay all, release, finish", async (s) => {
    let f = await open(s, tusdTerms({ principal: 300n * TUSD, installment: 155n * TUSD, installments: 2n, intervalMs: 7n * DAY, graceMs: 2n * DAY }));
    s.txs.fund = await send(lender, "fund", await lender.bollard.fund(f));
    f = await reload(borrower, f.id);
    s.txs.spend = await send(
      borrower,
      "pay supplier 100 tUSD",
      await borrower.bollard.spend(f, [{ address: supplier.address, amount: 100n * TUSD }]),
    );
    for (const k of [1, 2]) {
      f = await reload(borrower, f.id);
      s.txs[`repay${k}`] = await send(borrower, `repay ${k} from own funds`, await borrower.bollard.repay(f, "payer"));
    }
    f = await reload(borrower, f.id);
    s.txs.release = await send(borrower, "release the wallet", await borrower.bollard.release(f));
    f = await reload(lender, f.id);
    s.txs.finish = await send(lender, "finish", await lender.bollard.finish(f));
  });

  // ------------------------------------------- missed, then foreclosed
  await step("defaulted facility: open, fund, pay, miss, mark default, foreclose", async (s) => {
    let f = await open(
      s,
      tusdTerms({ principal: 400n * TUSD, installment: 210n * TUSD, installments: 2n, intervalMs: 4n * MINUTE, graceMs: 1n * MINUTE }),
    );
    s.txs.fund = await send(lender, "fund", await lender.bollard.fund(f));
    f = await reload(borrower, f.id);
    s.txs.spend = await send(
      borrower,
      "pay supplier 150 tUSD",
      await borrower.bollard.spend(f, [{ address: supplier.address, amount: 150n * TUSD }]),
    );
    const deadline = Number(dueAt(f.datum, 1n) + f.datum.graceMs) + 30_000;
    console.log(`  waiting until ${new Date(deadline).toISOString()} (instalment 1 and its grace period)`);
    await waitUntil(provider, deadline, 20 * 60_000);
    f = await reload(supplier, f.id);
    s.txs.markDefault = await send(supplier, "mark default (anyone)", await supplier.bollard.markDefault(f));
    f = await reload(supplier, f.id);
    s.txs.foreclose = await send(supplier, "foreclose (anyone)", await supplier.bollard.foreclose(f));
  });

  // -------------------------------------------------- open for lenders
  await step("open facility in tUSD, seeking a lender", async (s) => {
    await open(s, tusdTerms({ principal: 2_500n * TUSD, installment: 530n * TUSD, installments: 5n, intervalMs: 30n * DAY, graceMs: 7n * DAY }));
  });
  await step("open facility in ADA, seeking a lender", async (s) => {
    await open(s, {
      loanPolicy: "",
      loanName: "",
      principal: 50n * ADA,
      installment: 26n * ADA,
      installments: 2n,
      intervalMs: 7n * DAY,
      graceMs: 2n * DAY,
      payees: [paymentCredential(supplier.address)],
    });
    s.note = "Fundable by anyone with test ADA, from the app.";
  });

  console.log(`\nRecorded every transaction in ${recordPath}`);
}

function loadOrCreateMnemonics(): Record<Exclude<Role, "operator">, string[]> {
  const split = (m: string) => m.trim().split(/\s+/);
  if (existsSync(WALLETS_PATH)) {
    const saved = JSON.parse(readFileSync(WALLETS_PATH, "utf8")) as Record<string, { mnemonic: string }>;
    return { borrower: split(saved.borrower!.mnemonic), lender: split(saved.lender!.mnemonic), supplier: split(saved.supplier!.mnemonic) };
  }
  const brew = () => {
    const b = MeshWallet.brew();
    return Array.isArray(b) ? b : String(b).split(" ");
  };
  const fresh = { borrower: brew(), lender: brew(), supplier: brew() };
  const file = Object.fromEntries(Object.entries(fresh).map(([k, v]) => [k, { mnemonic: v.join(" ") }]));
  writeFileSync(WALLETS_PATH, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  return fresh;
}


main().catch((e) => {
  console.error(`✗ ${(e as Error).message}`);
  process.exit(1);
});
