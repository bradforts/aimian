import dns from 'node:dns/promises';
import net from 'node:net';

export interface SsrfOptions {
  allowlistOrigins: string[];
  domainAllowlist: string[];
  domainDenylist: string[];
  lookup?: (host: string) => Promise<string[]>;
}

function stripIpv6Brackets(host: string): string {
  if (host.startsWith('[') && host.endsWith(']')) {
    return host.slice(1, -1);
  }
  return host;
}

function normalizeDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/\.+$/, '');
}

function matchesDomain(host: string, domain: string): boolean {
  const normalized = normalizeDomain(domain);
  if (!normalized) return false;
  return host === normalized || host.endsWith(`.${normalized}`);
}

function normalizeOrigin(rawOrigin: string): string | null {
  try {
    return new URL(rawOrigin.trim()).origin;
  } catch {
    return null;
  }
}

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const num = Number(part);
    if (num < 0 || num > 255) return null;
    result = ((result << 8) | num) >>> 0;
  }
  return result;
}

function isBlockedIpv4Int(ip: number): boolean {
  const o1 = (ip >>> 24) & 0xff;
  const o2 = (ip >>> 16) & 0xff;

  if (o1 === 0) return true; // 0.0.0.0/8
  if (o1 === 10) return true; // 10.0.0.0/8
  if (o1 === 100 && o2 >= 64 && o2 <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (o1 === 127) return true; // 127.0.0.0/8 (loopback)
  if (o1 === 169 && o2 === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (o1 === 172 && o2 >= 16 && o2 <= 31) return true; // 172.16.0.0/12
  if (o1 === 192 && o2 === 168) return true; // 192.168.0.0/16
  if (o1 >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function parseIpv6Groups(rawIp: string): number[] | null {
  // Strip IPv6 zone ID if present (e.g. fe80::1%eth0)
  const zoneIdx = rawIp.indexOf('%');
  const ip = zoneIdx >= 0 ? rawIp.slice(0, zoneIdx) : rawIp;

  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (segStr: string): number[] | null => {
    if (segStr === '') return [];
    const tokens = segStr.split(':');
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.includes('.')) {
        // Dotted IPv4 tail is only valid as the final token
        if (i !== tokens.length - 1) return null;
        const ipv4 = parseIpv4ToUint32(token);
        if (ipv4 === null) return null;
        groups.push((ipv4 >>> 16) & 0xffff, ipv4 & 0xffff);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(token)) return null;
        groups.push(parseInt(token, 16));
      }
    }
    return groups;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSegmentList(doubleColonParts[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const head = parseSegmentList(doubleColonParts[0]);
  const tail = parseSegmentList(doubleColonParts[1]);
  if (!head || !tail) return null;
  const missing = 8 - (head.length + tail.length);
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

function isBlockedIp(rawIp: string): boolean {
  const ip = stripIpv6Brackets(rawIp.trim());
  const ipVersion = net.isIP(ip.split('%')[0]);
  if (ipVersion === 4) {
    const ipv4 = parseIpv4ToUint32(ip);
    return ipv4 === null || isBlockedIpv4Int(ipv4);
  }
  if (ipVersion === 6) {
    const groups = parseIpv6Groups(ip);
    if (!groups) return true;

    const allZeroPrefix96 =
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0;

    // :: (unspecified) or ::1 (loopback)
    if (allZeroPrefix96 && groups[6] === 0 && (groups[7] === 0 || groups[7] === 1)) {
      return true;
    }

    // ::ffff:0:0/96 (IPv4-mapped IPv6)
    if (
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0xffff
    ) {
      const mappedIpv4 = ((groups[6] << 16) | groups[7]) >>> 0;
      return isBlockedIpv4Int(mappedIpv4);
    }

    // ::/96 deprecated IPv4-compatible IPv6
    if (allZeroPrefix96 && (groups[6] !== 0 || groups[7] > 1)) {
      const embeddedIpv4 = ((groups[6] << 16) | groups[7]) >>> 0;
      return isBlockedIpv4Int(embeddedIpv4);
    }

    // 64:ff9b::/96 NAT64 well-known prefix
    if (
      groups[0] === 0x0064 &&
      groups[1] === 0xff9b &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0
    ) {
      const embeddedIpv4 = ((groups[6] << 16) | groups[7]) >>> 0;
      return isBlockedIpv4Int(embeddedIpv4);
    }

    // fc00::/7 (Unique Local Addresses)
    if ((groups[0] & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (Link-local)
    if ((groups[0] & 0xffc0) === 0xfe80) return true;
    // ff00::/8 (Multicast)
    if ((groups[0] & 0xff00) === 0xff00) return true;

    return false;
  }

  return true;
}

async function defaultLookup(host: string): Promise<string[]> {
  const entries = await dns.lookup(host, { all: true });
  return entries.map((entry) => entry.address);
}

/**
 * Validates that an outbound URL uses HTTP(S), passes domain allow/deny rules, and does not
 * resolve to blocked private, loopback, link-local, CGNAT, or IPv6-mapped internal addresses
 * unless explicitly permitted by `allowlistOrigins`.
 */
export async function assertOutboundUrlAllowed(rawUrl: string, opts: SsrfOptions): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid outbound URL: ${rawUrl}`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Disallowed outbound URL protocol: ${url.protocol}`);
  }

  const host = normalizeDomain(stripIpv6Brackets(url.hostname));
  if (!host) {
    throw new Error('Outbound URL must include a hostname');
  }

  for (const denied of opts.domainDenylist) {
    if (matchesDomain(host, denied)) {
      throw new Error(`Outbound host is denied: ${host}`);
    }
  }

  if (opts.domainAllowlist.length > 0) {
    const allowed = opts.domainAllowlist.some((entry) => matchesDomain(host, entry));
    if (!allowed) {
      throw new Error(`Outbound host not in domain allowlist: ${host}`);
    }
  }

  const originAllowlist = new Set(
    opts.allowlistOrigins.map(normalizeOrigin).filter((v): v is string => v !== null),
  );
  if (originAllowlist.has(url.origin)) {
    return url;
  }

  const addresses =
    net.isIP(host) !== 0
      ? [host]
      : await (opts.lookup ?? defaultLookup)(host);

  if (addresses.length === 0) {
    throw new Error(`SSRF blocked: DNS lookup returned no addresses for ${host}`);
  }

  for (const addr of addresses) {
    if (isBlockedIp(addr)) {
      throw new Error(`SSRF blocked: disallowed target IP ${addr} for host ${host}`);
    }
  }

  return url;
}
