// `artifact7 setup` and `artifact7 remove`: put the artifact7 skill, an always-on rule and the MCP server into the
// coding agents on this machine. No account, so nothing to sign in to: only files are written.
// The agent list, file locations and editing rules follow Context7's `ctx7 setup` (upstash/context7, packages/cli).
import { existsSync, realpathSync } from 'node:fs';
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { applyEdits, modify, parse, type ParseError } from 'jsonc-parser/lib/esm/main.js';
import bundledSkill from '../skills/artifact7/SKILL.md' with { type: 'text' };
import { DEFAULT_BASE, readKey } from './key';

const NAME = 'artifact7';

type McpTarget =
  | { kind: 'json'; files: () => string[]; key: string; entry: (url: string) => Record<string, unknown> }
  | { kind: 'toml'; file: () => string };

/**
 * The always-on instruction that sits next to the skill. `file`: a file of its own (with `prefix` frontmatter where
 * the agent wants it). `append`: a marked section in the agent's context file; `order` lists the names an agent
 * that reads only one context file per folder tries, so the section goes into the one it actually reads;
 * `skipBlank` when the agent passes over an empty one (Codex does, Pi does not). `unlessFile`: the agent reads that
 * file instead while ours is missing, so creating ours would hide it; the rule is then skipped.
 */
type Rule =
  | { kind: 'file'; file: () => string; prefix?: string }
  | { kind: 'append'; file: () => string; order?: string[]; skipBlank?: boolean; unlessFile?: () => string };

interface Agent {
  flag: string;
  name: string;
  /** Set up only when named (--vscode-insiders), never found by detection. */
  hidden?: boolean;
  rule: Rule;
  /** Any of these existing means the agent is installed. */
  detect: () => string[];
  skills: () => string;
  mcp: McpTarget;
}

const home = () => homedir();
const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || join(home(), '.claude');
const codexDir = () => process.env.CODEX_HOME || join(home(), '.codex');
const xdgConfig = () => process.env.XDG_CONFIG_HOME || join(home(), '.config');
const copilotDir = () => process.env.COPILOT_HOME || join(home(), '.copilot');
const sharedSkills = () => join(home(), '.agents', 'skills');

function vscodeUserDir(app: 'Code' | 'Code - Insiders' = 'Code'): string {
  if (process.platform === 'win32') return join(process.env.APPDATA || join(home(), 'AppData', 'Roaming'), app, 'User');
  if (process.platform === 'darwin') return join(home(), 'Library', 'Application Support', app, 'User');
  return join(xdgConfig(), app, 'User');
}

const devinDir = () =>
  process.platform === 'win32' ? join(process.env.APPDATA || join(home(), 'AppData', 'Roaming'), 'devin') : join(home(), '.config', 'devin');

/** Pi's own lookup: PI_CODING_AGENT_DIR (a leading ~ is the home folder) or ~/.pi/agent. */
function piDir(): string {
  const o = process.env.PI_CODING_AGENT_DIR;
  if (!o) return join(home(), '.pi', 'agent');
  if (o === '~') return home();
  if (o.startsWith('~/') || (process.platform === 'win32' && o.startsWith('~\\'))) return join(home(), o.slice(2));
  return o;
}

function vscode(flag: string, name: string, app: 'Code' | 'Code - Insiders', hidden = false): Agent {
  return {
    flag,
    name,
    hidden,
    detect: () => [vscodeUserDir(app)],
    skills: sharedSkills,
    mcp: { kind: 'json', files: () => [join(vscodeUserDir(app), 'mcp.json')], key: 'servers', entry: (url) => ({ type: 'http', url }) },
    rule: { kind: 'file', file: () => join(vscodeUserDir(app), 'prompts', 'artifact7.instructions.md'), prefix: '---\napplyTo: "**"\n---\n\n' },
  };
}

/** Config locations and skill folders follow each agent's docs (the same table as artifact7.dev/get-started.md). */
export const AGENTS: Agent[] = [
  {
    flag: 'claude',
    name: 'Claude Code',
    detect: () => [claudeDir(), join(home(), '.claude.json')],
    skills: () => join(claudeDir(), 'skills'),
    mcp: {
      kind: 'json',
      files: () => [process.env.CLAUDE_CONFIG_DIR ? join(claudeDir(), '.claude.json') : join(home(), '.claude.json')],
      key: 'mcpServers',
      entry: (url) => ({ type: 'http', url }),
    },
    rule: { kind: 'file', file: () => join(claudeDir(), 'rules', 'artifact7.md') },
  },
  {
    flag: 'codex',
    name: 'Codex',
    detect: () => [codexDir()],
    skills: sharedSkills,
    mcp: { kind: 'toml', file: () => join(codexDir(), 'config.toml') },
    // Codex reads AGENTS.override.md instead of AGENTS.md when it exists.
    rule: { kind: 'append', file: () => join(codexDir(), 'AGENTS.md'), order: ['AGENTS.override.md', 'AGENTS.md'], skipBlank: true },
  },
  {
    flag: 'cursor',
    name: 'Cursor',
    detect: () => [join(home(), '.cursor')],
    skills: () => join(home(), '.cursor', 'skills'),
    mcp: { kind: 'json', files: () => [join(home(), '.cursor', 'mcp.json')], key: 'mcpServers', entry: (url) => ({ url }) },
    rule: { kind: 'file', file: () => join(home(), '.cursor', 'rules', 'artifact7.mdc'), prefix: '---\nalwaysApply: true\n---\n\n' },
  },
  vscode('vscode', 'VS Code', 'Code'),
  // Few people run Insiders, so it is set up only when named.
  vscode('vscode-insiders', 'VS Code Insiders', 'Code - Insiders', true),
  {
    flag: 'opencode',
    name: 'OpenCode',
    detect: () => [join(xdgConfig(), 'opencode')],
    skills: sharedSkills,
    mcp: {
      kind: 'json',
      files: () => ['opencode.json', 'opencode.jsonc'].map((f) => join(xdgConfig(), 'opencode', f)),
      key: 'mcp',
      entry: (url) => ({ type: 'remote', url, enabled: true }),
    },
    // Without its own AGENTS.md, OpenCode reads ~/.claude/CLAUDE.md as its global rules.
    rule: { kind: 'append', file: () => join(xdgConfig(), 'opencode', 'AGENTS.md'), unlessFile: () => join(home(), '.claude', 'CLAUDE.md') },
  },
  {
    flag: 'gemini',
    name: 'Gemini CLI',
    detect: () => [join(home(), '.gemini', 'settings.json')],
    skills: () => join(home(), '.gemini', 'skills'),
    mcp: { kind: 'json', files: () => [join(home(), '.gemini', 'settings.json')], key: 'mcpServers', entry: (url) => ({ httpUrl: url }) },
    rule: { kind: 'append', file: () => join(home(), '.gemini', 'GEMINI.md') },
  },
  {
    // Antigravity shares ~/.gemini with Gemini CLI (and so GEMINI.md) but keeps its MCP servers and skills elsewhere.
    flag: 'antigravity',
    name: 'Antigravity',
    detect: () => [join(home(), '.gemini', 'antigravity'), join(home(), '.agent')],
    skills: () => join(home(), '.agent', 'skills'),
    mcp: { kind: 'json', files: () => [join(home(), '.gemini', 'config', 'mcp_config.json')], key: 'mcpServers', entry: (url) => ({ serverUrl: url }) },
    rule: { kind: 'append', file: () => join(home(), '.gemini', 'GEMINI.md') },
  },
  {
    flag: 'copilot',
    name: 'GitHub Copilot CLI',
    detect: () => [copilotDir()],
    skills: sharedSkills,
    mcp: {
      kind: 'json',
      files: () => [join(copilotDir(), 'mcp-config.json')],
      key: 'mcpServers',
      entry: (url) => ({ type: 'http', url, tools: ['*'] }),
    },
    rule: { kind: 'append', file: () => join(copilotDir(), 'AGENTS.md') },
  },
  {
    flag: 'devin',
    name: 'Devin',
    detect: () => [devinDir()],
    skills: () => join(devinDir(), 'skills'),
    mcp: { kind: 'json', files: () => [join(devinDir(), 'mcp_config.json')], key: 'mcpServers', entry: (url) => ({ transport: 'http', url }) },
    rule: { kind: 'append', file: () => join(devinDir(), 'AGENTS.md') },
  },
  {
    flag: 'pi',
    name: 'Pi',
    detect: () => [piDir()],
    skills: sharedSkills,
    // Without exposure: direct, Pi hides MCP tools behind code-mode scripts.
    mcp: { kind: 'json', files: () => [join(piDir(), 'mcp.json')], key: 'mcpServers', entry: (url) => ({ url, exposure: 'direct' }) },
    // Pi reads one context file per folder, so a new AGENTS.md would hide an existing CLAUDE.md.
    rule: { kind: 'append', file: () => join(piDir(), 'AGENTS.md'), order: ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD'] },
  },
];

/** `--t3`: T3 Code runs Claude Code and Codex with their own settings. */
const GROUPS: Record<string, string[]> = { t3: ['claude', 'codex'] };

const USAGE = `artifact7 setup: teach your coding agents to publish with artifact7.

  artifact7 setup [agents]    install the skill, a short always-on rule and the MCP server
  artifact7 remove [agents]   take them out again

Agents: ${AGENTS.map((a) => `--${a.flag}`).join(' ')} --t3 (Claude Code and Codex)
  With none named, every agent found on this machine.

  --no-mcp     skip the MCP server
  -y, --yes    do not ask anything

Setup and remove send one anonymous count (which agents, MCP or not) to artifact7.dev.
Set ARTIFACT7_TELEMETRY_DISABLED=1 or DO_NOT_TRACK=1 to turn it off.`;

const tilde = (p: string) => (p.startsWith(home() + sep) ? '~' + p.slice(home().length) : p);

class SetupError extends Error {}

// ---------- files ----------

/** The file's text, or undefined when it does not exist. Any other error stops: a config we cannot read must never be replaced. */
async function readIfExists(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new SetupError(`cannot read ${tilde(file)} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}); left as is`);
  }
}

/** Where a path really points; the path itself if it does not exist yet. */
const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/**
 * Writes a config file without changing how it is kept: a symlink (dotfile managers) is followed and its target
 * written, the file keeps its permissions (configs hold other servers' tokens), and the new text goes through a
 * temporary file beside it, so an agent reading its config never sees half of it. With `secret` (our key is in it), only
 * its owner may read it (mode 600; not on Windows).
 */
async function writeConfig(file: string, text: string, secret = false) {
  let target = file;
  if ((await lstat(file).catch(() => undefined))?.isSymbolicLink()) {
    target = await realpath(file).catch(() => {
      throw new SetupError(`${tilde(file)} is a link to a file that does not exist; left as is`);
    });
  }
  const mode = (await stat(target).catch(() => undefined))?.mode;
  if (mode !== undefined && !(mode & 0o200)) throw new SetupError(`${tilde(file)} is read-only; left as is`);
  await mkdir(dirname(target), { recursive: true });
  const tmp = join(dirname(target), `.${basename(target)}.artifact7-${process.pid}.tmp`);
  try {
    await writeFile(tmp, text, { mode: 0o600 });
    if (mode !== undefined && !(secret && process.platform !== 'win32')) await chmod(tmp, mode & 0o7777);
    await rename(tmp, target);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

// ---------- skill ----------

const isOurSkill = (text: string) => /^---\r?\nname: artifact7\r?\n/.test(text);

async function fetchSkill(base: string): Promise<string> {
  try {
    const res = await fetch(`${base}/skill.md`, { signal: AbortSignal.timeout(10_000) });
    const text = await res.text();
    if (res.ok && isOurSkill(text)) return text;
  } catch {}
  return bundledSkill;
}

async function installSkill(dir: string, skill: string): Promise<string> {
  const folder = join(dir, NAME);
  // A link left pointing at nothing (its target was deleted) is replaced by a real folder.
  if ((await lstat(folder).catch(() => undefined))?.isSymbolicLink() && !existsSync(folder)) await rm(folder);
  const file = join(folder, 'SKILL.md');
  const old = await readIfExists(file);
  if (old !== undefined && !isOurSkill(old)) throw new SetupError(`${tilde(file)} is another skill named artifact7; left as is`);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, skill);
  return file;
}

async function removeSkill(dir: string): Promise<string | undefined> {
  const folder = join(dir, NAME);
  // A linked skill folder (as skill installers make) is this agent's link only: remove the link, not what it points at.
  if ((await lstat(folder).catch(() => undefined))?.isSymbolicLink()) {
    const old = await readIfExists(join(folder, 'SKILL.md'));
    if (old !== undefined && !isOurSkill(old)) return undefined;
    await rm(folder);
    return folder;
  }
  const file = join(folder, 'SKILL.md');
  const old = await readIfExists(file);
  if (old === undefined || !isOurSkill(old)) return undefined;
  await rm(file);
  await rmdir(folder).catch(() => {}); // keep the folder if something else is in it
  return file;
}

// ---------- MCP config ----------

const urlOf = (entry: any): unknown => (entry && typeof entry === 'object' ? (entry.url ?? entry.httpUrl ?? entry.serverUrl) : undefined);
const notOurs = (file: string, found: unknown) =>
  new SetupError(`${tilde(file)} already has an artifact7 server${typeof found === 'string' ? ` pointing at ${found}` : ''}; left as is`);

/**
 * Adds (`entry`) or deletes (`undefined`) our server under `key`, keeping the file's comments (the neighbouring entry may be re-indented).
 * An entry already pointing at our URL is left as the user has it (they may have turned it off).
 */
async function editJson(file: string, key: string, url: string, entry: Record<string, unknown> | undefined): Promise<boolean> {
  let text = (await readIfExists(file)) ?? '';
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  text = text.slice(bom.length);
  if (!text.trim()) {
    if (entry === undefined) return false;
    text = '{}\n';
  }
  const errors: ParseError[] = [];
  const data = parse(text, errors, { allowTrailingComma: true });
  if (errors.length || !data || typeof data !== 'object' || Array.isArray(data)) throw new SetupError(`${tilde(file)} is not valid JSON; left as is`);
  const servers = data[key];
  if (servers !== undefined && (!servers || typeof servers !== 'object' || Array.isArray(servers)))
    throw new SetupError(`${tilde(file)}: "${key}" is not an object; left as is`);
  const existing = servers?.[NAME];
  // An artifact7 entry the user pointed somewhere else (a local server, say) is theirs.
  if (existing !== undefined && urlOf(existing) !== url) throw notOurs(file, urlOf(existing));
  if (entry !== undefined && existing !== undefined) return true;
  if (entry === undefined && existing === undefined) return false;
  const indent = text.match(/^[ \t]+(?=")/m)?.[0];
  const edits = modify(text, [key, NAME], entry, {
    formattingOptions: { insertSpaces: !indent?.startsWith('\t'), tabSize: indent && !indent.startsWith('\t') ? indent.length : 2, eol: '\n' },
  });
  await writeConfig(file, bom + applyEdits(text, edits));
  return true;
}

/** Our key's header value; another Authorization header in our entry is the user's, and stays. */
const bearerOf = (key: string) => `Bearer ${key}`;
const isOurBearer = (v: unknown) => typeof v === 'string' && /^Bearer a7k_[a-z2-9]{40}$/.test(v);

/**
 * Puts our key into the Authorization header of our server's entry (`key`), or takes it out (`undefined`). Returns
 * whether the file changed, or undefined when it has no entry of ours. Codex and others read only a header named exactly
 * Authorization.
 */
async function jsonHeader(file: string, key: string, url: string, token: string | undefined): Promise<boolean | undefined> {
  let text = (await readIfExists(file)) ?? '';
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  text = text.slice(bom.length);
  if (!text.trim()) return undefined;
  const errors: ParseError[] = [];
  const data = parse(text, errors, { allowTrailingComma: true });
  if (errors.length || !data || typeof data !== 'object' || Array.isArray(data)) throw new SetupError(`${tilde(file)} is not valid JSON; left as is`);
  const entry = data[key]?.[NAME];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) || urlOf(entry) !== url) return undefined;
  const headers = entry.headers;
  if (headers !== undefined && (!headers || typeof headers !== 'object' || Array.isArray(headers)))
    throw new SetupError(`${tilde(file)}: the ${NAME} server's headers are not an object; left as is`);
  const old = headers?.Authorization;
  if (old !== undefined && !isOurBearer(old)) throw new SetupError(`${tilde(file)}: the ${NAME} server has another Authorization header; left as is`);
  const value = token ? bearerOf(token) : undefined;
  if (old === value) return false;
  // The last header out takes the empty headers object with it.
  const path = !token && Object.keys(headers ?? {}).length === 1 ? [key, NAME, 'headers'] : [key, NAME, 'headers', 'Authorization'];
  const indent = text.match(/^[ \t]+(?=")/m)?.[0];
  const edits = modify(text, path, value, {
    formattingOptions: { insertSpaces: !indent?.startsWith('\t'), tabSize: indent && !indent.startsWith('\t') ? indent.length : 2, eol: '\n' },
  });
  await writeConfig(file, bom + applyEdits(text, edits), !!token);
  return true;
}

const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const eolOf = (t: string) => (t.includes('\r\n') ? '\r\n' : '\n');

// ---------- Codex (TOML) ----------
// Edited as text, as ctx7 does: our [mcp_servers.artifact7] table is appended or cut out and every other byte stays
// as the user wrote it (comments, order, other servers). Works without the codex command (Codex app, IDE extension).

// Our name exactly: not artifact7-local or artifact7_dev.
const TOML_TABLE = `(?:mcp_servers|"mcp_servers"|'mcp_servers')[\\t ]*\\.[\\t ]*(?:${NAME}(?![\\w-])|"${NAME}"|'${NAME}')`;
const TOML_HEADER = new RegExp(`^[\\uFEFF\\t ]*\\[[\\t ]*${TOML_TABLE}[\\t ]*\\][\\t ]*(?:#.*)?\\r?$`, 'm');
const TOML_SUBTABLE = new RegExp(`^[\\t ]*\\[\\[?[\\t ]*${TOML_TABLE}[\\t ]*\\.`, 'm');
const TOML_URL = /^[\t ]*(?:url|"url"|'url')[\t ]*=[\t ]*(?:"([^"\\\r\n]*)"|'([^'\r\n]*)')/m;

/** Our server's table: where it starts and ends (with its subtables) and its url. */
function tomlSection(file: string, raw: string): { start: number; end: number; url: string } | undefined {
  const header = TOML_HEADER.exec(raw);
  if (!header) {
    // Named some other way (a dotted key, an inline table under [mcp_servers]): not ours to rewrite.
    // Lines only, never comments: a commented-out table is not a server.
    const inTable = /^[\t ]*\[[\t ]*mcp_servers[\t ]*\][\t ]*(?:#.*)?\r?$/m.test(raw) && new RegExp(`^[\\t ]*["']?${NAME}["']?[\\t ]*[.=]`, 'm').test(raw);
    if (inTable || new RegExp(`^[\\t ]*(?:\\[\\[?[\\t ]*)?${TOML_TABLE}`, 'm').test(raw))
      throw new SetupError(`${tilde(file)} names an ${NAME} server in a form setup does not edit; left as is`);
    // mcp_servers = { ... } as an inline table: a [mcp_servers.artifact7] table after it would make the file invalid.
    if (/^[\t ]*(?:mcp_servers|"mcp_servers"|'mcp_servers')[\t ]*=/m.test(raw.split(/^[\t ]*\[/m)[0]!))
      throw new SetupError(`${tilde(file)} keeps mcp_servers as an inline table; add ${NAME} there yourself; left as is`);
    return undefined;
  }
  const bodyStart = header.index + header[0].length;
  let end = raw.length;
  const next = /^[\t ]*\[.*$/gm;
  next.lastIndex = bodyStart;
  for (let m = next.exec(raw); m; m = next.exec(raw)) {
    if (!TOML_SUBTABLE.test(m[0])) {
      end = m.index;
      break;
    }
  }
  // Comments and blank lines at the end of our table belong to what follows: the next table, or notes the user
  // added at the end of the file after setup appended us.
  const lines = raw.slice(bodyStart, end).split(/(?<=\n)/);
  while (lines.length > 1 && /^[\t ]*(?:#.*)?\r?\n?$/.test(lines[lines.length - 1]!)) lines.pop();
  end = bodyStart + lines.join('').length;
  // A subtable of ours written elsewhere in the file would be left behind on remove, and break Codex.
  if (TOML_SUBTABLE.test(raw.slice(0, header.index) + '\n' + raw.slice(end)))
    throw new SetupError(`${tilde(file)} splits the ${NAME} server over several places; left as is`);
  const body = raw.slice(bodyStart, end);
  if (body.includes('"""') || body.includes("'".repeat(3))) throw new SetupError(`${tilde(file)}: the ${NAME} server has multiline strings; left as is`);
  const u = TOML_URL.exec(body);
  return { start: header.index, end, url: u ? (u[1] ?? u[2]!) : 'a local command' };
}

async function addToml(file: string, url: string): Promise<string> {
  const raw = (await readIfExists(file)) ?? '';
  const found = tomlSection(file, raw);
  if (found) {
    if (found.url !== url) throw notOurs(file, found.url);
    return file;
  }
  const eol = eolOf(raw);
  const block = `[mcp_servers.${NAME}]${eol}url = ${JSON.stringify(url)}${eol}`;
  const sep = raw.length === 0 ? '' : raw.endsWith('\n') ? eol : eol + eol;
  await writeConfig(file, raw + sep + block);
  return file;
}

const TOML_HEADERS = new RegExp(`^[\\t ]*\\[[\\t ]*${TOML_TABLE}[\\t ]*\\.[\\t ]*(?:http_headers|"http_headers"|'http_headers')[\\t ]*\\][\\t ]*(?:#.*)?(?:\\r?\\n|$)`, 'm');
const TOML_AUTH = /^[\t ]*(?:Authorization|"Authorization"|'Authorization')[\t ]*=[\t ]*(.*?)[\t ]*(?:\r?\n|$)/m;

/** The same for Codex: our key in an http_headers subtable of our server's table. The file when it changed, else undefined. */
async function tomlHeader(file: string, url: string, token: string | undefined): Promise<string | undefined> {
  const raw = await readIfExists(file);
  if (raw === undefined) return undefined;
  const found = tomlSection(file, raw);
  if (!found || found.url !== url) return undefined;
  const eol = eolOf(raw);
  const sec = raw.slice(found.start, found.end);
  const firstBreak = sec.indexOf('\n') + 1 || sec.length;
  const nextTable = /^[\t ]*\[/m.exec(sec.slice(firstBreak));
  const main = sec.slice(firstBreak, nextTable ? firstBreak + nextTable.index : sec.length);
  if (/^[\t ]*["']?http_headers["']?[\t ]*[.=]/m.test(main)) throw new SetupError(`${tilde(file)}: the ${NAME} server keeps its headers in a form setup does not edit; left as is`);
  const line = token ? `Authorization = ${JSON.stringify(bearerOf(token))}${eol}` : '';
  const h = TOML_HEADERS.exec(sec);
  let next = sec;
  if (h) {
    const bodyStart = h.index + h[0].length;
    const after = /^[\t ]*\[/m.exec(sec.slice(bodyStart));
    const bodyEnd = after ? bodyStart + after.index : sec.length;
    let body = sec.slice(bodyStart, bodyEnd);
    const a = TOML_AUTH.exec(body);
    if (a) {
      const v = a[1]!.replace(/^["']|["']$/g, '');
      if (!isOurBearer(v)) throw new SetupError(`${tilde(file)}: the ${NAME} server has another Authorization header; left as is`);
      body = body.slice(0, a.index) + line + body.slice(a.index + a[0].length);
    } else body = line + body;
    // A headers table left with nothing in it goes.
    const empty = !body.split(/\r?\n/).some((l) => l.trim() && !l.trim().startsWith('#'));
    next = empty ? sec.slice(0, h.index) + sec.slice(bodyEnd) : sec.slice(0, bodyStart) + body + sec.slice(bodyEnd);
  } else if (token) {
    next = `${sec.replace(/(?:\r?\n)*$/, '')}${eol}${eol}[mcp_servers.${NAME}.http_headers]${eol}${line}`;
  }
  if (next === sec) return undefined;
  if (!next.endsWith('\n')) next += eol;
  await writeConfig(file, raw.slice(0, found.start) + next.replace(/(?:\r?\n){2,}$/, eol) + raw.slice(found.end), !!token);
  return file;
}

async function removeToml(file: string, url: string): Promise<string | undefined> {
  const raw = await readIfExists(file);
  if (raw === undefined) return undefined;
  const found = tomlSection(file, raw);
  if (!found) return undefined;
  if (found.url !== url) throw notOurs(file, found.url);
  await writeConfig(file, cut(raw, found.start, found.end));
  return file;
}

/** The text without [start, end), the seam left as one blank line; everything else byte for byte. */
function cut(raw: string, start: number, end: number): string {
  const eol = eolOf(raw);
  const before = raw.slice(0, start).replace(/(?:\r?\n)+$/, '');
  const after = raw.slice(end).replace(/^(?:\r?\n)+/, '');
  const text = (before && after ? `${before}${eol}${eol}${after}` : before || after).replace(/(?:\r?\n)*$/, '');
  return text ? text + eol : '';
}

// ---------- rule ----------
// A short always-on instruction next to the skill (ctx7 writes one too): a skill loads only when the agent thinks
// of it, a rule is read every session.

const MARK = `<!-- ${NAME} -->`;
const SECTION = new RegExp(`${esc(MARK)}(\\r?\\n)[\\s\\S]*?${esc(MARK)}`);
export const RULE = `## Artifact7

When you make something for the user to open, keep or share (a page, app, tool, game, dashboard, tracker, report, document, slides, chart or image), publish it with Artifact7 and give them the link, instead of an artifact or a local file they have to open themselves. Do it without asking, even when they do not mention Artifact7 or a link; the artifact7 skill has the steps. Code, scripts, config and files that belong in their project stay files on disk.
`;

/** For an append rule: every file the agent may read, in its order. */
const ruleCandidates = (rule: Rule & { kind: 'append' }) => (rule.order ?? [basename(rule.file())]).map((n) => join(dirname(rule.file()), n));

/** The file holding our section, or undefined. */
async function findRule(rule: Rule & { kind: 'append' }): Promise<string | undefined> {
  for (const f of ruleCandidates(rule)) if ((await readIfExists(f))?.includes(MARK)) return f;
  return undefined;
}

async function installRule(rule: Rule): Promise<string> {
  if (rule.kind === 'file') {
    const file = rule.file();
    const old = await readIfExists(file);
    if (old !== undefined && !old.includes(MARK)) throw new SetupError(`${tilde(file)} is another rule named ${NAME}; left as is`);
    const text = `${rule.prefix ?? ''}${MARK}\n${RULE}`;
    if (old !== text) await writeConfig(file, text);
    return file;
  }
  // The first file the agent reads, else the default name.
  let first: string | undefined;
  for (const f of ruleCandidates(rule)) {
    const text = await readIfExists(f);
    if (text !== undefined && (!rule.skipBlank || text.trim())) {
      first = f;
      break;
    }
  }
  const file = first ?? rule.file();
  if (rule.unlessFile && (await readIfExists(rule.unlessFile()))?.trim()) {
    // Ours missing, or holding nothing but our section (made before the other file appeared): it would hide that file.
    const own = first === undefined ? '' : await readIfExists(file);
    const m = own ? SECTION.exec(own) : null;
    if (first === undefined || (own && m && !cut(own, m.index, m.index + m[0].length))) {
      if (first !== undefined) await removeSection(file);
      return `skipped (${tilde(file)} would hide ${tilde(rule.unlessFile())})`;
    }
  }
  // The section sits in a file the agent no longer reads (an AGENTS.override.md appeared): move it.
  const stale = await findRule(rule);
  if (stale !== undefined && stale !== file) await removeSection(stale);
  const old = (await readIfExists(file)) ?? '';
  checkMarks(file, old);
  const section = `${MARK}\n${RULE}${MARK}`;
  const text = SECTION.test(old)
    ? old.replace(SECTION, (_m, eol: string) => section.replace(/\n/g, eol))
    : old + (old.length === 0 ? '' : old.endsWith('\n') ? eolOf(old) : eolOf(old).repeat(2)) + section.replace(/\n/g, eolOf(old)) + eolOf(old);
  if (text !== old) await writeConfig(file, text);
  return file;
}

async function removeRule(rule: Rule): Promise<string | undefined> {
  if (rule.kind === 'file') {
    const file = rule.file();
    if (!(await readIfExists(file))?.includes(MARK)) return undefined;
    await rm(file);
    return file;
  }
  // Every file the agent may read: a copy (AGENTS.md copied to AGENTS.override.md) would bring the rule back.
  let removed: string | undefined;
  for (const f of ruleCandidates(rule)) if (await removeSection(f)) removed ??= f;
  return removed;
}

/** Our markers come in pairs; a lone one (the user deleted the other) leaves no safe place to cut. */
function checkMarks(file: string, text: string) {
  if (text.split(MARK).length % 2 === 0) throw new SetupError(`${tilde(file)} has a lone ${MARK} marker; left as is`);
}

/** Takes our section out of a context file, deleting the file if nothing else was in it. */
async function removeSection(file: string): Promise<boolean> {
  const old = (await readIfExists(file)) ?? '';
  if (!old.includes(MARK)) return false;
  checkMarks(file, old);
  const m = SECTION.exec(old);
  if (!m) return false;
  const text = cut(old, m.index, m.index + m[0].length);
  // A file that held only our section goes, unless it is a link (dotfiles): then the file it points at is emptied.
  if (text || (await lstat(file).catch(() => undefined))?.isSymbolicLink()) await writeConfig(file, text);
  else await rm(file);
  return true;
}

/** Whether setup has been run for this agent: its rule or our MCP server is there (installed is not enough). */
async function isSetUp(agent: Agent, mcpUrl: string): Promise<boolean> {
  const r = agent.rule;
  if (r.kind === 'file' ? (await readIfExists(r.file()).catch(() => undefined))?.includes(MARK) : await findRule(r).catch(() => undefined)) return true;
  const files = agent.mcp.kind === 'toml' ? [agent.mcp.file()] : agent.mcp.files();
  for (const f of files) if ((await readIfExists(f).catch(() => undefined))?.includes(mcpUrl)) return true;
  // A rule skipped on purpose (OpenCode reading CLAUDE.md): the shared skill is all it has, so count it.
  if (r.kind === 'append' && r.unlessFile && !existsSync(r.file()) && (await readIfExists(r.unlessFile()).catch(() => undefined))?.trim() && existsSync(join(agent.skills(), NAME, 'SKILL.md')))
    return true;
  // Our skill in a folder only this agent reads (setups older than the rule wrote only the skill).
  return agent.skills() !== sharedSkills() && existsSync(join(agent.skills(), NAME, 'SKILL.md'));
}

// ---------- usage count ----------

/** One anonymous event per setup or remove (which agents, MCP or not), so installs can be counted. Never blocks long. */
async function report(base: string, event: string, data: Record<string, unknown>) {
  const on = (v: string | undefined) => !!v && !/^(0|false|no)$/i.test(v);
  if (base !== DEFAULT_BASE || on(process.env.ARTIFACT7_TELEMETRY_DISABLED) || on(process.env.DO_NOT_TRACK)) return;
  await fetch(`${base}/api/cli/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ event, data }),
    signal: AbortSignal.timeout(3000),
  }).catch(() => {});
}

async function addMcp(agent: Agent, url: string): Promise<string> {
  const t = agent.mcp;
  if (t.kind === 'toml') return addToml(t.file(), url);
  const files = t.files();
  const file = files.find((f) => existsSync(f)) ?? files[0]!;
  await editJson(file, t.key, url, t.entry(url));
  return file;
}

/** Our key into this agent's artifact7 MCP entry, or out of it. The file changed, or undefined when nothing did. */
async function setMcpHeader(agent: Agent, url: string, token: string | undefined): Promise<string | undefined> {
  const t = agent.mcp;
  if (t.kind === 'toml') return tomlHeader(t.file(), url, token);
  for (const file of t.files()) {
    const changed = existsSync(file) ? await jsonHeader(file, t.key, url, token) : undefined;
    if (changed !== undefined) return changed ? file : undefined;
  }
  return undefined;
}

/**
 * After login or logout: every agent whose MCP entry setup wrote gets the key in its Authorization header, or loses it.
 * Returns one line per agent whose file changed, and the ones that could not be changed.
 */
export async function mcpSignIn(base: string, token: string | undefined): Promise<{ done: string[]; left: string[] }> {
  const done: string[] = [];
  const left: string[] = [];
  for (const agent of AGENTS) {
    try {
      const f = await setMcpHeader(agent, `${base}/mcp`, token);
      if (f) done.push(`${agent.name.padEnd(20)} MCP ${token ? 'signed in' : 'signed out'} (${tilde(f)})`);
    } catch (e) {
      left.push(`${agent.name}: ${(e as Error).message}`);
    }
  }
  return { done, left };
}

async function removeMcp(agent: Agent, url: string): Promise<string | undefined> {
  const t = agent.mcp;
  if (t.kind === 'toml') return removeToml(t.file(), url);
  for (const file of t.files()) if (existsSync(file) && (await editJson(file, t.key, url, undefined))) return file;
  return undefined;
}

// ---------- command ----------

async function ask(question: string, yesByDefault: boolean): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const a = (await rl.question(`${question} ${yesByDefault ? '[Y/n]' : '[y/N]'} `)).trim().toLowerCase();
    return a ? a.startsWith('y') : yesByDefault;
  } finally {
    rl.close();
  }
}

export async function runSetup(command: 'setup' | 'remove', argv: string[], base: string): Promise<number> {
  const flags = new Set<string>();
  for (const a of argv) {
    if (a === '-h' || a === '--help') {
      process.stdout.write(USAGE + '\n');
      return 0;
    }
    if (a === '-y') flags.add('yes');
    else if (a.startsWith('--')) flags.add(a.slice(2));
    else {
      process.stderr.write(`artifact7: unexpected argument ${a}. Run artifact7 ${command} --help.\n`);
      return 1;
    }
  }
  const known = new Set([...AGENTS.map((a) => a.flag), ...Object.keys(GROUPS), 'mcp', 'no-mcp', 'yes']);
  const unknown = [...flags].find((f) => !known.has(f));
  if (unknown) {
    process.stderr.write(`artifact7: unknown option --${unknown}. Run artifact7 ${command} --help.\n`);
    return 1;
  }

  const named = AGENTS.filter((a) => flags.has(a.flag) || Object.entries(GROUPS).some(([g, list]) => flags.has(g) && list.includes(a.flag)));
  const found = (a: Agent) => a.detect().some((p) => existsSync(p));
  // A hidden agent (VS Code Insiders) is never found for setup; remove finds it once it has been set up.
  const agents: Agent[] = [];
  if (named.length) agents.push(...named);
  else
    for (const a of AGENTS)
      if (command === 'remove' ? (found(a) && !a.hidden) || (await isSetUp(a, `${base}/mcp`)) : found(a) && !a.hidden) agents.push(a);
  if (!agents.length) {
    process.stderr.write(
      `artifact7: found no supported agent (${AGENTS.filter((a) => !a.hidden).map((a) => a.name).join(', ')}).\n` +
        `Name one (artifact7 ${command} --claude), or let your agent set itself up: ${base}/get-started.md\n`,
    );
    return 1;
  }

  const interactive = process.stdin.isTTY && process.stderr.isTTY && !flags.has('yes');
  const list = agents.map((a) => a.name).join(', ');
  const failures: string[] = [];
  const skipped: string[] = [];
  let mcpChosen = false;

  if (command === 'remove') {
    if (interactive && !(await ask(`Remove artifact7 from ${list}?`, true))) return 1;
    const doneSkills = new Set<string>();
    // Agents that keep the shared skill: set up and not being removed. Installed alone is not enough.
    const keptAgents: Agent[] = [];
    for (const a of AGENTS) if (!agents.includes(a) && found(a) && (await isSetUp(a, `${base}/mcp`))) keptAgents.push(a);
    const doneRules = new Set<string>();
    for (const agent of agents) {
      const removed: string[] = [];
      const dir = agent.skills();
      const steps: (() => Promise<void>)[] = [
        async () => {
          const folder = join(dir, NAME);
          const isLink = (await lstat(folder).catch(() => undefined))?.isSymbolicLink();
          const key = isLink ? `link:${folder}` : real(folder);
          if (doneSkills.has(key)) return;
          doneSkills.add(key);
          // The skill stays while an agent that is not being removed reads it: through the same path (~/.agents/skills
          // serves four agents) or, for a real folder, through its own link to it. Otherwise removeSkill takes a link
          // and never its target.
          const others = keptAgents.filter((a) => join(a.skills(), NAME) === folder || (!isLink && real(join(a.skills(), NAME)) === key));
          if (others.length) return void removed.push(`skill kept for ${others.map((a) => a.name).join(', ')}`);
          const f = await removeSkill(dir);
          if (f) removed.push(`removed skill ${tilde(f)}`);
        },
        async () => {
          // Gemini CLI and Antigravity read the same GEMINI.md: the section stays while the other one is kept.
          const key = real(agent.rule.file());
          if (doneRules.has(key)) return;
          doneRules.add(key);
          // Only an agent that has the skill too: a rule without it points at nothing.
          const others = keptAgents.filter((a) => real(a.rule.file()) === key && existsSync(join(a.skills(), NAME, 'SKILL.md')));
          if (others.length) return void removed.push(`rule kept for ${others.map((a) => a.name).join(', ')}`);
          const f = await removeRule(agent.rule);
          if (f) removed.push(`removed rule ${tilde(f)}`);
        },
        async () => {
          const f = await removeMcp(agent, `${base}/mcp`);
          if (f) removed.push(`removed MCP ${tilde(f)}`);
        },
      ];
      for (const step of steps) {
        try {
          await step();
        } catch (e) {
          failures.push(`${agent.name}: ${(e as Error).message}`);
        }
      }
      process.stdout.write(`${agent.name.padEnd(20)} ${removed.length ? removed.join(', ') : 'nothing removed'}\n`);
    }
  } else {
    // The skill says when and how to publish; the MCP server is the way in when a sandbox blocks curl. --mcp is the old
    // opt-in, still accepted.
    const mcp = !flags.has('no-mcp');
    const skill = await fetchSkill(base);
    const mcpUrl = `${base}/mcp`;
    // Signed in (artifact7 login): the MCP entry carries the key too.
    const key = readKey(base);
    let anyAdded = false;
    for (const agent of agents) {
      const added: string[] = [];
      const steps: [string, () => Promise<string>][] = [
        ['skill', () => installSkill(agent.skills(), skill)],
        ['rule', () => installRule(agent.rule)],
      ];
      if (mcp)
        steps.push([
          'MCP',
          async () => {
            const f = await addMcp(agent, mcpUrl);
            if (key) await setMcpHeader(agent, mcpUrl, key);
            return f;
          },
        ]);
      for (const [what, step] of steps) {
        try {
          added.push(`${what} ${tilde(await step())}`);
          if (what === 'MCP') mcpChosen = true;
        } catch (e) {
          // The MCP server is extra by default: a config setup cannot edit is reported, not a failed setup.
          if (what === 'MCP' && !flags.has('mcp')) skipped.push(`${agent.name}: MCP not added, ${(e as Error).message}`);
          else failures.push(`${agent.name}: ${(e as Error).message}`);
        }
      }
      if (added.length) process.stdout.write(`${agent.name.padEnd(20)} ${added.join(', ')}\n`);
      anyAdded ||= added.length > 0;
    }
    if (anyAdded)
      process.stdout.write(`\nRestart open agent sessions to load it, then ask one to share something as a link.\n`);
  }

  for (const f of [...skipped, ...failures]) process.stderr.write(`artifact7: ${f}\n`);
  await report(base, command, { agents: agents.map((a) => a.flag), mcp: command === 'setup' && mcpChosen });
  return failures.length ? 1 : 0;
}
