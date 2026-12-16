import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';

/** Return a currently assigned, non-link-local IPv4 address for LAN links. */
export function getPreferredLanAddress(): string | undefined {
  const candidates: Array<{ name: string; address: string }> = [];
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if ((entry.family === 'IPv4' || (entry.family as string | number) === 4) && !entry.internal && isIPv4(entry.address) && !entry.address.startsWith('169.254.')) {
        candidates.push({ name, address: entry.address });
      }
    }
  }
  return candidates.find(({ name }) => name === 'en0')?.address ?? candidates[0]?.address;
}

/** Fall back to all interfaces when a saved, interface-specific address moved networks. */
export function refreshStaleListenerHost(host: string): string {
  if (!host || host === '0.0.0.0' || host === '::' || host === 'localhost') return host;
  const stillAssigned = Object.values(networkInterfaces()).some((entries) =>
    (entries ?? []).some((entry) => entry.address.split('%')[0] === host),
  );
  return stillAssigned ? host : '0.0.0.0';
}

function isPrivateIPv4(address: string): boolean {
  if (!isIPv4(address)) return false;
  const octets = address.split('.').map(Number);
  return octets[0] === 10 ||
    (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
    (octets[0] === 192 && octets[1] === 168);
}

/**
 * A private address saved on one Wi-Fi network is not a useful guest address
 * after the Mac moves to another. In the native app, replace only that stale
 * LAN address with the current interface address; preserve public hostnames,
 * explicit loopback URLs, and a private IP that is still assigned locally.
 */
export function refreshStaleNativeLanUrl(value: string | undefined): string | undefined {
  if (process.env.WEBGLOW_DESKTOP_NATIVE !== '1' || !value) return value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return value;
  }
  const oldAddress = url.hostname.replace(/^\[|\]$/g, '');
  if (!isPrivateIPv4(oldAddress)) return value;
  const stillAssigned = Object.values(networkInterfaces()).some((entries) =>
    (entries ?? []).some((entry) => entry.address === oldAddress),
  );
  if (stillAssigned) return value;
  const currentAddress = getPreferredLanAddress();
  if (currentAddress) url.hostname = currentAddress;
  return url.toString().replace(/\/$/, '');
}
