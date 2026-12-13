import type { Bollard, ChainProvider, Facility, NetworkInput, ProtocolParams } from "bollard-off-chain";
import { waitForTx } from "bollard-off-chain";
import { BrowserWallet } from "bollard-off-chain/browser";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  deployment,
  explainError,
  explorerTx,
  fixedSource,
  hasHostedSource,
  hostedSource,
  isDemeterKey,
  makeClient,
  makeProvider,
  NETWORK,
  NETWORK_NAME,
  networkFor,
  type ProviderKey,
  type Source,
  storedProviderKey,
  storeProviderKey,
} from "./chain";
import { FacilityList } from "./FacilityList";
import { Home } from "./Home";
import { FacilityView } from "./FacilityView";
import { OpenFacility } from "./OpenFacility";

const DOCS_URL = "https://github.com/kunal-drall/bollard-cardano#readme";

export type Me = { address: string; keyHash: string; stakeKeyHash: string | null };
export type Built = Awaited<ReturnType<Bollard["fund"]>>;
/** Build, sign, submit and wait for one transaction; `relabel` renames the step shown. */
export type Run = (
  label: string,
  build: (relabel: (label: string) => void) => Promise<Built>,
) => Promise<string | null>;

type Status =
  | { kind: "idle" }
  | { kind: "busy"; text: string }
  | { kind: "done"; text: string; tx: string }
  | { kind: "error"; text: string };

export function App() {
  const [source, setSource] = useState<Source | null>(() => fixedSource() ?? storedProviderKey());
  // A hosted build first asks its own proxy; the key form shows only if that fails.
  const [probing, setProbing] = useState(() => !source && hasHostedSource);
  const provider = useMemo<ChainProvider | null>(() => (source ? makeProvider(source) : null), [source]);
  const [network, setNetwork] = useState<NetworkInput | null>(NETWORK === "devnet" ? null : NETWORK);
  const [wallet, setWallet] = useState<BrowserWallet | undefined>();
  const [me, setMe] = useState<Me | null>(null);
  const client = useMemo(
    () => (provider && network && deployment ? makeClient(provider, network, wallet) : null),
    [provider, network, wallet],
  );
  const [facilities, setFacilities] = useState<Facility[] | null>(null);
  const [params, setParams] = useState<ProtocolParams | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | "new" | null>(null);
  const [view, setView] = useState<"home" | "facilities">("home");
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    if (!probing) return;
    void hostedSource().then((s) => {
      if (s) setSource(s);
      setProbing(false);
    });
  }, [probing]);

  useEffect(() => {
    if (!provider || NETWORK !== "devnet") return;
    networkFor(provider).then(setNetwork, (e) => setLoadError(`Could not read the devnet's clock: ${explainError(e)}`));
  }, [provider]);

  const refresh = useCallback(async () => {
    if (!client) return;
    try {
      const [list, protocol] = await Promise.all([client.listFacilities(), client.protocolState()]);
      list.sort((a, b) => Number(b.datum.status === "active") - Number(a.datum.status === "active"));
      setFacilities(list);
      setParams(protocol.params);
      setLoadError(null);
    } catch (e) {
      setLoadError((e as Error).message);
    }
  }, [client]);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 20_000);
    return () => clearInterval(t);
  }, [refresh]);

  useEffect(() => {
    if (!client || !wallet) {
      setMe(null);
      return;
    }
    client.me().then(setMe, (e) => setStatus({ kind: "error", text: explainError(e) }));
  }, [client, wallet]);

  const run: Run = async (name, build) => {
    if (!provider) return null;
    let label = name;
    try {
      setStatus({ kind: "busy", text: `${label}: building the transaction` });
      const built = await build((next) => {
        label = next;
        setStatus({ kind: "busy", text: `${label}: building the transaction` });
      });
      setStatus({ kind: "busy", text: `${label}: approve it in your wallet` });
      await built.sign();
      await built.submit();
      setStatus({ kind: "busy", text: `${label}: submitted, waiting for a block` });
      await waitForTx(provider, built.txHash);
      setStatus({ kind: "done", text: label, tx: built.txHash });
      await refresh();
      return built.txHash;
    } catch (e) {
      setStatus({ kind: "error", text: `${label} failed: ${explainError(e)}` });
      return null;
    }
  };

  const current = facilities?.find((f) => f.id === selected) ?? null;
  const select = (id: string | "new") => {
    setSelected(id);
    setView("facilities");
    window.scrollTo({ top: 0 });
  };

  return (
    <div className="app">
      <header className="nav">
        <a className="wordmark" href="/" aria-label="Bollard home" onClick={(e) => { e.preventDefault(); setView("home"); }}>
          <BollardMark />
          Bollard
        </a>
        <nav className="nav-pills" aria-label="Sections">
          <button aria-current={view === "home"} onClick={() => setView("home")}>Overview</button>
          <button aria-current={view === "facilities" && selected !== "new"} onClick={() => { setSelected(null); setView("facilities"); }}>
            Facilities
          </button>
          <button aria-current={view === "facilities" && selected === "new"} onClick={() => select("new")}>Open a facility</button>
          <a href={DOCS_URL} target="_blank" rel="noreferrer">Docs ↗</a>
        </nav>
        <div className="nav-end">
          <span className="network-chip"><i aria-hidden="true" />{NETWORK_NAME}</span>
          <Connect wallet={wallet} me={me} onConnect={setWallet} onError={(text) => setStatus({ kind: "error", text })} />
        </div>
      </header>

      {view === "home" ? (
        <Home
          facilities={facilities}
          params={params}
          ready={!!(deployment && source)}
          onOpen={() => select("new")}
          onBrowse={() => { setSelected(null); setView("facilities"); }}
          onSelect={select}
        />
      ) : !deployment ? (
        <Notice title="No deployment for this network">
          The app reads <code>deployments/{NETWORK}.json</code>, which is written by{" "}
          <code>just deploy</code>.
        </Notice>
      ) : client && deployment.scripts && client.facilityHash !== deployment.scripts.facilityHash ? (
        <Notice title="These validators are not the deployed ones">
          Your build of the facility validator hashes to <code>{client.facilityHash}</code>, but the {NETWORK}{" "}
          deployment uses <code>{deployment.scripts.facilityHash}</code>. Build with the Aiken version and
          lockfile in <code>on-chain/</code>, or redeploy.
        </Notice>
      ) : probing ? (
        <Notice title={`Connecting to ${NETWORK}`}>Reading the chain through this site&apos;s provider.</Notice>
      ) : !source ? (
        <KeyForm onSave={(k) => { storeProviderKey(k); setSource(k); }} />
      ) : (
        <main className="workspace">
          <aside className="rail panel">
            <FacilityList
              facilities={facilities}
              me={me}
              selected={selected}
              onSelect={select}
              error={loadError}
            />
            {source && source.kind !== "hosted" && source.kind !== "devnet" && !fixedSource() && (
              <button className="link rail-key" onClick={() => { storeProviderKey(null); setSource(null); }}>
                Change provider key
              </button>
            )}
          </aside>
          <section className="stage">
            {selected === "new" ? (
              <OpenFacility
                client={client!}
                wallet={wallet}
                me={me}
                params={params}
                run={run}
                onOpened={(id) => { setSelected(id); }}
              />
            ) : current ? (
              <FacilityView key={current.id} f={current} client={client!} me={me} params={params} now={now} run={run} />
            ) : (
              <div className="panel empty">
                <h1>Pick a facility</h1>
                <p>
                  {facilities?.length
                    ? `${facilities.length} facilities on ${NETWORK}. Choose one to see its schedule, its wallet and what you can do.`
                    : "No facilities yet. Open the first one."}
                </p>
                <button className="primary" onClick={() => select("new")}>Open a facility</button>
              </div>
            )}
          </section>
        </main>
      )}

      <footer className={`status status-${status.kind}`} role="status" aria-live="polite">
        {status.kind === "busy" && <span>{status.text}…</span>}
        {status.kind === "done" && (
          <span>
            {status.text}: confirmed.{" "}
            {explorerTx(status.tx) ? (
              <a href={explorerTx(status.tx)!} target="_blank" rel="noreferrer">
                View transaction
              </a>
            ) : (
              <code title={status.tx}>{status.tx.slice(0, 16)}…</code>
            )}
          </span>
        )}
        {status.kind === "error" && <span>{status.text}</span>}
        {status.kind !== "idle" && status.kind !== "busy" && (
          <button className="link" onClick={() => setStatus({ kind: "idle" })}>Dismiss</button>
        )}
      </footer>
    </div>
  );
}

function BollardMark() {
  return (
    <svg viewBox="0 0 16 20" width="14" height="18" aria-hidden="true">
      <rect x="3" y="1" width="10" height="18" rx="5" className="mark-body" />
      <rect x="3" y="5" width="10" height="3" className="mark-band" />
    </svg>
  );
}

function Connect(props: {
  wallet?: BrowserWallet;
  me: Me | null;
  onConnect: (w: BrowserWallet) => void;
  onError: (text: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const installed = useMemo(() => {
    try {
      return BrowserWallet.getInstalledWallets();
    } catch {
      return [];
    }
  }, [open]);
  if (props.me) {
    return <span className="me" title={props.me.address}>{props.me.address.slice(0, 12)}…{props.me.address.slice(-6)}</span>;
  }
  return (
    <div className="connect">
      <button className="primary glow" onClick={() => setOpen(!open)} aria-expanded={open}>
        Connect wallet
      </button>
      {open && (
        <div className="menu" role="menu">
          {installed.length === 0 && (
            <p>No Cardano wallet found in this browser. Install one (Eternl, Lace, Nami) and set it to Preprod.</p>
          )}
          {installed.map((w) => (
            <button
              key={w.id}
              role="menuitem"
              onClick={async () => {
                setOpen(false);
                try {
                  const wallet = await BrowserWallet.enable(w.id);
                  if ((await wallet.getNetworkId()) !== 0) {
                    props.onError(`${w.name} is on mainnet. Switch it to ${NETWORK} and connect again.`);
                    return;
                  }
                  props.onConnect(wallet);
                } catch (e) {
                  props.onError(`Could not connect ${w.name}: ${explainError(e)}`);
                }
              }}
            >
              <img src={w.icon} alt="" width={18} height={18} />
              {w.name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function KeyForm({ onSave }: { onSave: (k: ProviderKey) => void }) {
  const [kind, setKind] = useState<ProviderKey["kind"]>("blockfrost");
  const [value, setValue] = useState("");
  const key = value.trim();
  const malformed = kind === "demeter" && key !== "" && !isDemeterKey(key);
  return (
    <form
      className="keyform panel"
      onSubmit={(e) => {
        e.preventDefault();
        if (key && !malformed) onSave({ kind, key });
      }}
    >
      <h1>Connect to {NETWORK}</h1>
      <p>
        Bollard reads the chain through your own provider key. It stays in this browser. A free{" "}
        <a href="https://demeter.run" target="_blank" rel="noreferrer">Demeter</a> Blockfrost port or{" "}
        <a href="https://blockfrost.io" target="_blank" rel="noreferrer">Blockfrost</a> project for{" "}
        {NETWORK} is enough.
      </p>
      <fieldset className="choice">
        <legend>Provider</legend>
        <label>
          <input type="radio" name="kind" checked={kind === "blockfrost"} onChange={() => setKind("blockfrost")} />
          Blockfrost project id
        </label>
        <label>
          <input type="radio" name="kind" checked={kind === "demeter"} onChange={() => setKind("demeter")} />
          Demeter key
        </label>
        <label>
          <input type="radio" name="kind" checked={kind === "koios"} onChange={() => setKind("koios")} />
          Koios token
        </label>
      </fieldset>
      <label className="field">
        <span>{{ blockfrost: "Project id", demeter: "API key", koios: "Token" }[kind]}</span>
        <input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          placeholder={{ blockfrost: `${NETWORK}…`, demeter: "blockfrost…", koios: "" }[kind]}
          aria-invalid={malformed}
          aria-describedby={malformed ? "key-error" : undefined}
        />
      </label>
      {malformed && (
        <p id="key-error" className="field-error">
          A Demeter key is one word of lowercase letters, digits, underscores and hyphens. Copy it from
          your Blockfrost port in the Demeter console.
        </p>
      )}
      <button className="primary glow" type="submit" disabled={!key || malformed}>Save and load facilities</button>
    </form>
  );
}

function Notice({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="notice panel">
      <h1>{title}</h1>
      <p>{children}</p>
    </div>
  );
}
