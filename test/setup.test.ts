// Runs the built CLI against a throwaway HOME and a local stand-in for artifact7.dev. Never touches the network.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = join(import.meta.dir, '..', 'dist', 'cli.js');
const LIVE_SKILL = '---\nname: artifact7\ndescription: live copy\n---\n\nlive\n';
let serveSkill = true;
// Codex edits its own config through the codex command; tests that add a Codex server need it installed.
const hasCodex = !!Bun.which('codex');
const server = Bun.serve({
  port: 0,
  fetch: (req) => (new URL(req.url).pathname === '/skill.md' && serveSkill ? new Response(LIVE_SKILL) : new Response('no', { status: 404 })),
});
const base = `http://localhost:${server.port}`;
afterAll(() => server.stop(true));

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'a7-setup-'));
  serveSkill = true;
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

// Async: the stand-in server runs in this process, so a blocking spawn would starve it.
async function run(...args: string[]) {
  const env: Record<string, string> = { PATH: process.env.PATH!, HOME: home, ARTIFACT7_URL: base };
  const p = Bun.spawn(['node', CLI, ...args], { env, cwd: home, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}
const file = (...p: string[]) => join(home, ...p);
const read = (...p: string[]) => readFileSync(file(...p), 'utf8');
function put(path: string, text: string) {
  mkdirSync(join(file(path), '..'), { recursive: true });
  writeFileSync(file(path), text);
}

test('installs the skill only into agents found on the machine', async () => {
  mkdirSync(file('.claude'));
  mkdirSync(file('.codex'));
  const r = await run('setup', '--yes');
  expect(r.code).toBe(0);
  expect(read('.claude/skills/artifact7/SKILL.md')).toBe(LIVE_SKILL);
  expect(read('.agents/skills/artifact7/SKILL.md')).toBe(LIVE_SKILL);
  expect(existsSync(file('.cursor'))).toBe(false);
  expect(existsSync(file('.claude.json'))).toBe(false); // no MCP without --mcp
  expect(existsSync(file('.codex/config.toml'))).toBe(false);
});

test.skipIf(!hasCodex)('--mcp adds the server and keeps everything else in the configs', async () => {
  mkdirSync(file('.codex'));
  put('.claude.json', JSON.stringify({ numStartups: 3, mcpServers: { other: { type: 'http', url: 'https://x' } } }, null, 2));
  put('.codex/config.toml', 'model = "gpt"\n\n[mcp_servers.other]\nurl = "https://x"  # keep me\n');
  put('.cursor/mcp.json', '{\n  // my servers\n  "mcpServers": {\n    "other": { "url": "https://x" },\n  }\n}\n');
  expect((await run('setup', '--mcp', '-y')).code).toBe(0);
  expect((await run('setup', '--mcp', '-y')).code).toBe(0); // twice: still one entry each

  const claude = JSON.parse(read('.claude.json'));
  expect(claude.numStartups).toBe(3);
  expect(claude.mcpServers).toEqual({ other: { type: 'http', url: 'https://x' }, artifact7: { type: 'http', url: `${base}/mcp` } });

  const toml = read('.codex/config.toml');
  expect(toml).toContain('url = "https://x"  # keep me');
  expect(toml.match(/\[mcp_servers\.artifact7\]/g)).toHaveLength(1);
  expect(toml.endsWith(`[mcp_servers.artifact7]\nurl = "${base}/mcp"\n`)).toBe(true);

  const cursor = read('.cursor/mcp.json');
  expect(cursor).toContain('// my servers');
  expect(cursor).toContain(`"artifact7": {\n      "url": "${base}/mcp"\n    }`);
});

test.skipIf(!hasCodex)('remove takes out only what setup added', async () => {
  put('.codex/config.toml', 'model = "gpt"\n\n[mcp_servers.other]\nurl = "https://x"\n');
  put('.cursor/mcp.json', '{ "mcpServers": { "other": { "url": "https://x" } } }');
  put('.agents/skills/other/SKILL.md', '---\nname: other\n---\n');
  expect((await run('setup', '--mcp', '-y')).code).toBe(0);
  put('.cursor/skills/artifact7/notes.txt', 'mine'); // the user's own file next to the skill

  const r = await run('remove', '-y');
  expect(r.code).toBe(0);
  expect(read('.codex/config.toml')).toBe('model = "gpt"\n\n[mcp_servers.other]\nurl = "https://x"\n');
  expect(JSON.parse(read('.cursor/mcp.json'))).toEqual({ mcpServers: { other: { url: 'https://x' } } });
  expect(existsSync(file('.agents/skills/artifact7'))).toBe(false);
  expect(existsSync(file('.cursor/skills/artifact7/SKILL.md'))).toBe(false);
  expect(read('.cursor/skills/artifact7/notes.txt')).toBe('mine');
  expect(read('.agents/skills/other/SKILL.md')).toContain('name: other');
});

test('a named agent is set up even when it is not found', async () => {
  expect((await run('setup', '--gemini', '--mcp', '-y')).code).toBe(0);
  expect(JSON.parse(read('.gemini/settings.json'))).toEqual({ mcpServers: { artifact7: { httpUrl: `${base}/mcp` } } });
  expect(existsSync(file('.claude'))).toBe(false);
});

test('falls back to the bundled skill when the site is unreachable', async () => {
  serveSkill = false;
  expect((await run('setup', '--claude', '-y')).code).toBe(0);
  const skill = read('.claude/skills/artifact7/SKILL.md');
  expect(skill.startsWith('---\nname: artifact7\n')).toBe(true);
  expect(skill).not.toBe(LIVE_SKILL);
});

test('never overwrites another skill or a broken config', async () => {
  put('.claude/skills/artifact7/SKILL.md', '---\nname: something-else\n---\n');
  put('.cursor/mcp.json', '{ not json');
  const r = await run('setup', '--claude', '--cursor', '--mcp', '-y');
  expect(r.code).toBe(1);
  expect(read('.claude/skills/artifact7/SKILL.md')).toContain('something-else');
  expect(read('.cursor/mcp.json')).toBe('{ not json');
  expect(r.err).toContain('not valid JSON');
  expect(r.err).toContain('another skill');
});

test('no agent found and none named: exit 1 with a pointer', async () => {
  const r = await run('setup', '-y');
  expect(r.code).toBe(1);
  expect(r.err).toContain('get-started.md');
});

test('unknown options are refused', async () => {
  expect((await run('setup', '--claud')).code).toBe(1);
});

test('a folder named setup in the current folder is never published', async () => {
  mkdirSync(file('setup'));
  const r = await run('setup', '-y');
  expect(r.code).toBe(1);
  expect(r.err).toContain('found no supported agent');
});

test.skipIf(!hasCodex)('follows symlinked configs and keeps their permissions', async () => {
  put('dotfiles/claude.json', '{ "mcpServers": {} }');
  symlinkSync(file('dotfiles/claude.json'), file('.claude.json'));
  put('.codex/config.toml', '[mcp_servers.gh]\nurl = "https://gh"\nhttp_headers = { Authorization = "Bearer secret" }\n');
  Bun.spawnSync(['chmod', '600', file('.codex/config.toml')]);
  expect((await run('setup', '--claude', '--codex', '--mcp', '-y')).code).toBe(0);
  expect(lstatSync(file('.claude.json')).isSymbolicLink()).toBe(true);
  expect(JSON.parse(read('dotfiles/claude.json')).mcpServers.artifact7.url).toBe(`${base}/mcp`);
  expect(statSync(file('.codex/config.toml')).mode & 0o777).toBe(0o600);
});

test('json: keeps an artifact7 entry pointing elsewhere, survives odd shapes', async () => {
  const mine = '{ "mcpServers": { "artifact7": { "url": "http://localhost:8787/mcp", "headers": { "x": "y" } } } }';
  put('.cursor/mcp.json', mine);
  expect((await run('setup', '--cursor', '--mcp', '-y')).code).toBe(1);
  expect((await run('remove', '--cursor', '-y')).code).toBe(1);
  expect(read('.cursor/mcp.json')).toBe(mine);

  put('.gemini/settings.json', '{ "mcpServers": null }');
  const r = await run('setup', '--gemini', '--mcp', '-y');
  expect(r.err).toContain('"mcpServers" is not an object');
  expect(read('.gemini/settings.json')).toBe('{ "mcpServers": null }');

  put('.copilot/mcp-config.json', '\uFEFF{ "mcpServers": {} }');
  expect((await run('setup', '--copilot', '--mcp', '-y')).code).toBe(0);
  expect(read('.copilot/mcp-config.json').startsWith('\uFEFF{')).toBe(true);
});

test('removing one agent keeps the shared skill for the others', async () => {
  mkdirSync(file('.codex'));
  mkdirSync(file('.config/opencode'), { recursive: true });
  expect((await run('setup', '-y')).code).toBe(0);
  const r = await run('remove', '--codex', '-y');
  expect(r.out).toContain('skill kept for OpenCode');
  expect(existsSync(file('.agents/skills/artifact7/SKILL.md'))).toBe(true);
  expect((await run('remove', '-y')).code).toBe(0);
  expect(existsSync(file('.agents/skills/artifact7'))).toBe(false);
});

test.skipIf(!hasCodex)('an unreadable config is never replaced', async () => {
  if (process.getuid?.() === 0) return; // root reads everything
  put('.codex/config.toml', '[mcp_servers.gh]\nurl = "https://gh"\nhttp_headers = { Authorization = "Bearer secret" }\n');
  put('.cursor/mcp.json', '{ "mcpServers": { "gh": {} } }');
  Bun.spawnSync(['chmod', '000', file('.codex/config.toml'), file('.cursor/mcp.json')]);
  const r = await run('setup', '--codex', '--cursor', '--mcp', '-y');
  Bun.spawnSync(['chmod', '600', file('.codex/config.toml'), file('.cursor/mcp.json')]);
  expect(r.code).toBe(1);
  expect(r.err).toContain('cannot read');
  expect(read('.codex/config.toml')).toBe('[mcp_servers.gh]\nurl = "https://gh"\nhttp_headers = { Authorization = "Bearer secret" }\n');
  expect(read('.cursor/mcp.json')).toBe('{ "mcpServers": { "gh": {} } }');
});

test.skipIf(!hasCodex)('an entry already pointing at us is left as the user has it', async () => {
  const codex = `[mcp_servers.artifact7]\nurl = "${base}/mcp"\nenabled = false\n\n[mcp_servers.artifact7.http_headers]\nx = "y"\n`;
  put('.codex/config.toml', codex);
  const oc = `{ "mcp": { "artifact7": { "type": "remote", "url": "${base}/mcp", "enabled": false } } }`;
  put('.config/opencode/opencode.json', oc);
  expect((await run('setup', '--codex', '--opencode', '--mcp', '-y')).code).toBe(0);
  expect(read('.codex/config.toml')).toBe(codex);
  expect(read('.config/opencode/opencode.json')).toBe(oc);
  expect((await run('remove', '--codex', '-y')).code).toBe(0);
  expect(read('.codex/config.toml')).toBe('');
});

test('a linked skill folder: removing one agent removes only its link', async () => {
  mkdirSync(file('.codex'));
  mkdirSync(file('.claude'));
  put('.agents/skills/artifact7/SKILL.md', '---\nname: artifact7\n---\n');
  mkdirSync(file('.claude/skills'), { recursive: true });
  symlinkSync(file('.agents/skills/artifact7'), file('.claude/skills/artifact7'));
  expect((await run('remove', '--claude', '-y')).code).toBe(0);
  expect(existsSync(file('.claude/skills/artifact7'))).toBe(false);
  expect(read('.agents/skills/artifact7/SKILL.md')).toContain('name: artifact7');
});

test('a link to a missing config is left alone', async () => {
  mkdirSync(file('.cursor'));
  symlinkSync(file('dotfiles/cursor-mcp.json'), file('.cursor/mcp.json'));
  const r = await run('setup', '--cursor', '--mcp', '-y');
  expect(r.code).toBe(1);
  expect(lstatSync(file('.cursor/mcp.json')).isSymbolicLink()).toBe(true);
});

test.skipIf(!hasCodex)('codex: an artifact7 server pointing elsewhere is left alone', async () => {
  const theirs = '[mcp_servers]\nartifact7 = { url = "http://localhost:8787/mcp" }  # mine\n';
  put('.codex/config.toml', theirs);
  const r = await run('setup', '--codex', '--mcp', '-y');
  expect(r.code).toBe(1);
  expect(r.err).toContain('pointing at http://localhost:8787/mcp');
  expect((await run('remove', '--codex', '-y')).code).toBe(1);
  expect(read('.codex/config.toml')).toBe(theirs);
});

test('codex: without the codex command, says how to add it by hand', async () => {
  mkdirSync(file('.codex'));
  const node = Bun.which('node')!;
  const p = Bun.spawn([node, CLI, 'setup', '--codex', '--mcp', '-y'], { env: { PATH: file('empty-bin'), HOME: home, ARTIFACT7_URL: base }, cwd: home, stderr: 'pipe' });
  const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
  expect(code).toBe(1);
  expect(err).toContain(`codex mcp add artifact7 --url ${base}/mcp`);
  expect(read('.agents/skills/artifact7/SKILL.md')).toBe(LIVE_SKILL); // the skill still lands
});

test('removing one agent keeps a skill another agent links to', async () => {
  mkdirSync(file('.codex'));
  mkdirSync(file('.claude/skills'), { recursive: true });
  put('.agents/skills/artifact7/SKILL.md', '---\nname: artifact7\n---\n');
  symlinkSync(file('.agents/skills/artifact7'), file('.claude/skills/artifact7'));
  const r = await run('remove', '--codex', '-y');
  expect(r.out).toContain('skill kept for Claude Code');
  expect(read('.claude/skills/artifact7/SKILL.md')).toContain('name: artifact7');
  // Everything removed: the link and its target both go.
  expect((await run('remove', '-y')).code).toBe(0);
  expect(existsSync(file('.agents/skills/artifact7'))).toBe(false);
  expect(lstatSync(file('.claude/skills/artifact7'), { throwIfNoEntry: false })).toBeUndefined();
  // A link left pointing at nothing is replaced on the next setup.
  symlinkSync(file('.agents/skills/gone'), file('.claude/skills/artifact7'));
  expect((await run('setup', '--claude', '-y')).code).toBe(0);
  expect(read('.claude/skills/artifact7/SKILL.md')).toBe(LIVE_SKILL);
});

test('remove without the codex command: nothing to do unless the config names artifact7', async () => {
  put('.codex/config.toml', 'model = "gpt"\n');
  const node = Bun.which('node')!;
  const go = async () => {
    const p = Bun.spawn([node, CLI, 'remove', '--codex', '-y'], { env: { PATH: file('empty-bin'), HOME: home, ARTIFACT7_URL: base }, cwd: home, stderr: 'pipe' });
    const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
    return { err, code };
  };
  expect((await go()).code).toBe(0);
  put('.codex/config.toml', `[mcp_servers.artifact7]\nurl = "${base}/mcp"\n`);
  const r = await go();
  expect(r.code).toBe(1);
  expect(r.err).toContain('delete [mcp_servers.artifact7]');
});

test('a read-only config is left alone', async () => {
  put('.cursor/mcp.json', '{}');
  Bun.spawnSync(['chmod', '444', file('.cursor/mcp.json')]);
  const r = await run('setup', '--cursor', '--mcp', '-y');
  expect(r.code).toBe(1);
  expect(r.err).toContain('read-only');
  expect(read('.cursor/mcp.json')).toBe('{}');
});

test('a linked shared skills folder stays while another agent reads it', async () => {
  mkdirSync(file('.codex'));
  mkdirSync(file('.config/opencode'), { recursive: true });
  put('dotfiles/artifact7/SKILL.md', '---\nname: artifact7\n---\n');
  mkdirSync(file('.agents/skills'), { recursive: true });
  symlinkSync(file('dotfiles/artifact7'), file('.agents/skills/artifact7'));
  const r = await run('remove', '--codex', '-y');
  expect(r.out).toContain('skill kept for OpenCode');
  expect(lstatSync(file('.agents/skills/artifact7')).isSymbolicLink()).toBe(true);
});
