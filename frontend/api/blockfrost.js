// The hosted app's chain access: a narrow Blockfrost proxy. The page calls
// /api/blockfrost/<endpoint>; this adds the project id held in the
// BLOCKFROST_PROJECT_ID environment variable on the server, so no key ships in
// the page and visitors need none. Preprod only, and only the endpoints the
// app uses (Mesh's BlockfrostProvider and the Bollard client).

export const config = { runtime: "edge" };

const UPSTREAM = "https://cardano-preprod.blockfrost.io/api/v0";
const READS = [
  /^health$/,
  /^genesis$/,
  /^blocks\/(latest|[0-9a-f]{64}|\d{1,12})$/,
  /^epochs\/(latest|\d{1,6})\/parameters$/,
  /^addresses\/addr_test1[0-9a-z]{20,120}\/(utxos(\/[0-9a-z]{1,120})?|transactions)$/,
  /^accounts\/stake_test1[0-9a-z]{20,80}$/,
  /^assets\/[0-9a-f]{56,120}(\/addresses)?$/,
  /^assets\/policy\/[0-9a-f]{56}$/,
  /^txs\/[0-9a-f]{64}(\/utxos)?$/,
  /^scripts\/[0-9a-f]{56}(\/cbor|\/json)?$/,
];
const WRITES = [/^tx\/submit$/, /^utils\/txs\/evaluate(\/utxos)?$/];
const QUERY = new Set(["page", "count", "order"]);
const MAX_BODY = 64 * 1024;

export default async function handler(request) {
  const url = new URL(request.url);
  const path = (url.searchParams.get("path") ?? "").replace(/^\/+/, "");
  const allowed = request.method === "GET" ? READS : request.method === "POST" ? WRITES : null;
  if (!allowed) return reply(405, "Method not allowed");
  if (!allowed.some((re) => re.test(path))) return reply(404, "Not an endpoint this app uses");

  const key = (process.env.BLOCKFROST_PROJECT_ID ?? "").trim();
  if (!key.startsWith("preprod")) return reply(503, "This site has no preprod provider key configured");

  const query = new URLSearchParams();
  for (const [name, value] of url.searchParams) {
    if (QUERY.has(name) && /^[0-9a-z]{1,10}$/.test(value)) query.set(name, value);
  }
  const init = { method: request.method, headers: { project_id: key } };
  if (request.method === "POST") {
    const body = await request.arrayBuffer();
    if (body.byteLength > MAX_BODY) return reply(413, "Request too large");
    init.headers["content-type"] = request.headers.get("content-type") ?? "application/json";
    init.body = body;
  }

  let upstream;
  try {
    const qs = query.toString();
    upstream = await fetch(`${UPSTREAM}/${path}${qs ? `?${qs}` : ""}`, init);
  } catch {
    return reply(502, "Blockfrost did not answer");
  }
  const headers = new Headers({ "cache-control": "no-store" });
  const type = upstream.headers.get("content-type");
  if (type) headers.set("content-type", type);
  return new Response(upstream.body, { status: upstream.status, headers });
}

// Errors in Blockfrost's own shape, which Mesh knows how to report.
function reply(status, message) {
  return Response.json(
    { status_code: status, error: message, message },
    { status, headers: { "cache-control": "no-store" } },
  );
}
