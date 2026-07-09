import os from 'node:os';

/** Virtual adapters (Hyper-V, WSL, Docker) hand out addresses no LAN peer can
 *  reach. Rank them last rather than dropping them — on a host that has nothing
 *  else they are still better than advertising loopback. */
function isVirtual(name: string): boolean {
  return /vEthernet|WSL|Hyper-V|Docker|VirtualBox|VMware|Loopback/i.test(name);
}

/** The first LAN-routable IPv4 of this host, or undefined if there is none. */
export function lanAddress(): string | undefined {
  const candidates: { addr: string; virtual: boolean }[] = [];
  for (const [name, infos] of Object.entries(os.networkInterfaces())) {
    for (const info of infos ?? []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      candidates.push({ addr: info.address, virtual: isVirtual(name) });
    }
  }
  candidates.sort((a, b) => Number(a.virtual) - Number(b.virtual));
  return candidates[0]?.addr;
}

/** Absolute base URL a client can actually dial.
 *
 *  MCP tools never see the incoming request, so they cannot echo back the host
 *  the caller used — we reconstruct it. A wildcard bind (`0.0.0.0` / `::`) is
 *  not dialable, so it is replaced by this host's LAN address; everything else
 *  is taken at face value. */
export function resolveBaseUrl(host: string, port: number): string {
  const wildcard = host === '0.0.0.0' || host === '::' || host === '';
  const h = wildcard ? (lanAddress() ?? '127.0.0.1') : host;
  const bracketed = h.includes(':') ? `[${h}]` : h;
  return `http://${bracketed}:${port}`;
}
