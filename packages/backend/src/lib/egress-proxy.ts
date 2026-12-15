// Resolve abroad for outbound proxy traffic, then CONNECT to the checked address. Local getaddrinfo
// can spend 20 s on a blocked name and occupy the lookup pool for unrelated images. Letting the proxy
// resolve an unchecked name instead would allow DNS rebinding into this host or its private network.
import net from "node:net";
import { Agent, Client, ProxyAgent, request, type Dispatcher } from "undici";
import { isBlockedAddress } from "./url.ts";

// HTTP/2 idle-socket cleanup can emit an unhandled stream error after a request has finished.
// Apply the same protocol restriction to destinations, DNS-over-HTTPS and TLS proxy connections.
export const OUTBOUND_HTTP_OPTIONS = { allowH2: false } as const;

type Resolve = (hostname: string) => Promise<string[]>;
export type EgressResolver = Resolve;
type ConnectOptions<T> = Omit<Dispatcher.ConnectOptions<T>, "origin">;
type ConnectCallback<T> = (error: Error | null, data: Dispatcher.ConnectData<T>) => void;

class PinnedProxyClient extends Client {
  private readonly resolve: Resolve;
  constructor(origin: URL, options: object, resolve: Resolve) {
    super(origin, options);
    this.resolve = resolve;
  }

  override connect<T = null>(options: ConnectOptions<T>): Promise<Dispatcher.ConnectData<T>>;
  override connect<T = null>(options: ConnectOptions<T>, callback: ConnectCallback<T>): void;
  override connect<T = null>(options: ConnectOptions<T>, callback?: ConnectCallback<T>): Promise<Dispatcher.ConnectData<T>> | void {
    const work = this.connectPublic(options);
    if (!callback) return work;
    void work.then((data) => callback(null, data), (error: Error) => callback(error, undefined as never));
  }

  private async connectPublic<T>(options: ConnectOptions<T>): Promise<Dispatcher.ConnectData<T>> {
    const target = new URL(`http://${options.path}`);
    const host = target.hostname.replace(/^\[|\]$/g, "");
    const addresses = net.isIP(host) ? [host] : await this.resolve(host);
    if (!addresses.length || addresses.some(isBlockedAddress)) throw new Error(`Blocked proxy address for ${host}`);
    const address = addresses.find((a) => net.isIP(a) === 4) ?? addresses[0]!;
    // Only the CONNECT authority changes: ProxyAgent still uses the original host for TLS/SNI and
    // the HTTP Host header. The proxy never resolves the untrusted hostname a second time.
    const authority = `${net.isIP(address) === 6 ? `[${address}]` : address}:${target.port || 80}`;
    return super.connect({ ...options, path: authority, headers: { ...options.headers, host: authority } });
  }
}

export function createEgressProxy(proxyUrl: string, resolve: Resolve, factory?: Agent.Options["factory"]): ProxyAgent {
  return new ProxyAgent({ uri: proxyUrl, ...OUTBOUND_HTTP_OPTIONS, proxyTls: OUTBOUND_HTTP_OPTIONS,
    proxyTunnel: true, factory, clientFactory: (origin, options) => new PinnedProxyClient(origin, options, resolve) });
}

type LookupOptions = { all?: boolean; family?: number };
type LookupCallback = (error: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void;

/**
 * Direct transport for the names the egress proxy skips (domestic domains, address literals and the
 * deployment's verified hosts). A local resolver on a fake-IP network answers 198.18.0.0/15 or an
 * fdfe: address for every name, so the address the guard checked comes from the DNS service over the
 * proxy and is pinned: the socket dials it, and no second lookup can substitute another address.
 */
export function createPinnedDirectAgent(resolve: Resolve, factory?: Agent.Options["factory"]): Agent {
  const lookup = (hostname: string, options: LookupOptions | number, callback: LookupCallback): void => {
    const opts = typeof options === "number" ? { family: options } : options;
    const done = (error: NodeJS.ErrnoException | null, address = "", family = 0) =>
      callback(error, opts?.all ? (address ? [{ address, family }] : []) : address, family);
    const literal = net.isIP(hostname);
    if (literal) { done(null, hostname, literal); return; }
    resolve(hostname).then(
      (addresses) => {
        if (!addresses.length || addresses.some(isBlockedAddress)) {
          done(Object.assign(new Error(`Blocked address for ${hostname}`), { code: "EBLOCKED" }));
          return;
        }
        const family = opts?.family ?? 0;
        const records = addresses.filter((a) => !family || net.isIP(a) === family).map((address) => ({ address, family: net.isIP(address) }));
        if (!records.length) { done(Object.assign(new Error(`No address for ${hostname}`), { code: "ENOTFOUND" })); return; }
        if (opts?.all) callback(null, records);
        else callback(null, records[0]!.address, records[0]!.family);
      },
      (error: NodeJS.ErrnoException) => done(error),
    );
  };
  return new Agent({ ...OUTBOUND_HTTP_OPTIONS, factory, connect: { lookup: lookup as never } });
}

/**
 * The fixed DNS service is reached through the same outbound proxy, never the system resolver. A name
 * the DNS service does not know (a private host) falls back to the system resolver: that is the only
 * answer its own service has, and the guard checks it like any other address.
 */
export function createEgressResolver(proxyUrl: string, fallback?: Resolve): Resolve {
  const dns = new ProxyAgent({ uri: proxyUrl, ...OUTBOUND_HTTP_OPTIONS, proxyTls: OUTBOUND_HTTP_OPTIONS, maxResponseSize: 64 * 1024 });
  const cache = new Map<string, { addresses: string[]; until: number }>();
  const pending = new Map<string, Promise<string[]>>();
  return (host) => {
    const cached = cache.get(host);
    if (cached && cached.until > Date.now()) return Promise.resolve(cached.addresses);
    let work = pending.get(host);
    if (!work) {
      work = (async () => {
        const signal = AbortSignal.timeout(5_000);
        const records = (await Promise.all(["A", "AAAA"].map(async (type) => {
          const url = new URL("https://cloudflare-dns.com/dns-query");
          url.search = new URLSearchParams({ name: host, type }).toString();
          const res = await request(url, { dispatcher: dns, signal, headers: { accept: "application/dns-json" } });
          if (res.statusCode !== 200) { await res.body.dump(); throw new Error(`DNS upstream ${res.statusCode}`); }
          const data = await res.body.json() as { Status?: number; Answer?: Array<{ type: number; data: string; TTL: number }> };
          if (data.Status !== 0) throw new Error(`DNS lookup failed for ${host}`);
          return (data.Answer ?? []).filter((a) => a.type === 1 || a.type === 28);
        }))).flat();
        const addresses = records.map((r) => r.data);
        if (!addresses.length || addresses.some(isBlockedAddress)) throw new Error(`Blocked proxy address for ${host}`);
        cache.delete(host);
        if (cache.size >= 256) cache.delete(cache.keys().next().value!);
        cache.set(host, { addresses, until: Date.now() + Math.max(0, Math.min(60, ...records.map((r) => r.TTL || 0))) * 1000 });
        return addresses;
      })().catch(async (error: unknown) => {
        // The DNS service does not know this name (a private host): the system resolver answers it.
        if (!fallback) throw error;
        return fallback(host);
      }).finally(() => pending.delete(host));
      pending.set(host, work);
    }
    return work;
  };
}
