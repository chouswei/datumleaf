import type { HostLists } from './types.js';

export type HostVerdict = 'blocked' | 'allowed' | 'unknown' | 'invalid';

export function hostOf(url: string): string | undefined {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:') return undefined;
    return u.hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Distributor labels match whole dot-separated host labels; manufacturer entries match domain suffixes. */
export function classifyHost(url: string, lists: HostLists, extraAllowed: string[] = []): HostVerdict {
  const host = hostOf(url);
  if (!host) return 'invalid';
  const labels = host.split('.');
  if (lists.distributor_blocklist.some((t) => labels.includes(t))) return 'blocked';
  const allow = [...lists.manufacturer_allowlist, ...extraAllowed];
  if (allow.some((d) => host === d || host.endsWith('.' + d))) return 'allowed';
  return 'unknown';
}
