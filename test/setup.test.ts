// Runs the built CLI against a throwaway HOME and a local stand-in for artifact7.dev. Never touches the network.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = join(import.meta.dir, '..', 'dist', 'cli.js');
const LIVE_SKILL = '---\nname: artifact7\ndescription: live copy\n---\n\nlive\n';
let serveSkill = true;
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
  const r = await run('setup', '--no-mcp', '--yes');
  expect(r.code).toBe(0);
  expect(read('.claude/skills/artifact7/SKILL.md')).toBe(LIVE_SKILL);
  expect(read('.agents/skills/artifact7/SKILL.md')).toBe(LIVE_SKILL);
  expect(existsSync(file('.cursor'))).toBe(false);
  expect(existsSync(file('.claude.json'))).toBe(false); // no MCP with --no-mcp
  expect(existsSync(file('.codex/config.toml'))).toBe(false);
  expect(read('.claude/rules/artifact7.md')).toStartWith('<!-- artifact7 -->\n## Artifact7\n');
  expect(read('.codex/AGENTS.md')).toMatch(/^<!-- artifact7 -->\n## Artifact7\n[\s\S]*\n<!-- artifact7 -->\n$/);
});

test('setup adds the MCP server by default', async () => {
  mkdirSync(file('.claude'));
  expect((await run('setup', '-y')).code).toBe(0);
  expect(JSON.parse(read('.claude.json')).mcpServers.artifact7).toEqual({ type: 'http', url: `${base}/mcp` });
});

test('--mcp adds the server and keeps everything else in the configs', async () => {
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

test('remove takes out only what setup added', async () => {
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

test('follows symlinked configs and keeps their permissions', async () => {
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

test('an unreadable config is never replaced', async () => {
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

test('an entry already pointing at us is left as the user has it', async () => {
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

test('codex: an artifact7 server pointing elsewhere is left alone', async () => {
  const theirs = '[mcp_servers."artifact7"]  # mine\nurl = "http://localhost:8787/mcp"\n';
  put('.codex/config.toml', theirs);
  const r = await run('setup', '--codex', '--mcp', '-y');
  expect(r.code).toBe(1);
  expect(r.err).toContain('pointing at http://localhost:8787/mcp');
  expect((await run('remove', '--codex', '-y')).code).toBe(1);
  expect(read('.codex/config.toml')).toBe(theirs);
  // Named in a form setup does not edit (an inline table, a dotted key): left alone too.
  for (const t of ['[mcp_servers]\nartifact7 = { url = "http://localhost:8787/mcp" }\n', 'mcp_servers.artifact7.url = "http://x"\n']) {
    put('.codex/config.toml', t);
    const r2 = await run('setup', '--codex', '--mcp', '-y');
    expect(r2.code).toBe(1);
    expect(r2.err).toContain('does not edit');
    expect(read('.codex/config.toml')).toBe(t);
  }
});

test('codex: no codex command needed; the table is cut out with its subtables, the rest byte for byte', async () => {
  const before = '# my config\r\nmodel = "gpt"\r\n\r\n[mcp_servers.other]\r\nurl = "https://x"\r\n';
  put('.codex/config.toml', before);
  const node = Bun.which('node')!;
  const go = async (...args: string[]) => {
    const p = Bun.spawn([node, CLI, ...args], { env: { PATH: file('empty-bin'), HOME: home, ARTIFACT7_URL: base }, cwd: home, stderr: 'pipe' });
    const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
    return { err, code };
  };
  expect((await go('setup', '--codex', '--mcp', '-y')).code).toBe(0);
  expect(read('.codex/config.toml')).toBe(`${before}\r\n[mcp_servers.artifact7]\r\nurl = "${base}/mcp"\r\n`);
  put('.codex/config.toml', read('.codex/config.toml') + '\r\n[mcp_servers.artifact7.http_headers]\r\nx = "y"\r\n\r\n[profiles.fast]\r\nmodel = "mini"\r\n');
  expect((await go('remove', '--codex', '-y')).code).toBe(0);
  expect(read('.codex/config.toml')).toBe(`${before}\r\n[profiles.fast]\r\nmodel = "mini"\r\n`);
  expect((await go('remove', '--codex', '-y')).code).toBe(0); // nothing left to remove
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
  expect((await run('setup', '--opencode', '--mcp', '-y')).code).toBe(0); // OpenCode is set up, so it keeps the skill
  const r = await run('remove', '--codex', '-y');
  expect(r.out).toContain('skill kept for OpenCode');
  expect(lstatSync(file('.agents/skills/artifact7')).isSymbolicLink()).toBe(true);
});

test('the rule: appended to the context file the agent reads, kept once, removed leaving the user text', async () => {
  put('.codex/AGENTS.md', '# Mine\n\nBe brief.\n');
  put('.pi/agent/CLAUDE.md', '# Pi notes\n'); // Pi reads one file per folder: this one, since there is no AGENTS.md
  expect((await run('setup', '--codex', '--pi', '-y')).code).toBe(0);
  expect((await run('setup', '--codex', '--pi', '-y')).code).toBe(0); // twice: one section
  const codex = read('.codex/AGENTS.md');
  expect(codex.startsWith('# Mine\n\nBe brief.\n\n<!-- artifact7 -->\n## Artifact7\n')).toBe(true);
  expect(codex.match(/<!-- artifact7 -->/g)).toHaveLength(2);
  expect(read('.pi/agent/CLAUDE.md')).toContain('<!-- artifact7 -->');
  expect(existsSync(file('.pi/agent/AGENTS.md'))).toBe(false);
  expect((await run('remove', '--codex', '--pi', '-y')).code).toBe(0);
  expect(read('.codex/AGENTS.md')).toBe('# Mine\n\nBe brief.\n');
  expect(read('.pi/agent/CLAUDE.md')).toBe('# Pi notes\n');
  // A file that held only the rule goes with it.
  expect((await run('setup', '--copilot', '-y')).code).toBe(0);
  expect((await run('remove', '--copilot', '-y')).code).toBe(0);
  expect(existsSync(file('.copilot/AGENTS.md'))).toBe(false);
});

test('codex reads AGENTS.override.md when it exists, so the rule goes there', async () => {
  put('.codex/AGENTS.override.md', 'override\n');
  expect((await run('setup', '--codex', '-y')).code).toBe(0);
  expect(read('.codex/AGENTS.override.md')).toContain('## Artifact7');
  expect(existsSync(file('.codex/AGENTS.md'))).toBe(false);
});

test('rule files: frontmatter where the agent wants it, another rule named artifact7 is left alone', async () => {
  expect((await run('setup', '--cursor', '--vscode', '-y')).code).toBe(0);
  expect(read('.cursor/rules/artifact7.mdc')).toStartWith('---\nalwaysApply: true\n---\n\n<!-- artifact7 -->\n## Artifact7');
  expect(read('.config/Code/User/prompts/artifact7.instructions.md')).toStartWith('---\napplyTo: "**"\n---\n\n<!-- artifact7 -->\n');
  put('.claude/rules/artifact7.md', 'my own rule\n');
  const r = await run('setup', '--claude', '-y');
  expect(r.code).toBe(1);
  expect(r.err).toContain('another rule');
  expect(read('.claude/rules/artifact7.md')).toBe('my own rule\n');
  expect((await run('remove', '--cursor', '-y')).code).toBe(0);
  expect(existsSync(file('.cursor/rules/artifact7.mdc'))).toBe(false);
});

test('Gemini CLI and Antigravity share GEMINI.md: one section, kept while either is set up', async () => {
  put('.gemini/settings.json', '{}');
  mkdirSync(file('.gemini/antigravity'), { recursive: true });
  const r = await run('setup', '--mcp', '-y');
  expect(r.code).toBe(0);
  expect(read('.gemini/GEMINI.md').match(/<!-- artifact7 -->/g)).toHaveLength(2);
  expect(JSON.parse(read('.gemini/config/mcp_config.json'))).toEqual({ mcpServers: { artifact7: { serverUrl: `${base}/mcp` } } });
  expect(read('.gemini/config/skills/artifact7/SKILL.md')).toBe(LIVE_SKILL);
  const r2 = await run('remove', '--gemini', '-y');
  expect(r2.out).toContain('rule kept for Antigravity');
  expect(read('.gemini/GEMINI.md')).toContain('## Artifact7');
  expect((await run('remove', '-y')).code).toBe(0);
  expect(existsSync(file('.gemini/GEMINI.md'))).toBe(false);
});

test('Devin, Pi, --t3 and the hidden VS Code Insiders', async () => {
  mkdirSync(file('.config/Code - Insiders/User'), { recursive: true });
  mkdirSync(file('.config/devin'), { recursive: true });
  const r = await run('setup', '--mcp', '-y');
  expect(r.out).toContain('Devin');
  expect(r.out).not.toContain('Insiders'); // found only when named
  expect(JSON.parse(read('.config/devin/mcp_config.json'))).toEqual({ mcpServers: { artifact7: { transport: 'http', url: `${base}/mcp` } } });
  expect(read('.config/devin/skills/artifact7/SKILL.md')).toBe(LIVE_SKILL);
  expect((await run('setup', '--vscode-insiders', '--pi', '--mcp', '-y')).code).toBe(0);
  expect(JSON.parse(read('.config/Code - Insiders/User/mcp.json'))).toEqual({ servers: { artifact7: { type: 'http', url: `${base}/mcp` } } });
  expect(JSON.parse(read('.pi/agent/mcp.json'))).toEqual({ mcpServers: { artifact7: { url: `${base}/mcp`, exposure: 'direct' } } });
  const t3 = await run('setup', '--t3', '-y');
  expect(t3.code).toBe(0);
  expect(t3.out).toContain('Claude Code');
  expect(t3.out).toContain('Codex');
  expect(read('.claude/rules/artifact7.md')).toContain('## Artifact7');
});

test('Insiders blocks removal only once set up; comments above the next table stay; near names and commented-out tables', async () => {
  mkdirSync(file('.config/Code - Insiders/User'), { recursive: true });
  mkdirSync(file('.codex'));
  expect((await run('setup', '-y')).code).toBe(0);
  expect((await run('remove', '-y')).code).toBe(0);
  expect(existsSync(file('.agents/skills/artifact7'))).toBe(false);
  expect((await run('setup', '--codex', '--vscode-insiders', '-y')).code).toBe(0);
  expect((await run('remove', '--codex', '-y')).out).toContain('skill kept for VS Code Insiders');

  const tail = '# Linear, token in env\n[mcp_servers.linear]\nurl = "https://l"\n';
  put('.codex/config.toml', `model = "x"\n\n[mcp_servers.artifact7]\nurl = "${base}/mcp"\n\n${tail}`);
  expect((await run('remove', '--codex', '-y')).code).toBe(0);
  expect(read('.codex/config.toml')).toBe(`model = "x"\n\n${tail}`);

  for (const t of ['[mcp_servers.artifact7-local]\nurl = "http://l"\n', '# [mcp_servers.artifact7]\n# url = "http://old"\n']) {
    put('.codex/config.toml', t);
    expect((await run('setup', '--codex', '--mcp', '-y')).code).toBe(0);
    expect(read('.codex/config.toml')).toBe(`${t}\n[mcp_servers.artifact7]\nurl = "${base}/mcp"\n`);
  }
  put('.codex/config.toml', 'mcp_servers = { other = { url = "https://x" } }\n');
  const r = await run('setup', '--codex', '--mcp', '-y');
  expect(r.code).toBe(1);
  expect(r.err).toContain('inline table');
});

test('a blank AGENTS.override.md is skipped; Antigravity alone takes its rule with it', async () => {
  put('.codex/AGENTS.override.md', '\n');
  put('.codex/AGENTS.md', 'mine\n');
  expect((await run('setup', '--codex', '-y')).code).toBe(0);
  expect(read('.codex/AGENTS.override.md')).toBe('\n');
  expect(read('.codex/AGENTS.md')).toContain('## Artifact7');

  put('.gemini/settings.json', '{}'); // Gemini CLI installed, never set up
  expect((await run('setup', '--antigravity', '-y')).code).toBe(0);
  expect((await run('remove', '--antigravity', '-y')).code).toBe(0);
  expect(existsSync(file('.gemini/GEMINI.md'))).toBe(false);
});

test('hand-edited Codex table, notes at the end, installed-but-not-set-up agents, Insiders remove, moved override', async () => {
  const notes = '# Linear, my notes\n[mcp_servers.linear]\nurl = "https://l"\n';
  put('.codex/config.toml', `model = "x"\n\n[mcp_servers.artifact7]\n\nurl = "${base}/mcp"\n# off for now\n\nenabled = false\n\n\n${notes}`);
  expect((await run('remove', '--codex', '-y')).code).toBe(0);
  expect(read('.codex/config.toml')).toBe(`model = "x"\n\n${notes}`);
  put('.codex/config.toml', 'model = "x"\n');
  expect((await run('setup', '--codex', '--mcp', '-y')).code).toBe(0);
  put('.codex/config.toml', read('.codex/config.toml') + '\n# parked:\n# [mcp_servers.linear]\n');
  expect((await run('remove', '--codex', '-y')).code).toBe(0);
  expect(read('.codex/config.toml')).toBe('model = "x"\n\n# parked:\n# [mcp_servers.linear]\n');
  put('.codex/config.toml', `[mcp_servers.artifact7.http_headers]\nx = "y"\n\n[mcp_servers.artifact7]\nurl = "${base}/mcp"\n`);
  expect((await run('remove', '--codex', '-y')).err).toContain('several places');

  rmSync(file('.codex'), { recursive: true });
  mkdirSync(file('.codex'));
  mkdirSync(file('.config/opencode'), { recursive: true }); // installed, never set up
  expect((await run('setup', '--t3', '-y')).code).toBe(0);
  expect((await run('remove', '--t3', '-y')).out).not.toContain('kept');
  expect(existsSync(file('.agents/skills/artifact7'))).toBe(false);

  mkdirSync(file('.config/Code - Insiders/User'), { recursive: true });
  expect((await run('setup', '--vscode-insiders', '--mcp', '-y')).code).toBe(0);
  expect((await run('remove', '-y')).out).toContain('VS Code Insiders');
  expect(existsSync(file('.config/Code - Insiders/User/prompts/artifact7.instructions.md'))).toBe(false);
  expect(JSON.parse(read('.config/Code - Insiders/User/mcp.json'))).toEqual({ servers: {} });

  expect((await run('setup', '--codex', '-y')).code).toBe(0);
  put('.codex/AGENTS.override.md', 'override\n');
  expect((await run('setup', '--codex', '-y')).code).toBe(0);
  expect(read('.codex/AGENTS.override.md')).toContain('## Artifact7');
  expect(existsSync(file('.codex/AGENTS.md'))).toBe(false);
});

test('OpenCode keeps reading CLAUDE.md, Pi takes its first file even when empty, a linked AGENTS.md stays a link', async () => {
  put('.claude/CLAUDE.md', 'my global rules\n');
  const r = await run('setup', '--opencode', '-y');
  expect(r.code).toBe(0);
  expect(r.out).toContain('rule skipped');
  expect(existsSync(file('.config/opencode/AGENTS.md'))).toBe(false);

  put('.pi/agent/AGENTS.md', '');
  put('.pi/agent/CLAUDE.md', 'pi notes\n');
  expect((await run('setup', '--pi', '-y')).code).toBe(0);
  expect(read('.pi/agent/AGENTS.md')).toContain('## Artifact7');
  expect(read('.pi/agent/CLAUDE.md')).toBe('pi notes\n');

  put('dotfiles/AGENTS.md', '');
  mkdirSync(file('.codex'), { recursive: true });
  symlinkSync(file('dotfiles/AGENTS.md'), file('.codex/AGENTS.md'));
  expect((await run('setup', '--codex', '-y')).code).toBe(0);
  expect(read('dotfiles/AGENTS.md')).toContain('## Artifact7');
  expect((await run('remove', '--codex', '-y')).code).toBe(0);
  expect(lstatSync(file('.codex/AGENTS.md')).isSymbolicLink()).toBe(true);
  expect(read('dotfiles/AGENTS.md')).toBe('');

  put('.codex/config.toml', '[profiles.x]\nmcp_servers = {}\n');
  expect((await run('setup', '--codex', '--mcp', '-y')).code).toBe(0);
});

test('OpenCode with a skipped rule keeps the shared skill; copies and lone markers; Gemini set up by name', async () => {
  put('.claude/CLAUDE.md', 'mine\n');
  mkdirSync(file('.codex'));
  mkdirSync(file('.config/opencode'), { recursive: true });
  expect((await run('setup', '-y')).code).toBe(0);
  expect((await run('remove', '--codex', '-y')).out).toContain('skill kept for OpenCode');
  expect(existsSync(file('.agents/skills/artifact7/SKILL.md'))).toBe(true);

  // An AGENTS.md made before CLAUDE.md existed goes once CLAUDE.md appears.
  rmSync(file('.claude/CLAUDE.md'));
  expect((await run('setup', '--opencode', '-y')).code).toBe(0);
  expect(existsSync(file('.config/opencode/AGENTS.md'))).toBe(true);
  put('.claude/CLAUDE.md', 'mine\n');
  expect((await run('setup', '--opencode', '-y')).out).toContain('rule skipped');
  expect(existsSync(file('.config/opencode/AGENTS.md'))).toBe(false);

  expect((await run('setup', '--codex', '-y')).code).toBe(0);
  put('.codex/AGENTS.override.md', read('.codex/AGENTS.md'));
  expect((await run('remove', '--codex', '-y')).code).toBe(0);
  expect(existsSync(file('.codex/AGENTS.md'))).toBe(false);
  expect(existsSync(file('.codex/AGENTS.override.md'))).toBe(false);

  put('.copilot/AGENTS.md', '<!-- artifact7 -->\nedited rule\nMY OWN NOTES\n');
  const r = await run('setup', '--copilot', '-y');
  expect(r.code).toBe(1);
  expect(r.err).toContain('lone');
  expect((await run('remove', '--copilot', '-y')).code).toBe(1);
  expect(read('.copilot/AGENTS.md')).toBe('<!-- artifact7 -->\nedited rule\nMY OWN NOTES\n');

  expect((await run('setup', '--gemini', '-y')).code).toBe(0); // no settings.json: not found by detection
  expect((await run('remove', '-y')).out).toContain('Gemini CLI');
  expect(existsSync(file('.gemini/skills/artifact7'))).toBe(false);
});

test('a config setup cannot edit skips the MCP by default, and fails only when --mcp was asked for', async () => {
  put('.codex/config.toml', 'mcp_servers = { other = { url = "https://x" } }\n');
  const r = await run('setup', '--codex', '-y');
  expect(r.code).toBe(0);
  expect(r.err).toContain('MCP not added');
  expect(read('.agents/skills/artifact7/SKILL.md')).toBe(LIVE_SKILL);
  expect((await run('setup', '--codex', '--mcp', '-y')).code).toBe(1);
});
