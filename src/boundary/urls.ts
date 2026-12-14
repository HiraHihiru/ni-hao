import { isIP } from 'node:net';

export function isPublicIp(address: string): boolean {
  if (isIP(address) === 4) {
    const bytes = address.split('.').map(Number);
    const blocked: ReadonlyArray<readonly [readonly number[], number]> = [
      [[0], 8], [[10], 8], [[100, 64], 10], [[127], 8], [[169, 254], 16],
      [[172, 16], 12], [[192, 0, 0], 24], [[192, 0, 2], 24], [[192, 31, 196], 24],
      [[192, 52, 193], 24], [[192, 88, 99], 24], [[192, 168], 16], [[192, 175, 48], 24],
      [[198, 18], 15], [[198, 51, 100], 24], [[203, 0, 113], 24], [[224], 3],
    ];
    return !blocked.some(([prefix, bits]) => cidrMatch(bytes, prefix, bits));
  }
  if (isIP(address) !== 6) return false;
  const bytes = ipv6Bytes(address);
  if (!bytes || !cidrMatch(bytes, [0x20], 3)) return false;
  return !cidrMatch(bytes, [0x20, 0x01, 0x00], 23) &&
    !cidrMatch(bytes, [0x20, 0x01, 0x0d, 0xb8], 32) &&
    !cidrMatch(bytes, [0x20, 0x02], 16) &&
    !cidrMatch(bytes, [0x3f, 0xfe], 16) && !cidrMatch(bytes, [0x3f, 0xff, 0x00], 20);
}

export function isDnsPollutionIp(address: string): boolean {
  if (isIP(address) !== 6) return false;
  const bytes = ipv6Bytes(address);
  return Boolean(bytes && cidrMatch(bytes, [0x20, 0x01, 0x00, 0x00], 32));
}

function cidrMatch(value: readonly number[], prefix: readonly number[], bits: number): boolean {
  for (let bit = 0; bit < bits; bit++) {
    if (((value[Math.floor(bit / 8)] ?? 0) >> (7 - bit % 8) & 1) !== ((prefix[Math.floor(bit / 8)] ?? 0) >> (7 - bit % 8) & 1)) return false;
  }
  return true;
}

function ipv6Bytes(address: string): number[] | undefined {
  const halves = address.toLowerCase().split('::');
  if (halves.length > 2) return undefined;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const expand = (part: string): string[] => {
    if (!part.includes('.')) return [part];
    const octets = part.split('.').map(Number);
    return [((octets[0]! << 8) | octets[1]!).toString(16), ((octets[2]! << 8) | octets[3]!).toString(16)];
  };
  const groups = [...left.flatMap(expand), ...Array(Math.max(0, 8 - left.flatMap(expand).length - right.flatMap(expand).length)).fill('0'), ...right.flatMap(expand)];
  if (groups.length !== 8) return undefined;
  return groups.flatMap((group) => { const value = Number.parseInt(group, 16); return [value >> 8, value & 255]; });
}

function literalUrls(question: string): string[] {
  return (question.match(/https:\/\/[^\s<>"'`，。！？；、（）【】「」《》]+/giu) ?? []).map(value => {
    let clean = value.replace(/[.,!?;:]+$/u, '');
    while (clean.endsWith(')') && (clean.match(/\)/gu)?.length ?? 0) > (clean.match(/\(/gu)?.length ?? 0)) clean = clean.slice(0, -1);
    while (clean.endsWith(']') && (clean.match(/\]/gu)?.length ?? 0) > (clean.match(/\[/gu)?.length ?? 0)) clean = clean.slice(0, -1);
    return clean;
  });
}

export function requestedUrls(question: string): string[] {
  const urls = new Set<string>();
  for (const literal of literalUrls(question)) {
    if (literal.length > 4000) continue;
    try {
      const url = new URL(literal);
      const host = url.hostname.toLowerCase().replace(/\.$/u, '');
      const ip = host.replace(/^\[|\]$/gu, '');
      if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || (isIP(ip) && !isPublicIp(ip))) continue;
      url.hash = '';
      if (url.href.length > 4000) continue;
      urls.add(url.href);
      if (urls.size === 2) break;
    } catch {}
  }
  return [...urls];
}
