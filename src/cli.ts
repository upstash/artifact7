#!/usr/bin/env node
// artifact7 CLI: the same two operations as the MCP server and the HTTP API, publish and read.
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';

const BASE = (process.env.ARTIFACT7_URL ?? 'https://artifact7.vercel.app').replace(/\/$/, '');

const USAGE = `artifact7: publish any file and get a link.

  artifact7 <file> [options]          publish a file (use - for stdin)
  artifact7 <file> --edit <editLink>  update it, same link
  artifact7 --edit <editLink> [opts]  change settings only
  artifact7 <link> [--password x]     read an artifact (text to stdout, binary to a file)

Options:
  --name <name>          file name (decides how it renders); default: the file's name
  --type <mime>          MIME type when the name has no extension
  --lifetime <time>      10m, 2h, 7d, 1y, forever (default). 0 deletes
  --max-opens <n>        views allowed from now on (1 = view once), or "unlimited"
  --password <pw>        viewers must enter it ("" removes it)
  --base-version <n>     refuse the update if the artifact changed since version n
  --version <n>          (read) an older version; needs the editLink
  --out <path>           (read) where to save a binary file (default artifact7-<name>; never overwrites)
  --json                 print the full JSON response

Env: ARTIFACT7_URL (default ${BASE})`;

type Opts = Record<string, string | true>;

const FLAGS = new Set(['name', 'type', 'edit', 'lifetime', 'max-opens', 'password', 'base-version', 'version', 'out']);
const ALIASES: Record<string, string> = { maxOpens: 'max-opens', baseVersion: 'base-version', 'max_opens': 'max-opens', 'base_version': 'base-version' };

function parse(argv: string[]): { pos: string[]; opts: Opts } {
  const pos: string[] = [];
  const opts: Opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--json') opts.json = true;
    else if (a.startsWith('--')) {
      const [raw, inline] = a.slice(2).split(/=(.*)/s, 2);
      // Same names as the API work too (--maxOpens). An unknown flag is an error: dropping
      // --max-open silently would publish a "burn after one open" secret with unlimited opens.
      const k = FLAGS.has(raw!) ? raw! : ALIASES[raw!];
      if (!k) die(`unknown option --${raw}. Run artifact7 --help.`);
      const v = inline ?? argv[++i];
      if (v === undefined) die(`--${raw} needs a value`);
      opts[k] = v;
    } else pos.push(a);
  }
  return { pos, opts };
}

function die(msg: string): never {
  process.stderr.write(`artifact7: ${msg}\n`);
  process.exit(1);
}

/** A link, or a bare artifact id (10 characters) that is not a file here. */
const isLink = (s: string) => /^https?:\/\//.test(s) || (/^[a-z2-9]{10}$/.test(s) && !existsSync(s));

async function stdin(): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return new Uint8Array(Buffer.concat(chunks));
}

async function call(path: string, init: RequestInit) {
  const res = await fetch(`${BASE}${path}`, init);
  const data = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as Record<string, any>;
  if (!res.ok) die(String(data.error ?? `HTTP ${res.status}`));
  return data;
}

async function main() {
  const { pos, opts } = parse(process.argv.slice(2));
  if (opts.help || (pos.length === 0 && !opts.edit)) {
    process.stdout.write(USAGE + '\n');
    process.exit(opts.help ? 0 : 1);
  }
  const str = (k: string) => (typeof opts[k] === 'string' ? (opts[k] as string) : undefined);
  const target = pos[0];

  if (target && isLink(target)) {
    const body: Record<string, unknown> = { link: target };
    if (str('password') !== undefined) body.password = str('password');
    if (str('version')) body.version = Number(str('version'));
    const r = await call('/api/read', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
    if (opts.json) return void process.stdout.write(JSON.stringify(r, null, 2) + '\n');
    const printComments = () => {
      if (!r.comments?.length) return;
      process.stderr.write(`\n--- ${r.comments.length} comment(s) ---\n`);
      // Comments come from anyone with the link: strip terminal control codes.
      const clean = (t: string) => String(t).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
      for (const c of r.comments) {
        const quote = c.quote ? ` on "${clean(c.quote.replace(/\s+/g, ' ')).slice(0, 120)}"` : '';
        process.stderr.write(`[v${c.version}] ${clean(c.author) || 'Anonymous'}${quote}: ${clean(c.text)}\n`);
      }
    };
    if (typeof r.content === 'string') {
      process.stdout.write(r.content);
      printComments();
      return;
    }
    // The publisher picks the name, so never trust it as a path and never overwrite.
    const safe = String(r.name).replace(/^.*[\\/]/, '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '') || 'file';
    const out = str('out') ?? `artifact7-${safe}`;
    const res = await fetch(r.url);
    if (!res.ok) die(`download failed: HTTP ${res.status}`);
    await writeFile(out, new Uint8Array(await res.arrayBuffer()), { flag: 'wx' }).catch((e: NodeJS.ErrnoException) =>
      die(e.code === 'EEXIST' ? `${out} already exists; pass --out <path>` : e.message),
    );
    process.stderr.write(`saved ${out} (${r.type}, ${r.size} bytes)\n`);
    printComments();
    return;
  }

  let content: Uint8Array | undefined;
  let name = str('name');
  if (target === '-') content = await stdin();
  else if (target) {
    content = new Uint8Array(await readFile(target).catch(() => die(`cannot read ${target}`)));
    name ??= basename(target);
  }
  const q = new URLSearchParams();
  const map: Record<string, string> = { name: 'name', edit: 'edit', lifetime: 'lifetime', 'max-opens': 'maxOpens', password: 'password', 'base-version': 'baseVersion', type: 'type' };
  for (const [flag, param] of Object.entries(map)) {
    const v = flag === 'name' ? name : str(flag);
    if (v !== undefined) q.set(param, v);
  }
  const r = await call(`/api/publish?${q}`, { method: 'POST', body: content ?? null });
  if (opts.json) return void process.stdout.write(JSON.stringify(r, null, 2) + '\n');
  if (r.deleted) return void process.stdout.write('deleted\n');
  const lines = [
    r.link,
    `edit: ${r.editLink}`,
    `v${r.version} · ${r.type} · ${r.size} bytes` +
      (r.expiresAt ? ` · expires ${r.expiresAt}` : '') +
      (r.opensLeft !== null ? ` · ${r.opensLeft === 1 ? 'view once' : r.opensLeft <= 0 ? 'opened (no views left)' : `${r.opensLeft} views left`}` : '') +
      (r.hasPassword ? ' · password' : ''),
  ];
  process.stdout.write(lines.join('\n') + '\n');
}

main().catch((e) => die(e instanceof Error ? e.message : String(e)));
