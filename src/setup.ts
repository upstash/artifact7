// `artifact7 setup` and `artifact7 remove`: put the artifact7 skill (and, if asked, the MCP server) into the
// coding agents on this machine. No account, so nothing to sign in to: only files are written.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { applyEdits, modify, parse, type ParseError } from 'jsonc-parser/lib/esm/main.js';
import bundledSkill from '../skills/artifact7/SKILL.md' with { type: 'text' };

const NAME = 'artifact7';

type McpTarget =
  | { kind: 'json'; files: () => string[]; key: string; entry: (url: string) => Record<string, unknown> }
  | { kind: 'codex' };

interface Agent {
  flag: string;
  name: string;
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

function vscodeUserDir(): string {
  if (process.platform === 'win32') return join(process.env.APPDATA || join(home(), 'AppData', 'Roaming'), 'Code', 'User');
  if (process.platform === 'darwin') return join(home(), 'Library', 'Application Support', 'Code', 'User');
  return join(xdgConfig(), 'Code', 'User');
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
  },
  {
    flag: 'codex',
    name: 'Codex',
    detect: () => [codexDir()],
    skills: sharedSkills,
    mcp: { kind: 'codex' },
  },
  {
    flag: 'cursor',
    name: 'Cursor',
    detect: () => [join(home(), '.cursor')],
    skills: () => join(home(), '.cursor', 'skills'),
    mcp: { kind: 'json', files: () => [join(home(), '.cursor', 'mcp.json')], key: 'mcpServers', entry: (url) => ({ url }) },
  },
  {
    flag: 'vscode',
    name: 'VS Code',
    detect: () => [vscodeUserDir()],
    skills: sharedSkills,
    mcp: { kind: 'json', files: () => [join(vscodeUserDir(), 'mcp.json')], key: 'servers', entry: (url) => ({ type: 'http', url }) },
  },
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
  },
  {
    flag: 'gemini',
    name: 'Gemini CLI',
    detect: () => [join(home(), '.gemini', 'settings.json')],
    skills: () => join(home(), '.gemini', 'skills'),
    mcp: { kind: 'json', files: () => [join(home(), '.gemini', 'settings.json')], key: 'mcpServers', entry: (url) => ({ httpUrl: url }) },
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
  },
];

const USAGE = `artifact7 setup: teach your coding agents to publish with artifact7.

  artifact7 setup [agents] [--mcp]    install the skill (and with --mcp, the MCP server)
  artifact7 remove [agents]           take them out again

Agents: ${AGENTS.map((a) => `--${a.flag}`).join(' ')}
  With none named, every agent found on this machine.

  --mcp        also add the MCP server (agents with a shell do fine with the skill alone)
  --no-mcp     skip the MCP question
  -y, --yes    do not ask anything`;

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
 * temporary file beside it, so an agent reading its config never sees half of it.
 */
async function writeConfig(file: string, text: string) {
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
    if (mode !== undefined) await chmod(tmp, mode & 0o7777);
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

/**
 * Codex keeps its config in TOML, which Codex edits best itself (comments, links and permissions stay as they are),
 * so its MCP entry goes through `codex mcp get|add|remove`.
 */
class NoCodex extends SetupError {}

function codex(args: string[]): { code: number | null; out: string; err: string } {
  // Windows installs codex as a .cmd shim, which runs only through the shell; one command line avoids Node's
  // warning about passing arguments next to `shell: true`.
  const win = process.platform === 'win32';
  const p = win
    ? spawnSync(['codex', ...args].map((a) => (/^[\w.:/=-]+$/.test(a) ? a : `"${a.replace(/"/g, '')}"`)).join(' '), { encoding: 'utf8', shell: true, timeout: 60_000 })
    : spawnSync('codex', args, { encoding: 'utf8', timeout: 60_000 });
  const err = p.stderr ?? '';
  if ((p.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' || (win && /is not recognized as/i.test(err)))
    throw new NoCodex('the codex command is not on PATH');
  return { code: p.status, out: p.stdout ?? '', err };
}

/** Our Codex server's URL, or undefined when there is none. */
function codexServerUrl(): string | undefined {
  const r = codex(['mcp', 'get', NAME, '--json']);
  if (r.code === 0) {
    try {
      return String(JSON.parse(r.out)?.transport?.url ?? 'a local command');
    } catch {}
  }
  if (/No MCP server named/i.test(r.err)) return undefined;
  const why = r.err.split('\n').find((l) => l.trim() && !l.startsWith('WARNING')) ?? `exit ${r.code}`;
  throw new SetupError(`codex mcp get failed (${why.trim()}); left as is`);
}

const codexConfig = () => tilde(join(codexDir(), 'config.toml'));

function addCodex(url: string): string {
  let found: string | undefined;
  try {
    found = codexServerUrl();
  } catch (e) {
    throw new SetupError(`${(e as Error).message}. Add it yourself: codex mcp add ${NAME} --url ${url}`);
  }
  if (found !== undefined && found !== url) throw notOurs(codexConfig(), found);
  if (found === undefined) {
    const r = codex(['mcp', 'add', NAME, '--url', url]);
    if (r.code !== 0) throw new SetupError(`codex mcp add failed: ${r.err.trim() || `exit ${r.code}`}`);
  }
  return codexConfig();
}

function removeCodex(url: string): string | undefined {
  let found: string | undefined;
  try {
    found = codexServerUrl();
  } catch (e) {
    if (!(e instanceof NoCodex)) throw e;
    // Without the command (Codex app or IDE extension only), a config that never names artifact7 has nothing to remove.
    const text = existsSync(join(codexDir(), 'config.toml')) ? readFileSync(join(codexDir(), 'config.toml'), 'utf8') : '';
    if (!text.includes(NAME)) return undefined;
    throw new SetupError(`the codex command is not on PATH; delete [mcp_servers.${NAME}] from ${codexConfig()} yourself`);
  }
  if (found === undefined) return undefined;
  if (found !== url) throw notOurs(codexConfig(), found);
  const r = codex(['mcp', 'remove', NAME]);
  if (r.code !== 0) throw new SetupError(`codex mcp remove failed: ${r.err.trim() || `exit ${r.code}`}`);
  return codexConfig();
}

async function addMcp(agent: Agent, url: string): Promise<string> {
  const t = agent.mcp;
  if (t.kind === 'codex') return addCodex(url);
  const files = t.files();
  const file = files.find((f) => existsSync(f)) ?? files[0]!;
  await editJson(file, t.key, url, t.entry(url));
  return file;
}

async function removeMcp(agent: Agent, url: string): Promise<string | undefined> {
  const t = agent.mcp;
  if (t.kind === 'codex') return removeCodex(url);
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
  const known = new Set([...AGENTS.map((a) => a.flag), 'mcp', 'no-mcp', 'yes']);
  const unknown = [...flags].find((f) => !known.has(f));
  if (unknown) {
    process.stderr.write(`artifact7: unknown option --${unknown}. Run artifact7 ${command} --help.\n`);
    return 1;
  }

  const named = AGENTS.filter((a) => flags.has(a.flag));
  const agents = named.length ? named : AGENTS.filter((a) => a.detect().some((p) => existsSync(p)));
  if (!agents.length) {
    process.stderr.write(
      `artifact7: found no supported agent (${AGENTS.map((a) => a.name).join(', ')}).\n` +
        `Name one (artifact7 ${command} --claude), or let your agent set itself up: ${base}/get-started.md\n`,
    );
    return 1;
  }

  const interactive = process.stdin.isTTY && process.stderr.isTTY && !flags.has('yes');
  const list = agents.map((a) => a.name).join(', ');
  const failures: string[] = [];

  if (command === 'remove') {
    if (interactive && !(await ask(`Remove artifact7 from ${list}?`, true))) return 1;
    const doneSkills = new Set<string>();
    const keptAgents = AGENTS.filter((a) => !agents.includes(a) && a.detect().some((p) => existsSync(p)));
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
    let mcp = flags.has('mcp');
    if (!mcp && !flags.has('no-mcp') && interactive) {
      process.stderr.write(`Installing the artifact7 skill for ${list}.\n`);
      mcp = await ask('Also add the artifact7 MCP server? Agents with a shell do fine without it.', false);
    }
    const skill = await fetchSkill(base);
    const mcpUrl = `${base}/mcp`;
    let anyAdded = false;
    for (const agent of agents) {
      const added: string[] = [];
      const steps: [string, () => Promise<string>][] = [['skill', () => installSkill(agent.skills(), skill)]];
      if (mcp) steps.push(['MCP', () => addMcp(agent, mcpUrl)]);
      for (const [what, step] of steps) {
        try {
          added.push(`${what} ${tilde(await step())}`);
        } catch (e) {
          failures.push(`${agent.name}: ${(e as Error).message}`);
        }
      }
      if (added.length) process.stdout.write(`${agent.name.padEnd(20)} ${added.join(', ')}\n`);
      anyAdded ||= added.length > 0;
    }
    if (anyAdded)
      process.stdout.write(`\nRestart open agent sessions to load it, then ask one to share something as a link.\n`);
  }

  for (const f of failures) process.stderr.write(`artifact7: ${f}\n`);
  return failures.length ? 1 : 0;
}
