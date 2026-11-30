// An HTTPS proxy that sends calls for real vendor hosts (api.stripe.com, slack.com, ...) to the
// simulators, so code runs unchanged: no base URL to swap. It terminates TLS with certificates
// from a local certificate authority that only the child process trusts, and only for the hosts
// below. Every other host is tunneled through untouched, or refused with `strict`.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createSecureContext, TLSSocket, type SecureContext } from "node:tls";
import forge from "node-forge";
import type { Sim } from "./core/sim.ts";

const PRELOAD = resolve(dirname(fileURLToPath(import.meta.url)), "..", "hook", "preload.mjs");

/** Vendor API hosts and the simulator that answers for each. */
export const HOSTS: Record<string, string> = {
  "api.stripe.com": "stripe",
  "slack.com": "slack",
  "api.github.com": "github",
  "api.resend.com": "resend",
  "api.notion.com": "notion",
  "api.airtable.com": "airtable",
  "api.anthropic.com": "anthropic",
  "api.linear.app": "linear",
  "us.i.posthog.com": "posthog",
  "eu.i.posthog.com": "posthog",
  "app.posthog.com": "posthog",
  "s3.amazonaws.com": "s3",
  "s3.us-east-1.amazonaws.com": "s3",
  "gmail.googleapis.com": "gmail",
  "www.googleapis.com": "drive",
  ".atlassian.net": "jira",
  "api.clerk.com": "clerk",
  "api.dropboxapi.com": "dropbox",
  "content.dropboxapi.com": "dropbox",
  "api-m.paypal.com": "paypal",
  "api-m.sandbox.paypal.com": "paypal",
  "api.lob.com": "lob",
  ".okta.com": "okta",
  ".myshopify.com": "shopify",
  "quickbooks.api.intuit.com": "quickbooks",
  "sandbox-quickbooks.api.intuit.com": "quickbooks",
  "external-api.kalshi.com": "kalshi",
  "api.elections.kalshi.com": "kalshi",
  "demo-api.kalshi.co": "kalshi",
  "graph.microsoft.com": "word",
};

/** The simulator for a host: an exact entry, or a ".suffix" entry such as ".atlassian.net". */
export function simFor(host: string): string | undefined {
  if (HOSTS[host]) return HOSTS[host];
  const suffix = Object.keys(HOSTS).find((k) => k.startsWith(".") && host.endsWith(k));
  return suffix ? HOSTS[suffix] : undefined;
}

export interface Ca {
  certPem: string;
  keyPem: string;
  certPath: string;
}

/** Load the local CA from `dir`, or create it (RSA 2048, valid 5 years) the first time. */
export function loadCa(dir = process.env.UNDERSTUDY_CA_DIR ?? join(homedir(), ".understudy", "ca")): Ca {
  const certPath = join(dir, "understudy-ca.pem");
  const keyPath = join(dir, "understudy-ca-key.pem");
  if (existsSync(certPath) && existsSync(keyPath)) return { certPem: readFileSync(certPath, "utf8"), keyPem: readFileSync(keyPath, "utf8"), certPath };
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = `01${forge.util.bytesToHex(forge.random.getBytesSync(8))}`;
  cert.validity.notBefore = new Date(Date.now() - 86_400_000);
  cert.validity.notAfter = new Date(Date.now() + 5 * 365 * 86_400_000);
  const name = [
    { name: "commonName", value: "understudy local CA" },
    { name: "organizationName", value: "understudy (local only)" },
  ];
  cert.setSubject(name);
  cert.setIssuer(name);
  cert.setExtensions([
    { name: "basicConstraints", cA: true, critical: true },
    { name: "keyUsage", keyCertSign: true, cRLSign: true, critical: true },
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  mkdirSync(dir, { recursive: true });
  const certPem = forge.pki.certificateToPem(cert);
  const keyPem = forge.pki.privateKeyToPem(keys.privateKey);
  writeFileSync(certPath, certPem);
  writeFileSync(keyPath, keyPem, { mode: 0o600 });
  return { certPem, keyPem, certPath };
}

/** Leaf certificates per host, signed by the CA. All leaves share one key pair. */
function leafFactory(ca: Ca) {
  const caCert = forge.pki.certificateFromPem(ca.certPem);
  const caKey = forge.pki.privateKeyFromPem(ca.keyPem);
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const keyPem = forge.pki.privateKeyToPem(keys.privateKey);
  const cache = new Map<string, SecureContext>();
  return (host: string) => {
    const hit = cache.get(host);
    if (hit) return hit;
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = `02${forge.util.bytesToHex(forge.random.getBytesSync(8))}`;
    cert.validity.notBefore = new Date(Date.now() - 86_400_000);
    cert.validity.notAfter = new Date(Date.now() + 365 * 86_400_000);
    cert.setSubject([{ name: "commonName", value: host }]);
    cert.setIssuer(caCert.subject.attributes);
    cert.setExtensions([
      { name: "basicConstraints", cA: false },
      { name: "keyUsage", digitalSignature: true, keyEncipherment: true, critical: true },
      { name: "extKeyUsage", serverAuth: true },
      { name: "subjectAltName", altNames: [{ type: 2, value: host }] },
    ]);
    cert.sign(caKey, forge.md.sha256.create());
    const ctx = createSecureContext({ key: keyPem, cert: forge.pki.certificateToPem(cert) });
    cache.set(host, ctx);
    return ctx;
  };
}

/** Forward one decrypted request to the simulator that owns its host. */
function forward(sims: Map<string, Sim>, req: IncomingMessage, res: ServerResponse, host: string) {
  const sim = sims.get(simFor(host) ?? "");
  if (!sim) {
    res.writeHead(502, { "content-type": "text/plain" });
    res.end(`understudy proxy: no simulator is running for ${host}`);
    return;
  }
  const upstream = httpRequest({ host: "127.0.0.1", port: sim.port, method: req.method, path: req.url, headers: { ...req.headers, host: `127.0.0.1:${sim.port}` } }, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers);
    r.pipe(res);
  });
  upstream.on("error", (e) => {
    res.writeHead(502, { "content-type": "text/plain" });
    res.end(`understudy proxy: ${e.message}`);
  });
  req.pipe(upstream);
}

export interface ProxyOptions {
  ca: Ca;
  port?: number;
  /** Refuse hosts no simulator answers for, instead of tunneling them. */
  strict?: boolean;
}

export async function startProxy(sims: Map<string, Sim>, o: ProxyOptions): Promise<{ server: Server; port: number }> {
  const leaf = leafFactory(o.ca);
  // Decrypted requests from CONNECT tunnels arrive here; the tunnel's host decides the simulator.
  const inner = createServer((req, res) => forward(sims, req, res, (req.socket as TLSSocket & { tunnelHost: string }).tunnelHost));
  const refuse = (host: string) => `understudy proxy: ${host} isn't simulated, and strict mode refuses other hosts`;
  const server = createServer((req, res) => {
    // Plain-HTTP proxy requests carry an absolute URL.
    let url: URL;
    try {
      url = new URL(req.url ?? "");
    } catch {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("understudy proxy: send requests through it as a proxy (absolute URLs or CONNECT)");
      return;
    }
    if (simFor(url.hostname)) {
      req.url = url.pathname + url.search;
      return forward(sims, req, res, url.hostname);
    }
    res.writeHead(o.strict ? 403 : 502, { "content-type": "text/plain" });
    res.end(o.strict ? refuse(url.hostname) : "understudy proxy: plain HTTP to other hosts isn't forwarded");
  });
  server.on("connect", (req, socket, head) => {
    const [host, port] = String(req.url ?? "").split(":");
    if (simFor(host)) {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      const tls = new TLSSocket(socket, { isServer: true, secureContext: leaf(host), SNICallback: (name, cb) => cb(null, leaf(simFor(name) ? name : host)) });
      (tls as TLSSocket & { tunnelHost: string }).tunnelHost = host;
      if (head?.length) tls.unshift(head);
      tls.on("error", () => socket.destroy());
      inner.emit("connection", tls);
      return;
    }
    if (o.strict) {
      socket.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\n${refuse(host)}`);
      return;
    }
    const out = connect(Number(port || 443), host, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) out.write(head);
      out.pipe(socket);
      socket.pipe(out);
    });
    out.on("error", () => socket.destroy());
    socket.on("error", () => out.destroy());
  });
  const port = await new Promise<number>((ok, fail) => {
    server.once("error", fail);
    server.listen(o.port ?? 0, "127.0.0.1", () => ok((server.address() as { port: number }).port));
  });
  return { server, port };
}

/** Environment that sends a child process's HTTPS traffic through the proxy. */
export function proxyEnv(port: number, ca: Ca): Record<string, string> {
  const url = `http://127.0.0.1:${port}`;
  return {
    HTTPS_PROXY: url,
    HTTP_PROXY: url,
    https_proxy: url,
    http_proxy: url,
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
    // Node 24 honours the proxy variables in fetch and https only with this set.
    NODE_USE_ENV_PROXY: "1",
    // Node adds this CA to its trust store; it doesn't replace the system ones.
    NODE_EXTRA_CA_CERTS: ca.certPath,
    // The preload routes SDKs that bring their own https.Agent through the proxy too.
    UNDERSTUDY_HOSTS: Object.keys(HOSTS).join(","),
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(PRELOAD).href}`.trim(),
  };
}
