// Minimal stand-in for the yaci-cli admin server (port 10000), used by the
// manual devnet fallback (scripts/manual-devnet.sh) on machines where
// yaci-cli's own port check misreports free ports as busy and refuses to
// start the devnet.
//
// Serves only what the devnet test seam needs:
//   GET  /local-cluster/api/admin/devnet/tip   -> node tip (from the indexer)
//   POST /local-cluster/api/addresses/topup    -> fund an address from the
//        genesis UTxO via cardano-cli, returning once the tx is in a block
//   GET  /devnet/genesis/download              -> zip of the genesis files
//   GET  /devnet/genesis/{era}                 -> one genesis file
//
// Env: YACI_CLUSTER (cluster dir), CARDANO_CLI (binary path),
//      INDEXER_URL (default http://localhost:8080/api/v1/), PORT (10000).
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const cluster = process.env.YACI_CLUSTER;
const cli = process.env.CARDANO_CLI ?? "cardano-cli";
const indexer = (process.env.INDEXER_URL ?? "http://localhost:8080/api/v1/").replace(/\/?$/, "/");
const port = Number(process.env.PORT ?? 10000);
const socket = join(cluster, "node", "node.sock");
const genesisDir = join(cluster, "node", "genesis");

function cliJson(args) {
  const out = execFileSync(cli, args, { encoding: "utf-8" });
  return JSON.parse(out);
}

function queryUtxos(address) {
  const outFile = join(cluster, "topup-utxos.json");
  execFileSync(cli, [
    "query", "utxo", "--address", address,
    "--testnet-magic", "42", "--socket-path", socket, "--out-file", outFile,
  ]);
  return JSON.parse(readFileSync(outFile, "utf-8"));
}

async function latestBlock() {
  const res = await fetch(`${indexer}blocks/latest`, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`indexer HTTP ${res.status}`);
  return res.json();
}

let cachedGenesisAddr = null;
function genesisAddress() {
  if (!cachedGenesisAddr) {
    cachedGenesisAddr = execFileSync(cli, [
      "address", "build",
      "--payment-verification-key-file", join(cluster, "utxo-keys", "utxo1.vkey"),
      "--testnet-magic", "42",
    ], { encoding: "utf-8" }).trim();
  }
  return cachedGenesisAddr;
}

function fund(address, adaAmount) {
  const lovelace = BigInt(Math.round(adaAmount * 1_000_000));
  const genesisAddr = genesisAddress();
  const utxos = queryUtxos(genesisAddr);
  const entries = Object.entries(utxos)
    .map(([ref, v]) => ({ ref, lovelace: BigInt(v.value.lovelace) }))
    .sort((a, b) => (a.lovelace > b.lovelace ? -1 : 1));
  const input = entries.find((e) => e.lovelace > lovelace + 2_000_000n);
  if (!input) throw new Error("no genesis UTxO large enough to fund topup");
  const bodyFile = join(cluster, "topup-body.json");
  const signedFile = join(cluster, "topup-signed.json");
  execFileSync(cli, [
    "conway", "transaction", "build",
    "--tx-in", input.ref,
    "--tx-out", `${address}+${lovelace}`,
    "--change-address", genesisAddr,
    "--testnet-magic", "42", "--socket-path", socket,
    "--out-file", bodyFile,
  ]);
  execFileSync(cli, [
    "conway", "transaction", "sign", "--tx-body-file", bodyFile,
    "--signing-key-file", join(cluster, "utxo-keys", "utxo1.skey"),
    "--testnet-magic", "42", "--out-file", signedFile,
  ]);
  const txidOut = execFileSync(cli, [
    "conway", "transaction", "txid", "--tx-file", signedFile,
  ], { encoding: "utf-8" }).trim();
  const txHash = txidOut.startsWith("{") ? JSON.parse(txidOut).txhash : txidOut;
  execFileSync(cli, [
    "conway", "transaction", "submit", "--tx-file", signedFile,
    "--testnet-magic", "42", "--socket-path", socket,
  ]);
  return txHash;
}

async function waitForTx(txHash, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${indexer}txs/${txHash}`, { signal: AbortSignal.timeout(5000) });
      if (res.ok) return;
    } catch { /* not indexed yet */ }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`topup tx ${txHash} not in a block within ${timeoutMs}ms`);
}

let topupQueue = Promise.resolve();

const server = createServer(async (req, res) => {
  const path = (req.url ?? "").split("?")[0].replace(/\/$/, "");
  const send = (code, body, type = "application/json") => {
    res.writeHead(code, { "Content-Type": type });
    res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  };
  try {
    if (req.method === "GET" && path.endsWith("/local-cluster/api/admin/devnet/tip")) {
      const block = await latestBlock();
      return send(200, { tips: [{ nodeName: "node-1", blockNumber: block.height ?? 0 }] });
    }
    if (req.method === "POST" && path.endsWith("/local-cluster/api/addresses/topup")) {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const { address, adaAmount } = JSON.parse(raw);
      // Serialize topups: overlapping requests would build on the same
      // genesis UTxO and all but one would fail at submit.
      console.log(`topup request: ${address} ${adaAmount} ADA`);
      const run = topupQueue.then(async () => {
        const txHash = fund(address, Number(adaAmount));
        console.log(`topup submitted: ${txHash}`);
        await waitForTx(txHash);
        console.log(`topup landed: ${txHash}`);
        return txHash;
      });
      topupQueue = run.catch(() => {});
      const txHash = await run;
      return send(200, { txHash });
    }
    if (req.method === "GET" && path.endsWith("/devnet/genesis/download")) {
      const { execFileSync: exec } = await import("node:child_process");
      const zip = exec("zip", ["-q", "-j", "-", ...["byron", "shelley", "alonzo", "conway"].map((e) => join(genesisDir, `${e}-genesis.json`))]);
      return send(200, zip, "application/zip");
    }
    const era = path.match(/\/devnet\/genesis\/(byron|shelley|alonzo|conway)$/);
    if (req.method === "GET" && era) {
      return send(200, readFileSync(join(genesisDir, `${era[1]}-genesis.json`), "utf-8"));
    }
    return send(404, { error: `no shim route for ${req.method} ${path}` });
  } catch (err) {
    return send(500, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(port, () => console.log(`admin-shim listening on :${port} (cluster ${cluster})`));
