import { afterEach, describe, expect, it, vi } from "vitest";
import handler from "../api/blockfrost.js";

const BASE = "https://bollard.example/api/blockfrost";
const call = (path, init = {}, query = "") =>
  handler(new Request(`${BASE}?path=${encodeURIComponent(path)}${query}`, init));

describe("the hosted Blockfrost proxy", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const upstream = () => {
    const fetch = vi.fn(async () => new Response('{"ok":true}', { headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetch);
    return fetch;
  };

  it("forwards a read the app makes, with the key and only known query parameters", async () => {
    vi.stubEnv("BLOCKFROST_PROJECT_ID", "preprodTESTKEY");
    const fetch = upstream();
    const address = "addr_test1wzlk4ssxlzrknrndhjmd6gvf4j0hrwngehdqqwjv7jn9wfqlzv0gv";
    const res = await call(`addresses/${address}/utxos`, {}, "&page=2&order=asc&evil=1");
    expect(res.status).toBe(200);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(`https://cardano-preprod.blockfrost.io/api/v0/addresses/${address}/utxos?page=2&order=asc`);
    expect(init.headers.project_id).toBe("preprodTESTKEY");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("refuses endpoints the app does not use, and path tricks", async () => {
    vi.stubEnv("BLOCKFROST_PROJECT_ID", "preprodTESTKEY");
    const fetch = upstream();
    for (const path of ["pools", "accounts/stake1u9xyz0000000000000000000000000000/history", "txs/../../mainnet", "network", "ipfs/add"]) {
      expect((await call(path)).status).toBe(404);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("forwards a submission's bytes and refuses other methods and large bodies", async () => {
    vi.stubEnv("BLOCKFROST_PROJECT_ID", "preprodTESTKEY");
    const fetch = upstream();
    const body = new Uint8Array([0x84, 0xa4, 0x00]);
    const res = await call("tx/submit", { method: "POST", body, headers: { "content-type": "application/cbor" } });
    expect(res.status).toBe(200);
    const [, init] = fetch.mock.calls[0];
    expect(init.headers["content-type"]).toBe("application/cbor");
    expect(new Uint8Array(init.body)).toEqual(body);
    expect((await call("tx/submit", { method: "PUT", body })).status).toBe(405);
    expect((await call("blocks/latest", { method: "POST", body })).status).toBe(404);
    const large = new Uint8Array(64 * 1024 + 1);
    expect((await call("tx/submit", { method: "POST", body: large })).status).toBe(413);
  });

  it("answers 503 without a preprod key, so the app falls back to asking for one", async () => {
    const fetch = upstream();
    expect((await call("health")).status).toBe(503);
    vi.stubEnv("BLOCKFROST_PROJECT_ID", "mainnetSOMEKEY");
    expect((await call("health")).status).toBe(503);
    expect(fetch).not.toHaveBeenCalled();
  });
});
