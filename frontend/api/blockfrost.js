// The hosted app's chain access: a narrow Blockfrost proxy. The page calls
// /api/blockfrost/<endpoint>; this adds a provider key held in the server's
// environment, so no key ships in the page and visitors need none. The key is
// the API key of a Demeter Blockfrost port (DEMETER_API_KEY) or a Blockfrost
// project id (BLOCKFROST_PROJECT_ID). Preprod only, and only the endpoints the
// app uses (Mesh's BlockfrostProvider and the Bollard client).

export const config = { runtime: "edge" };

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

  const provider = upstream();
  if (!provider) return reply(503, "This site has no preprod provider key configured");
  if (!(await onPreprod(provider))) return reply(503, "This site's provider key is refused, or is not for preprod");

  const query = new URLSearchParams();
  for (const [name, value] of url.searchParams) {
    if (QUERY.has(name) && /^[0-9a-z]{1,10}$/.test(value)) query.set(name, value);
  }
  const init = { method: request.method, headers: { ...provider.headers } };
  if (request.method === "POST") {
    const body = await request.arrayBuffer();
    if (body.byteLength > MAX_BODY) return reply(413, "Request too large");
    init.headers["content-type"] = request.headers.get("content-type") ?? "application/json";
    init.body = body;
  }

  let answer;
  try {
    const qs = query.toString();
    answer = await fetch(`${provider.base}/${path}${qs ? `?${qs}` : ""}`, init);
  } catch {
    return reply(502, "The chain provider did not answer");
  }
  const headers = new Headers({ "cache-control": "no-store" });
  const type = answer.headers.get("content-type");
  if (type) headers.set("content-type", type);
  return new Response(answer.body, { status: answer.status, headers });
}

// Where to send a call, and how to authenticate it. A Blockfrost project id
// names its network in its prefix and only works on that network's host. A
// Demeter key answers with its own port's network whatever the host name
// says, so the first call checks it against preprod's network magic.
const DEMETER = "https://cardano-preprod.blockfrost-m1.dmtr.host";
const PREPROD_MAGIC = 1;
const checked = new Set();

function upstream() {
  const blockfrost = (process.env.BLOCKFROST_PROJECT_ID ?? "").trim();
  if (blockfrost.startsWith("preprod")) {
    return { base: "https://cardano-preprod.blockfrost.io/api/v0", headers: { project_id: blockfrost }, check: false };
  }
  const demeter = (process.env.DEMETER_API_KEY ?? "").trim();
  if (/^[\w-]{8,256}$/.test(demeter)) {
    return { base: DEMETER, headers: { project_id: demeter }, check: true };
  }
  return null;
}

async function onPreprod(provider) {
  if (!provider.check) return true;
  const key = provider.headers.project_id;
  if (checked.has(key)) return true;
  try {
    const genesis = await fetch(`${provider.base}/genesis`, { headers: { ...provider.headers } });
    if (!genesis.ok) return false;
    const { network_magic } = await genesis.json();
    if (network_magic !== PREPROD_MAGIC) return false;
  } catch {
    return false;
  }
  checked.add(key);
  return true;
}

// Errors in Blockfrost's own shape, which Mesh knows how to report.
function reply(status, message) {
  return Response.json(
    { status_code: status, error: message, message },
    { status, headers: { "cache-control": "no-store" } },
  );
}
