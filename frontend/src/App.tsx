import type { Bollard, ChainProvider, Facility, ProtocolParams } from "bollard-off-chain";
import { waitForTx } from "bollard-off-chain";
import { BrowserWallet } from "bollard-off-chain/browser";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  deployment,
  envProviderKey,
  explorerTx,
  makeClient,
  makeProvider,
  NETWORK,
  type ProviderKey,
  storedProviderKey,
  storeProviderKey,
} from "./chain";
import { FacilityList } from "./FacilityList";
import { Home } from "./Home";
import { FacilityView } from "./FacilityView";
import { OpenFacility } from "./OpenFacility";

const DOCS_URL = "https://github.com/kunal-drall/bollard-cardano#readme";

export type Me = { address: string; keyHash: string };
export type Built = Awaited<ReturnType<Bollard["fund"]>>;
export type Run = (label: string, build: () => Promise<Built>) => Promise<string | null>;

type Status =
  | { kind: "idle" }
  | { kind: "busy"; text: string }
  | { kind: "done"; text: string; tx: string }
  | { kind: "error"; text: string };

export function App() {
  const [key, setKey] = useState<ProviderKey | null>(() => envProviderKey() ?? storedProviderKey());
  const provider = useMemo<ChainProvider | null>(() => (key ? makeProvider(key) : null), [key]);
  const [wallet, setWallet] = useState<BrowserWallet | undefined>();
  const [me, setMe] = useState<Me | null>(null);
  const client = useMemo(
    () => (provider && deployment ? makeClient(provider, wallet) : null),
    [provider, wallet],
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
    client.me().then(setMe, (e) => setStatus({ kind: "error", text: (e as Error).message }));
  }, [client, wallet]);

  const run: Run = async (label, build) => {
    if (!provider) return null;
    try {
      setStatus({ kind: "busy", text: `${label}: building the transaction` });
      const built = await build();
      setStatus({ kind: "busy", text: `${label}: approve it in your wallet` });
      await built.sign();
      await built.submit();
      setStatus({ kind: "busy", text: `${label}: submitted, waiting for a block` });
      await waitForTx(provider, built.txHash);
      setStatus({ kind: "done", text: label, tx: built.txHash });
      await refresh();
      return built.txHash;
    } catch (e) {
      setStatus({ kind: "error", text: `${label} failed: ${readable(e)}` });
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
          <span className="network-chip"><i aria-hidden="true" />{NETWORK === "preprod" ? "Preprod" : "Preview"}</span>
          <Connect wallet={wallet} me={me} onConnect={setWallet} onError={(text) => setStatus({ kind: "error", text })} />
        </div>
      </header>

      {view === "home" ? (
        <Home
          facilities={facilities}
          params={params}
          ready={!!(deployment && key)}
          onOpen={() => select("new")}
          onBrowse={() => { setSelected(null); setView("facilities"); }}
          onSelect={select}
        />
      ) : !deployment ? (
        <Notice title="No deployment for this network">
          The app reads <code>deployments/{NETWORK}.json</code>, which is written by{" "}
          <code>just -f off-chain/Justfile protocol-init</code>.
        </Notice>
      ) : client && deployment.scripts && client.facilityHash !== deployment.scripts.facilityHash ? (
        <Notice title="These validators are not the deployed ones">
          Your build of the facility validator hashes to <code>{client.facilityHash}</code>, but the {NETWORK}{" "}
          deployment uses <code>{deployment.scripts.facilityHash}</code>. Build with the Aiken version and
          lockfile in <code>on-chain/</code>, or redeploy.
        </Notice>
      ) : !key ? (
        <KeyForm onSave={(k) => { storeProviderKey(k); setKey(k); }} />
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
            {!envProviderKey() && (
              <button className="link rail-key" onClick={() => { storeProviderKey(null); setKey(null); }}>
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
              <FacilityView f={current} client={client!} me={me} params={params} now={now} run={run} />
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
            <a href={explorerTx(status.tx)} target="_blank" rel="noreferrer">
              View transaction
            </a>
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

function readable(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  if (/script evaluation failed/i.test(m)) {
    return "a Bollard script rejected this transaction (the covenant or facility rules do not allow it)";
  }
  if (/user declined|declined|rejected by user/i.test(m)) return "you declined to sign";
  return m.length > 240 ? `${m.slice(0, 240)}…` : m;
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
                  props.onError(`Could not connect ${w.name}: ${(e as Error).message}`);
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
  return (
    <form
      className="keyform panel"
      onSubmit={(e) => {
        e.preventDefault();
        if (value.trim()) onSave({ kind, key: value.trim() });
      }}
    >
      <h1>Connect to {NETWORK}</h1>
      <p>
        Bollard reads the chain through your own provider key. It stays in this browser. A free{" "}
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
          <input type="radio" name="kind" checked={kind === "koios"} onChange={() => setKind("koios")} />
          Koios token
        </label>
      </fieldset>
      <label className="field">
        <span>{kind === "blockfrost" ? "Project id" : "Token"}</span>
        <input value={value} onChange={(e) => setValue(e.target.value)} autoComplete="off" spellCheck={false} placeholder={kind === "blockfrost" ? `${NETWORK}…` : ""} />
      </label>
      <button className="primary glow" type="submit" disabled={!value.trim()}>Save and load facilities</button>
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
