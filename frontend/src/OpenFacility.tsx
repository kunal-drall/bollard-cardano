import {
  type Bollard,
  type Credential,
  type FacilityTerms,
  launchWalletConfig,
  type ProtocolParams,
  waitForTx,
} from "bollard-off-chain";
import { BrowserWallet, deserializeAddress } from "bollard-off-chain/browser";
import { useState } from "react";
import type { Me, Run } from "./App";
import { deployment, NETWORK, parseAmount, rememberWalletConfig, walletConfigFor } from "./chain";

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
    const tx = await run("Create your wallet config", async () => {
      const { built, ref } = await launchWalletConfig({
        provider: client.provider,
        wallet: props.wallet!,
        network: client.network,
      });
      rememberWalletConfig(me.keyHash, ref.policyId);
      setConfig(ref.policyId);
      return built;
    });
    if (!tx) setConfig(walletConfigFor(me.keyHash));
  };

  const submit = async () => {
    setError(null);
    let terms: FacilityTerms;
    try {
      const credentials: Credential[] = payees
        .split(/\s+/)
        .filter(Boolean)
        .map((a) => credentialOf(a));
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
    // Two transactions: register the facility's wallet admin, then open.
    let seed: Parameters<Bollard["open"]>[0]["seed"] | null = null;
    const prepared = await run("Prepare the facility", async () => {
      const p = await client.prepare();
      seed = p.seed;
      return p.built;
    });
    if (!prepared || !seed) return;
    let id = "";
    const opened = await run("Open the facility", async () => {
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
            Opening takes two transactions: the first registers the facility&apos;s wallet admin
            script, the second creates the wallet and the facility.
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

/** The payment credential of an address (the checksum is verified). */
function credentialOf(address: string): Credential {
  let parsed: ReturnType<typeof deserializeAddress>;
  try {
    parsed = deserializeAddress(address);
  } catch {
    throw new Error(`${address.slice(0, 20)}… is not a valid address`);
  }
  if (parsed.pubKeyHash) return { kind: "key", hash: parsed.pubKeyHash };
  if (parsed.scriptHash) return { kind: "script", hash: parsed.scriptHash };
  throw new Error(`${address.slice(0, 20)}… has no payment credential`);
}
