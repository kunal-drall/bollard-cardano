import {
  type Bollard,
  type Credential,
  type FacilityTerms,
  launchWalletConfig,
  paymentCredential,
  type ProtocolParams,
  waitForTx,
} from "bollard-off-chain";
import type { BrowserWallet } from "bollard-off-chain/browser";
import { useState } from "react";
import type { Me, Run } from "./App";
import { deployment, explainError, NETWORK, parseAmount, rememberWalletConfig, walletConfigFor } from "./chain";

const UNITS = { minutes: 60_000n, hours: 3_600_000n, days: 86_400_000n } as const;
type Unit = keyof typeof UNITS;

export function OpenFacility(props: {
  client: Bollard;
  wallet?: BrowserWallet;
  me: Me | null;
  params: ProtocolParams | null;
  run: Run;
  onOpened: (id: string) => void;
}) {
  const { client, me, run } = props;
  const token = deployment?.testToken;
  const [asset, setAsset] = useState<"token" | "ada">(token ? "token" : "ada");
  const [principal, setPrincipal] = useState("1000");
  const [installment, setInstallment] = useState("350");
  const [count, setCount] = useState("3");
  const [interval, setInterval_] = useState("30");
  const [intervalUnit, setIntervalUnit] = useState<Unit>("days");
  const [grace, setGrace] = useState("7");
  const [graceUnit, setGraceUnit] = useState<Unit>("days");
  const [payees, setPayees] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [config, setConfig] = useState<string | null>(() => (me ? walletConfigFor(me.keyHash) : null));

  if (!me || !props.wallet) {
    return (
      <div className="open">
        <h1>Open a facility</h1>
        <p>Connect the wallet you will borrow with. It will sign for the covenant wallet&apos;s spending.</p>
      </div>
    );
  }
  const walletConfig = config ?? walletConfigFor(me.keyHash);

  const setUpConfig = async () => {
    let policy: string | null = null;
    const tx = await run("Create your wallet config", async () => {
      const { built, ref } = await launchWalletConfig({
        provider: client.provider,
        wallet: props.wallet!,
        network: client.network,
      });
      policy = ref.policyId;
      return built;
    });
    // Remembered only once it is on chain: a config never signed or never
    // confirmed would otherwise be offered for every later facility.
    if (tx && policy) {
      rememberWalletConfig(me.keyHash, policy);
      setConfig(policy);
    }
  };

  const submit = async () => {
    setError(null);
    let terms: FacilityTerms;
    try {
      const credentials: Credential[] = payees
        .split(/\s+/)
        .filter(Boolean)
        .map((a) => paymentCredential(a));
      if (credentials.length === 0) throw new Error("Add at least one payee address");
      terms = {
        loanPolicy: asset === "ada" ? "" : token!.policyId,
        loanName: asset === "ada" ? "" : token!.name,
        principal: parseAmount(principal),
        installment: parseAmount(installment),
        installments: BigInt(count),
        intervalMs: BigInt(interval) * UNITS[intervalUnit],
        graceMs: BigInt(grace) * UNITS[graceUnit],
        payees: credentials,
      };
      if (terms.installment * terms.installments < terms.principal) {
        throw new Error("The instalments must add up to at least the principal");
      }
      if (props.params && terms.graceMs < BigInt(props.params.minGraceMs)) {
        throw new Error(`Grace must be at least ${props.params.minGraceMs / 1000} seconds`);
      }
    } catch (e) {
      setError((e as Error).message);
      return;
    }
    // The seed must stay unspent from Prepare until Open: a wallet with no
    // UTxO to spare for it sends 5 ADA to itself first.
    let aside: Awaited<ReturnType<Bollard["setAsideSeed"]>>;
    try {
      aside = await client.setAsideSeed();
    } catch (e) {
      setError(explainError(e));
      return;
    }
    const asideTx = aside;
    if (asideTx && !(await run("Set aside 5 ADA as the facility's seed", async () => asideTx))) return;
    // Two transactions: register the facility's wallet admin, then open.
    // When the admin is already registered, the first step opens directly.
    let seed: Parameters<Bollard["open"]>[0]["seed"] | null = null;
    let id = "";
    let openedFirst = false;
    const prepared = await run("Prepare the facility", async (relabel) => {
      const p = await client.prepare();
      seed = p.seed;
      if (p.built) return p.built;
      relabel("Open the facility");
      const o = await client.open({ seed: p.seed, walletConfig: walletConfig!, terms });
      id = o.id;
      openedFirst = true;
      return o.built;
    });
    if (!prepared || !seed) return;
    const opened = openedFirst
      ? prepared
      : await run("Open the facility", async () => {
          const o = await client.open({ seed: seed!, walletConfig: walletConfig!, terms });
          id = o.id;
          return o.built;
        });
    if (opened) {
      await waitForTx(client.provider, opened, client.facilityAddress).catch(() => undefined);
      props.onOpened(id);
    }
  };

  return (
    <div className="open">
      <h1>Open a facility</h1>
      <p>
        Set the terms you are asking for. The loan will be paid into a new wallet that only you can
        sign for, and that can pay only the addresses you list here until the loan is repaid.
      </p>

      {!walletConfig ? (
        <div className="step">
          <h2>First, a wallet config</h2>
          <p>
            Your covenant wallets read who may sign for them from a small on-chain record. Create it
            once; every facility you open reuses it.
          </p>
          <button className="primary" onClick={setUpConfig}>Create your wallet config</button>
        </div>
      ) : (
        <form
          className="terms-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <fieldset className="choice">
            <legend>Lend in</legend>
            {token && (
              <label>
                <input type="radio" checked={asset === "token"} onChange={() => setAsset("token")} />
                {token.ticker} (test stablecoin)
              </label>
            )}
            <label>
              <input type="radio" checked={asset === "ada"} onChange={() => setAsset("ada")} />
              ADA
            </label>
          </fieldset>
          <div className="grid">
            <label className="field">
              <span>Principal</span>
              <input value={principal} onChange={(e) => setPrincipal(e.target.value)} inputMode="decimal" required />
            </label>
            <label className="field">
              <span>Each instalment</span>
              <input value={installment} onChange={(e) => setInstallment(e.target.value)} inputMode="decimal" required />
            </label>
            <label className="field">
              <span>Instalments</span>
              <input value={count} onChange={(e) => setCount(e.target.value)} inputMode="numeric" required />
            </label>
            <label className="field">
              <span>Every</span>
              <span className="with-unit">
                <input value={interval} onChange={(e) => setInterval_(e.target.value)} inputMode="numeric" required />
                <UnitSelect value={intervalUnit} onChange={setIntervalUnit} label="Interval unit" />
              </span>
            </label>
            <label className="field">
              <span>Grace after each due date</span>
              <span className="with-unit">
                <input value={grace} onChange={(e) => setGrace(e.target.value)} inputMode="numeric" required />
                <UnitSelect value={graceUnit} onChange={setGraceUnit} label="Grace unit" />
              </span>
            </label>
          </div>
          <label className="field">
            <span>Who the wallet may pay (addresses, one per line)</span>
            <textarea value={payees} onChange={(e) => setPayees(e.target.value)} rows={3} spellCheck={false} placeholder={`addr_test1… (your suppliers on ${NETWORK})`} />
          </label>
          {error && <p className="error">{error}</p>}
          <button className="primary" type="submit">Open the facility</button>
          <p className="quiet">
            {me.stakeKeyHash
              ? "The new wallet is staked with your own stake key: the ADA in it earns staking rewards for you without moving or being locked. "
              : "Your address has no stake key, so the new wallet will not be staked. "}
            Opening takes two transactions: the first registers the facility&apos;s wallet admin
            script, the second creates the wallet and the facility. If your wallet holds a single
            UTxO, a third one first sets 5 ADA aside for the facility&apos;s seed.
          </p>
        </form>
      )}
    </div>
  );
}

function UnitSelect(props: { value: Unit; onChange: (u: Unit) => void; label: string }) {
  return (
    <select aria-label={props.label} value={props.value} onChange={(e) => props.onChange(e.target.value as Unit)}>
      <option value="minutes">minutes</option>
      <option value="hours">hours</option>
      <option value="days">days</option>
    </select>
  );
}
