import { isIP } from 'node:net';

/**
 * Which URLs the live check may fetch (ADR 0015). Only `http` and `https`, no user or password, and no host that is a loopback,
 * link-local, private or otherwise non-public address literal. A name that resolves to such an address is not caught here: on a
 * server the kernel unit's address deny list blocks it.
 */

const v4 = (host: string): number[] | undefined => {
  if (isIP(host) !== 4) return undefined;
  return host.split('.').map(Number);
};

/** True for an IPv4 address that is not a public one. */
export function privateV4(host: string): boolean {
  const o = v4(host);
  if (!o) return false;
  const [a, b] = o as [number, number, number, number];
  return (
    a === 0 || // this network
    a === 10 ||
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // shared address space (carrier NAT, also tailnets)
    (a === 169 && b === 254) || // link-local
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && o[2] === 0) || // IETF protocol assignments
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    a >= 224 // multicast and reserved
  );
}

/** The eight 16-bit groups of an IPv6 address written in hex groups (no dotted tail), or undefined. */
function expand(h: string): number[] | undefined {
  if (h.includes('.')) return undefined;
  const [head, tail] = h.split('::') as [string, string | undefined];
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const fill = tail === undefined ? 0 : 8 - left.length - right.length;
  const all = [...left, ...Array<string>(Math.max(fill, 0)).fill('0'), ...right];
  return all.length === 8 ? all.map((g) => parseInt(g, 16)) : undefined;
}

/** True for an IPv6 address that is not a public one, including an IPv4-mapped private address. */
export function privateV6(host: string): boolean {
  const h = host.toLowerCase();
  if (isIP(h) !== 6) return false;
  if (h === '::' || h === '::1') return true;
  // IPv4-mapped and IPv4-compatible forms, as the URL parser writes them (::ffff:7f00:1) or as dotted quads.
  const mapped = /^::(?:ffff:)?(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(h);
  if (mapped) {
    if (mapped[1]) return privateV4(mapped[1]);
    const hi = parseInt(mapped[2]!, 16);
    const lo = parseInt(mapped[3]!, 16);
    return privateV4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  // NAT64 (64:ff9b::/96) and 6to4 (2002::/16) carry an IPv4 address inside: judge that one. scan-forbidden: allow-addresses (prefixes, not hosts)
  const groups = expand(h);
  if (groups) {
    const embedded = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) return privateV4(embedded(groups[6]!, groups[7]!));
    if (groups[0] === 0x2002) return privateV4(embedded(groups[1]!, groups[2]!));
  }
  const first = parseInt(h.split(':')[0] || '0', 16);
  return (
    (first & 0xfe00) === 0xfc00 || // unique local fc00::/7
    (first & 0xffc0) === 0xfe80 || // link-local fe80::/10
    (first & 0xffc0) === 0xfec0 || // site-local fec0::/10 (deprecated, never public)
    (first & 0xff00) === 0xff00 // multicast
  );
}

/** Why this URL may not be fetched, or undefined when it may. */
export function refuseUrl(raw: unknown, allowPrivateHosts = false): string | undefined {
  if (typeof raw !== 'string' || raw === '') return 'no URL given';
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return `${JSON.stringify(raw)} is not a URL`;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return `${u.protocol} URLs are not checked, only http and https`;
  if (u.username || u.password) return 'a URL with a user or password in it is not checked';
  if (allowPrivateHosts) return undefined;
  // The URL parser has already turned 2130706433 and 0x7f.1 into 127.0.0.1, and keeps IPv6 in brackets.
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return `${u.hostname} is a loopback name`;
  if (privateV4(host) || privateV6(host)) return `${u.hostname} is not a public address`;
  return undefined;
}
