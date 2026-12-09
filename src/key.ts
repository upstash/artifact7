// The key `artifact7 login` saves. For artifact7.dev it is ~/.artifact7/key holding only the key, so curl can send it
// with -H "Authorization: Bearer $(cat ~/.artifact7/key)". A key from another server (ARTIFACT7_URL) is kept under
// that server's name, so it is only ever sent back to the server that issued it.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_BASE = 'https://artifact7.dev';

export const keyDir = () => join(homedir(), '.artifact7');

export function keyFile(base: string): string {
  return join(keyDir(), base === DEFAULT_BASE ? 'key' : `key-${encodeURIComponent(base)}`);
}

/** The saved key for this server, or undefined when not signed in. */
export function readKey(base: string): string | undefined {
  try {
    const key = readFileSync(keyFile(base), 'utf8').trim();
    return /^a7k_[a-z2-9]{40}$/.test(key) ? key : undefined;
  } catch {
    return undefined;
  }
}

export const authHeader = (key: string | undefined): Record<string, string> => (key ? { authorization: `Bearer ${key}` } : {});
