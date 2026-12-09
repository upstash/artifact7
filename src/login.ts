// `artifact7 login` and `artifact7 logout`. Signing in is optional: it makes the pages your agents publish yours, so
// their plain link works for changes and `read` with no link lists them. A device login, so it works over SSH too.
import { spawn } from 'node:child_process';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { authHeader, keyDir, keyFile, readKey } from './key';
import { mcpSignIn } from './setup';

const out = (s: string) => process.stdout.write(s + '\n');
const err = (s: string) => process.stderr.write(s + '\n');

async function post(base: string, path: string, body: unknown, key?: string): Promise<{ status: number; data: Record<string, any> }> {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeader(key) },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(20_000),
  });
  return { status: res.status, data: ((await res.json().catch(() => ({}))) as Record<string, any>) ?? {} };
}

/** Opens the link in a browser where there is one to open; over SSH it just prints. */
function openBrowser(url: string) {
  if (process.env.SSH_CONNECTION && !process.env.DISPLAY && process.platform !== 'darwin') return;
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  } catch {}
}

/**
 * Edit links the skill saved: one read with each makes the page ours, if nobody owns it yet. Returns how many were read
 * (gone pages count as done) and how many could not be read now (rate limited, or no answer).
 */
async function claimSaved(base: string, key: string): Promise<{ read: number; skipped: number }> {
  let text: string;
  try {
    text = await readFile(join(keyDir(), 'links.jsonl'), 'utf8');
  } catch {
    return { read: 0, skipped: 0 };
  }
  const edits = new Set<string>();
  for (const line of text.split('\n')) {
    try {
      const e = JSON.parse(line).editLink;
      // Only this server's own edit links: the key goes nowhere else.
      if (typeof e === 'string' && e.startsWith(`${base}/`) && /[?&]edit=[a-z2-9]{32}(?:&|$)/.test(e)) edits.add(e);
    } catch {}
  }
  let read = 0;
  let skipped = 0;
  for (const link of edits) {
    const r = await post(base, '/api/read', { link }, key).catch(() => null);
    if (r?.status === 200) read++;
    else if (!r || r.status === 429 || r.status >= 500) skipped++;
  }
  return { read, skipped };
}

export async function login(base: string): Promise<number> {
  const start = await post(base, '/api/login', {}).catch((e) => ({ status: 0, data: { error: (e as Error).message } as Record<string, any> }));
  if (start.status !== 201) {
    err(`artifact7: could not start a login: ${start.data.error ?? `HTTP ${start.status}`}`);
    return 1;
  }
  const { code, poll } = start.data as { code: string; poll: string };
  // The page to open is ours to build: a link from the answer never reaches the browser opener.
  if (!/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(String(code))) {
    err('artifact7: could not start a login: unexpected answer from the server');
    return 1;
  }
  const link = `${base}/login?code=${code}`;
  const interval = Math.max(1, Number(start.data.interval) || 3) * 1000;
  const until = Date.now() + (Number(start.data.expiresIn) || 600) * 1000;
  out(`Open this link and sign in. Connect only if it shows the code ${code}:\n\n  ${link}\n`);
  openBrowser(link);
  out('Waiting for you to connect...');
  let key = '';
  let email = '';
  while (!key) {
    if (Date.now() > until) {
      err('artifact7: the login expired. Run artifact7 login again.');
      return 1;
    }
    await new Promise((r) => setTimeout(r, interval));
    const r = await post(base, '/api/login/poll', { poll }).catch(() => null);
    if (!r || r.status === 429 || r.status >= 500) continue;
    if (r.status !== 200) {
      err(`artifact7: ${r.data.error ?? `HTTP ${r.status}`}`);
      return 1;
    }
    if (r.data.status === 'ok') {
      key = String(r.data.key);
      email = String(r.data.email ?? '');
    }
  }
  // A key from an earlier login on this machine stops working: one key per machine and server.
  const old = readKey(base);
  await mkdir(keyDir(), { recursive: true, mode: 0o700 });
  await writeFile(keyFile(base), key + '\n', { mode: 0o600 });
  await chmod(keyFile(base), 0o600);
  if (old && old !== key) await post(base, '/api/logout', {}, old).catch(() => {});
  out(`Signed in${email ? ` as ${email}` : ''}. Key saved in ${keyFile(base).replace(process.env.HOME ?? '\0', '~')}.`);
  const { read, skipped } = await claimSaved(base, key);
  if (read) out(`Opened ${read} saved edit link${read === 1 ? '' : 's'} from ~/.artifact7/links.jsonl: those artifacts are yours now, unless someone owned them already.`);
  if (skipped) err(`artifact7: ${skipped} saved edit link${skipped === 1 ? '' : 's'} could not be opened now; run artifact7 login again later to claim ${skipped === 1 ? 'it' : 'them'}.`);
  const { done, left } = await mcpSignIn(base, key);
  for (const l of done) out(l);
  for (const l of left) err(`artifact7: ${l}`);
  if (done.length) out('Restart open agent sessions to sign their artifact7 MCP server in.');
  return 0;
}

export async function logout(base: string): Promise<number> {
  const key = readKey(base);
  if (key) {
    const r = await post(base, '/api/logout', {}, key).catch(() => null);
    // Already revoked (from the dashboard) is fine: the key is gone either way.
    if (!r || (r.status !== 200 && r.status !== 401)) err(`artifact7: could not reach ${base} to revoke the key; it is deleted here. Sign out your agents at ${base}/me to revoke it.`);
  }
  await rm(keyFile(base), { force: true });
  const { done, left } = await mcpSignIn(base, undefined);
  for (const l of done) out(l);
  for (const l of left) err(`artifact7: ${l}`);
  out(key ? 'Signed out.' : 'Not signed in.');
  return 0;
}
