// Loaded into the command `understudy exec` runs (NODE_OPTIONS=--import). Some SDKs (Stripe's,
// for one) build their own https.Agent, which ignores the proxy settings Node reads from the
// environment. This sends every https request for a simulated host through a proxy-aware agent,
// whatever agent the caller picked, so nothing meant for a simulator reaches the real service.
import https from "node:https";

const hosts = new Set((process.env.UNDERSTUDY_HOSTS ?? "").split(",").filter(Boolean));
const agent = new https.Agent({ keepAlive: true, proxyEnv: process.env });

// Entries starting with "." match any subdomain (".atlassian.net").
const simulated = (host) => hosts.has(host) || [...hosts].some((h) => h.startsWith(".") && host.endsWith(h));

function hostOf(target) {
  if (typeof target === "string") return new URL(target).hostname;
  if (target instanceof URL) return target.hostname;
  return String(target?.hostname ?? target?.host ?? "").split(":")[0];
}

function route(original) {
  return function (...args) {
    const [first, second] = args;
    if (simulated(hostOf(first))) {
      const isUrl = typeof first === "string" || first instanceof URL;
      if (isUrl && second && typeof second === "object") args[1] = { ...second, agent };
      else if (isUrl) args.splice(1, 0, { agent });
      else args[0] = { ...first, agent };
    }
    return original.apply(this, args);
  };
}

https.request = route(https.request);
https.get = route(https.get);
