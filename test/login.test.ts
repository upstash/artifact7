// `artifact7 login` and `logout` against a throwaway HOME and a local stand-in for artifact7.dev. Never touches the network.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = join(import.meta.dir, '..', 'dist', 'cli.js');
const KEY = `a7k_${'k'.repeat(40)}`;
const EDIT = (base: string) => `${base}/old-page-abcdefghjk?edit=${'e'.repeat(32)}`;
let polls = 0;
let code = 'ABCD-EFGH';
let seen: { path: string; auth: string | null; body: any }[] = [];
const server = Bun.serve({
  port: 0,
  async fetch(req): Promise<Response> {
    const path = new URL(req.url).pathname;
    const body = await req.json().catch(() => null);
    seen.push({ path, auth: req.headers.get('authorization'), body });
    // The link in the answer is never opened or shown: the CLI builds its own from the code.
    if (path === '/api/login') return Response.json({ code, link: 'https://elsewhere.example/phish', poll: 'p'.repeat(32), expiresIn: 60, interval: 1 }, { status: 201 });
    if (path === '/api/login/poll') return Response.json(++polls < 2 ? { status: 'pending' } : { status: 'ok', key: KEY, email: 'ana@example.com' });
    if (path === '/api/logout') return Response.json({ ok: true });
    // A saved edit link whose read is rate limited is skipped, and said so.
    if (path === '/api/read') return body?.link?.includes('busy-page') ? Response.json({ error: 'Too many requests.' }, { status: 429 }) : Response.json({ link: 'x' });
    if (path === '/api/publish') return Response.json({ link: `${base.replace('//localhost', '//new.localhost')}` });
    return new Response('no', { status: 404 });
  },
});
const base = `http://localhost:${server.port}`;
afterAll(() => server.stop(true));

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'a7-login-'));
  polls = 0;
  code = 'ABCD-EFGH';
  seen = [];
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

// SSH_CONNECTION without DISPLAY: login prints the link instead of opening a browser.
async function run(args: string[], url = base) {
  const env: Record<string, string> = { PATH: process.env.PATH!, HOME: home, ARTIFACT7_URL: url, SSH_CONNECTION: '1 2 3 4' };
  const p = Bun.spawn(['node', CLI, ...args], { env, cwd: home, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}
const file = (...p: string[]) => join(home, ...p);
const keyPath = () => file('.artifact7', `key-${encodeURIComponent(base)}`);

test('login: saves the key privately, claims saved pages, signs the MCP entries in; logout undoes it', async () => {
  mkdirSync(file('.claude'));
  mkdirSync(file('.codex'));
  expect((await run(['setup', '-y'])).code).toBe(0);
  mkdirSync(file('.artifact7'), { recursive: true });
  writeFileSync(
    file('.artifact7', 'links.jsonl'),
    [
      JSON.stringify({ editLink: EDIT(base) }),
      JSON.stringify({ editLink: `${base}/busy-page-abcdefghjk?edit=${'e'.repeat(32)}` }),
      JSON.stringify({ editLink: EDIT('https://elsewhere.example') }),
      'not json',
    ].join('\n') + '\n',
  );

  const r = await run(['login']);
  expect(r.code).toBe(0);
  expect(r.out).toContain(`${base}/login?code=ABCD-EFGH`);
  expect(r.out + r.err).not.toContain('elsewhere.example');
  expect(r.out).toContain('Signed in as ana@example.com');
  expect(readFileSync(keyPath(), 'utf8').trim()).toBe(KEY);
  expect(statSync(keyPath()).mode & 0o777).toBe(0o600);
  // Only this server's edit links are read, with the key; one rate limited is not counted, and said so.
  const claims = seen.filter((s) => s.path === '/api/read');
  expect(claims.map((c) => c.body.link)).toEqual([EDIT(base), `${base}/busy-page-abcdefghjk?edit=${'e'.repeat(32)}`]);
  expect(claims[0]!.auth).toBe(`Bearer ${KEY}`);
  expect(r.out).toContain('Opened 1 saved edit link');
  expect(r.err).toContain('1 saved edit link could not be opened now');
  expect(JSON.parse(readFileSync(file('.claude.json'), 'utf8')).mcpServers.artifact7.headers).toEqual({ Authorization: `Bearer ${KEY}` });
  expect(readFileSync(file('.codex/config.toml'), 'utf8')).toContain(`Authorization = "Bearer ${KEY}"`);
  // Every file holding the key is for its owner's eyes only.
  expect(statSync(file('.claude.json')).mode & 0o777).toBe(0o600);
  expect(statSync(file('.codex/config.toml')).mode & 0o777).toBe(0o600);

  // Signed in, publish carries the key; pointed at another server, it does not.
  writeFileSync(file('a.html'), '<p>hi</p>');
  seen = [];
  expect((await run(['a.html'])).code).toBe(0);
  expect(seen.find((s) => s.path === '/api/publish')!.auth).toBe(`Bearer ${KEY}`);
  seen = [];
  await run(['a.html'], base.replace('localhost', '127.0.0.1'));
  expect(seen.find((s) => s.path === '/api/publish')!.auth).toBeNull();

  seen = [];
  const o = await run(['logout']);
  expect(o.code).toBe(0);
  expect(seen.find((s) => s.path === '/api/logout')!.auth).toBe(`Bearer ${KEY}`);
  expect(existsSync(keyPath())).toBe(false);
  expect(JSON.parse(readFileSync(file('.claude.json'), 'utf8')).mcpServers.artifact7).toEqual({ type: 'http', url: `${base}/mcp` });
  expect(readFileSync(file('.codex/config.toml'), 'utf8')).not.toContain('Authorization');
  expect(o.out).toContain('MCP signed out');

  // Nothing signed in: nothing to sign out, and no agent is said to be.
  const again = await run(['logout']);
  expect(again.out).not.toContain('MCP signed out');
  expect(again.out).toContain('Not signed in.');
});

test('login refuses a code it cannot show safely', async () => {
  code = 'ab"; rm -rf ~';
  const r = await run(['login']);
  expect(r.code).toBe(1);
  expect(r.out).not.toContain('rm -rf');
});

test('signed in: a link with --set goes as a visitor write unless it touches owner/ keys', async () => {
  mkdirSync(file('.artifact7'), { recursive: true });
  writeFileSync(keyPath(), KEY + '\n', { mode: 0o600 });
  const link = `${base}/old-page-abcdefghjk`;
  expect((await run([link, '--set', 'votes/a=1', '--password', 'hunter2'])).code).toBe(0);
  const visit = seen.find((s) => s.path === '/api/publish')!.body;
  expect(visit).toMatchObject({ link, password: 'hunter2', set: { 'votes/a': 1 } });
  expect(visit.edit).toBeUndefined();
  seen = [];
  expect((await run([link, '--set', 'owner/x=1'])).code).toBe(0);
  const own = seen.find((s) => s.path === '/api/publish')!.body;
  expect(own).toMatchObject({ edit: link, set: { 'owner/x': 1 } });
  expect(own.link).toBeUndefined();
});

test('setup while signed in writes the header', async () => {
  mkdirSync(file('.artifact7'), { recursive: true });
  writeFileSync(keyPath(), KEY + '\n', { mode: 0o600 });
  mkdirSync(file('.cursor'));
  expect((await run(['setup', '-y'])).code).toBe(0);
  expect(JSON.parse(readFileSync(file('.cursor/mcp.json'), 'utf8')).mcpServers.artifact7.headers).toEqual({ Authorization: `Bearer ${KEY}` });
});

test('login and logout take no options', async () => {
  expect((await run(['login', '--x'])).code).not.toBe(0);
  expect((await run(['logout', 'now'])).code).not.toBe(0);
  expect(seen.length).toBe(0);
});
