import { hostname, networkInterfaces } from 'node:os';

// Accept this machine's actual addresses and explicitly configured aliases.
// Do not accept arbitrary Host values or trust forwarded headers.
export function localHosts(extra = process.env.AUTOSTAGE_ALLOWED_HOSTS ?? '') {
  const addresses = Object.values(networkInterfaces()).flat().filter(Boolean).map(item => item.address.replace(/%.*$/, ''));
  return new Set(['localhost', '127.0.0.1', '::1', hostname(), ...addresses, ...extra.split(',')]
    .map(value => value.trim().toLowerCase()).filter(Boolean));
}

export function requestOrigin(authority, allowedHosts = localHosts()) {
  if (typeof authority !== 'string' || /[\s\/@\\?#]/.test(authority)) return null;
  try {
    const url = new URL('http://' + authority);
    if (url.username || url.password || !allowedHosts.has(url.hostname.replace(/^\[|\]$/g, '').toLowerCase())) return null;
    return url.origin;
  } catch { return null; }
}
