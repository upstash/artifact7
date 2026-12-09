#!/usr/bin/env node
// artifact7 CLI: the same two operations as the MCP server and the HTTP API, publish and read.
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { authHeader, DEFAULT_BASE, readKey } from './key';
import { login, logout } from './login';
import { runSetup } from './setup';

const BASE = (process.env.ARTIFACT7_URL ?? DEFAULT_BASE).replace(/\/$/, '');
/** Signed in (artifact7 login): sent with every publish and read, only to the server that issued it. */
const KEY = readKey(BASE);

const USAGE = `artifact7: publish any file or folder and get a link.

  artifact7 <file|folder> [options]      publish (use - for stdin); a folder is a site, index.html first
                                         (dotfiles such as .env and node_modules are left out)
  artifact7 <file|folder> --edit <editLink>  update it, same link (signed in, the page's link works too)
  artifact7 <editLink> [options]         change one thing: --replace, --set, --resolve, --reply or a setting
  artifact7 <link> [read options]        read an artifact (text to stdout, binary to a file, notes to stderr)
  artifact7 setup [--no-mcp]             teach the coding agents on this machine to use artifact7 (remove: undo)
                                         (a file named setup or remove: publish it as ./setup)
  artifact7 login                        optional: sign in, so your artifacts are yours (their link works for changes,
                                         and agents can list them); also signs in the agents' MCP server
  artifact7 logout                       sign out here and in the agents' MCP server

Publish options:
  --name <name>            file name (decides how it renders); default: the file's name
  --type <mime>            MIME type when the name has no extension
  --file <path>            which file of a site the content or --replace changes
  --replace <find> --with <text>   swap text that appears exactly once (repeat both for more)
  --set <key>=<json>       write a store key (repeatable; a value that is not JSON is a string)
  --unset <key>            delete a store key
  --resolve <noteId>[=<reply>]  close a viewer's note (repeatable)
  --reply <noteId>=<text>       answer a note and leave it open (repeatable)
  --lifetime <time>        10m, 2h, 7d, 1y, forever (default). 0 deletes
  --max-opens <n>          views allowed from now on (1 = view once), or "unlimited"
  --password <pw>          viewers must enter it ("" removes it)

Read options:
  --find <text>            lines containing it, with context
  --prefix <prefix>        store keys under it (tasks/), or one key
  --file <path>            a file of a site
  --version <n>            an older version (needs the editLink)
  --password <pw>          for a password-protected link
  --out <path>             where to save a binary file (default artifact7-<name>; never overwrites)

  --json                   print the full JSON response

Env: ARTIFACT7_URL (default ${BASE})`;

type Opts = { [k: string]: string | true | string[] };

const SINGLE = new Set(['name', 'type', 'edit', 'lifetime', 'max-opens', 'password', 'version', 'out', 'file', 'find', 'prefix']);
const MULTI = new Set(['replace', 'with', 'set', 'unset', 'resolve', 'reply']);
const ALIASES: Record<string, string> = { maxOpens: 'max-opens', max_opens: 'max-opens' };

function parse(argv: string[]): { pos: string[]; opts: Opts } {
  const pos: string[] = [];
  const opts: Opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--json') opts.json = true;
    else if (a.startsWith('--')) {
      const [raw, inline] = a.slice(2).split(/=(.*)/s, 2);
      // An unknown flag is an error: dropping --max-open silently would publish a view-once secret with unlimited opens.
      const k = SINGLE.has(raw!) || MULTI.has(raw!) ? raw! : ALIASES[raw!];
      if (!k) die(`unknown option --${raw}. Run artifact7 --help.`);
      const v = inline ?? argv[++i];
      if (v === undefined) die(`--${raw} needs a value`);
      if (MULTI.has(k)) ((opts[k] as string[] | undefined) ?? (opts[k] = [])).push(v);
      else opts[k] = v;
    } else pos.push(a);
  }
  return { pos, opts };
}

function die(msg: string): never {
  process.stderr.write(`artifact7: ${msg}\n`);
  process.exit(1);
}

/** A link, or a bare artifact id (`4v26wsjtfk` or `pomodoro-timer-x7k2m9qd`) that is not a file here. */
const isLink = (s: string) => /^https?:\/\//.test(s) || (/^(?:[a-z2-9]{10}|(?=.{11,40}$)[a-z0-9]+(?:-[a-z0-9]+)*-[a-z2-9]{8})$/.test(s) && !existsSync(s));
const isEditLink = (s: string) => /^https?:\/\/[^?]+\?(.*&)?edit=/.test(s);

async function stdin(): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return new Uint8Array(Buffer.concat(chunks));
}

async function call(path: string, init: RequestInit): Promise<Record<string, any>> {
  const res = await fetch(`${BASE}${path}`, { ...init, headers: { ...(init.headers as Record<string, string>), ...authHeader(KEY) } });
  const data = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as Record<string, any>;
  if (!res.ok) die(String(data.error ?? `HTTP ${res.status}`));
  return data;
}
const postJson = (path: string, body: unknown) => call(path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });

/** Notes come from anyone with the link: strip terminal control codes. */
const clean = (t: unknown) => String(t ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');

function printNotes(notes: any[] | undefined, open?: number) {
  if (!notes?.length) return;
  const total = Math.max(open ?? 0, notes.length);
  const shown = total > notes.length ? ` (newest ${notes.length} shown)` : '';
  process.stderr.write(`\n--- ${total} open note(s)${shown}; answer with --reply <id>=<text>, close with --resolve <id>[=<reply>] ---\n`);
  for (const n of notes) {
    const on = n.on ? ` on "${clean(n.on).replace(/\s+/g, ' ').slice(0, 120)}"` : '';
    process.stderr.write(`${n.id} ${clean(n.by) || 'Someone'}${on}${n.file ? ` (${clean(n.file)})` : ''}: ${clean(n.text)}\n`);
    for (const r of n.replies ?? []) process.stderr.write(`  ${r.agent ? 'Agent' : clean(r.by) || 'Someone'}: ${clean(r.text)}\n`);
  }
}

async function readCmd(link: string, opts: Opts, str: (k: string) => string | undefined) {
  const body: Record<string, unknown> = { link };
  for (const k of ['password', 'find', 'prefix', 'file'] as const) if (str(k) !== undefined) body[k] = str(k);
  if (str('version')) body.version = Number(str('version'));
  if (body.find === undefined && body.prefix === undefined) body.content = true;
  const r = await postJson('/api/read', body);
  // Big stores come in pages: follow them so --prefix prints every key. On a view-limited share link each page spends a
  // view, so only the first page is read there.
  const limited = r.opensLeft !== undefined && r.opensLeft !== null && !/[?&]edit=/.test(link);
  if (limited && r.store?.next) process.stderr.write('Only the first page of the shared data: each further page would spend a view.\n');
  for (let after = limited ? undefined : r.store?.next; after; ) {
    const more = await postJson('/api/read', { ...body, after });
    // The first page's rev is the snapshot's.
    r.store = { ...more.store, rev: r.store.rev, entries: { ...r.store.entries, ...more.store?.entries } };
    after = more.store?.next && more.store.next !== after ? more.store.next : undefined;
  }
  if (opts.json) return void process.stdout.write(JSON.stringify(r, null, 2) + '\n');
  if (r.matches !== undefined) {
    if (typeof r.matches === 'string') process.stdout.write(r.matches + '\n');
    else for (const m of r.matches) process.stdout.write(`--- line ${m.line}\n${m.text}\n`);
  }
  if (r.store) process.stdout.write(JSON.stringify(Object.fromEntries(Object.entries(r.store.entries).map(([k, e]: [string, any]) => [k, e.v])), null, 2) + '\n');
  if (typeof r.content === 'string') process.stdout.write(r.content);
  else if (r.download) {
    // The publisher picks the name, so never trust it as a path and never overwrite.
    const fileName = String(r.file ?? str('file') ?? r.name);
    const safe = fileName.replace(/^.*[\\/]/, '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '') || 'file';
    const out = str('out') ?? `artifact7-${safe}`;
    const res = await fetch(r.download);
    if (!res.ok) die(`download failed: HTTP ${res.status}`);
    await writeFile(out, new Uint8Array(await res.arrayBuffer()), { flag: 'wx' }).catch((e: NodeJS.ErrnoException) =>
      die(e.code === 'EEXIST' ? `${out} already exists; pass --out <path>` : e.message),
    );
    process.stderr.write(`saved ${out}\n`);
  } else if (r.note) process.stderr.write(`${r.note}\n`);
  printNotes(r.notes, r.openNotes);
}

// ---------- folders ----------

/** Never published from a folder: dotfiles (.env, .git, .npmrc) and node_modules. */
const skipped = (name: string) => name.startsWith('.') || name === 'node_modules';
/** Files this small go inline in the publish request; the rest upload to their own URLs. */
const INLINE_MAX = 256 * 1024;
const INLINE_TOTAL = 8 * 1024 * 1024;
/** One file sent in the publish request itself (the server holds up to 16 MB; base64 in JSON adds a third). */
const SINGLE_MAX = 12 * 1024 * 1024;

async function walk(dir: string, root = dir, out: string[] = []): Promise<string[]> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (skipped(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) await walk(p, root, out);
    else if (e.isFile()) out.push(p);
    else if (e.isSymbolicLink()) {
      // Linked files are published as files; linked folders are left out (they can loop).
      const st = statSync(p, { throwIfNoEntry: false });
      if (st?.isFile()) out.push(p);
      else process.stderr.write(`skipped ${relative(root, p)} (a link to a folder or to nothing)\n`);
    }
  }
  return out;
}

function hashFile(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(path).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

async function readRange(path: string, offset: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Buffer[] = [];
  for await (const c of createReadStream(path, { start: offset, end: offset + length - 1 })) chunks.push(c as Buffer);
  return new Uint8Array(Buffer.concat(chunks));
}

async function put(url: string, body: Uint8Array<ArrayBuffer>) {
  for (let attempt = 0; ; attempt++) {
    let err: string;
    try {
      const res = await fetch(url, { method: 'PUT', body });
      if (res.ok || res.status === 409) return; // 409: already uploaded by an earlier try
      err = ((await res.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${res.status}`;
      if (res.status < 500) die(`upload failed: ${err}`);
    } catch (e) {
      err = (e as Error).message; // network error: worth another try
    }
    if (attempt >= 2) die(`upload failed: ${err}`);
    await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
  }
}

async function publishFolder(dir: string, params: Record<string, unknown>) {
  const paths = await walk(dir);
  if (!paths.length) die(`${dir} has no files`);
  return publishFiles(
    paths.map((p) => [relative(dir, p).split(sep).join('/'), p]),
    params,
  );
}

/** [artifact path, local file] pairs: small ones inline, the rest by upload URL, then finalize. */
async function publishFiles(entries: [string, string][], params: Record<string, unknown>) {
  let inlineBytes = 0;
  const files: Record<string, unknown>[] = [];
  const local = new Map<string, string>();
  for (const [path, p] of entries) {
    local.set(path, p);
    const size = statSync(p).size;
    if (size <= INLINE_MAX && inlineBytes + size <= INLINE_TOTAL) {
      inlineBytes += size;
      files.push({ path, content: (await readFile(p)).toString('base64'), encoding: 'base64' });
    } else files.push({ path, size, sha256: await hashFile(p) });
  }
  const r = await postJson('/api/publish', { ...params, files });
  if (!r.uploads?.length) return r;
  let done = 0;
  const jobs: (() => Promise<void>)[] = [];
  for (const u of r.uploads) {
    const p = local.get(u.path)!;
    if (u.url) jobs.push(async () => put(u.url, new Uint8Array(await readFile(p))));
    else for (const part of u.parts) jobs.push(async () => put(part.url, await readRange(p, part.offset, part.length)));
  }
  const total = jobs.length;
  // A few at a time; big parts are 50 MB each.
  await Promise.all(
    Array.from({ length: Math.min(4, total) }, async () => {
      for (let job = jobs.shift(); job; job = jobs.shift()) {
        await job();
        process.stderr.write(`\ruploaded ${++done}/${total}`);
      }
    }),
  );
  process.stderr.write('\n');
  return postJson('/api/publish', { edit: r.editLink ?? params.edit, finalize: r.pending });
}

// ---------- main ----------

function storeWrites(opts: Opts): Record<string, unknown> | undefined {
  const set: Record<string, unknown> = {};
  for (const kv of (opts.set as string[] | undefined) ?? []) {
    const at = kv.indexOf('=');
    if (at < 1) die(`--set needs key=value (got ${kv})`);
    const raw = kv.slice(at + 1);
    let v: unknown = raw;
    try {
      v = JSON.parse(raw);
    } catch {}
    // JSON has no Infinity: 1e400 would arrive as null, which deletes the key.
    if (typeof v === 'number' && !Number.isFinite(v)) v = raw;
    set[kv.slice(0, at)] = v;
  }
  for (const k of (opts.unset as string[] | undefined) ?? []) set[k] = null;
  return Object.keys(set).length ? set : undefined;
}

function summary(r: Record<string, any>): string {
  if (r.deleted) return 'deleted';
  const facts =
    `v${r.version} · ${r.type} · ${r.files > 1 ? `${r.files} files, ` : ''}${r.size} bytes` +
    (r.expiresAt ? ` · expires ${r.expiresAt}` : '') +
    (r.opensLeft !== null && r.opensLeft !== undefined ? ` · ${r.opensLeft === 1 ? 'view once' : r.opensLeft <= 0 ? 'no views left' : `${r.opensLeft} views left`}` : '') +
    (r.hasPassword ? ' · password' : '');
  const lines = [r.link];
  if (r.editLink) lines.push(`edit: ${r.editLink}`);
  lines.push(facts);
  if (r.set) lines.push(`store rev ${r.set.rev}`);
  if (r.resolved?.length) lines.push(`closed notes: ${r.resolved.join(', ')}`);
  if (r.replied?.length) lines.push(`replied to notes: ${r.replied.join(', ')}`);
  return lines.join('\n');
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  // Always the command, even with a file or folder of that name here (publishing it by mistake would make it public):
  // `artifact7 ./setup` publishes that one.
  if (command === 'setup' || command === 'remove') process.exit(await runSetup(command, rest, BASE));
  if ((command === 'login' || command === 'logout') && !rest.length) process.exit(await (command === 'login' ? login : logout)(BASE));
  const { pos, opts } = parse(process.argv.slice(2));
  if (opts.help || (pos.length === 0 && !opts.edit)) {
    process.stdout.write(USAGE + '\n');
    process.exit(opts.help ? 0 : 1);
  }
  const str = (k: string) => (typeof opts[k] === 'string' ? (opts[k] as string) : undefined);
  let target = pos[0];
  let edit = str('edit');

  const set = storeWrites(opts);
  const replaces = (opts.replace as string[] | undefined) ?? [];
  const withs = (opts.with as string[] | undefined) ?? [];
  if (replaces.length !== withs.length) die('each --replace needs a --with');
  const resolve = (opts.resolve as string[] | undefined)?.reduce<Record<string, string>>((o, r) => {
    const at = r.indexOf('=');
    o[at < 0 ? r : r.slice(0, at)] = at < 0 ? '' : r.slice(at + 1);
    return o;
  }, {});
  const reply = (opts.reply as string[] | undefined)?.reduce<Record<string, string>>((o, r) => {
    const at = r.indexOf('=');
    if (at < 1) die('--reply takes <noteId>=<text>');
    o[r.slice(0, at)] = r.slice(at + 1);
    return o;
  }, {});
  const setting = ['lifetime', 'max-opens', 'name'].some((k) => str(k) !== undefined);
  const changes = set || replaces.length || resolve || reply || setting || str('password') !== undefined;

  // A link alone reads; a link with changes writes (the editLink for everything, the share link for store keys).
  // Signed in, the page's own link works for everything too, for its owner and its editors; a visitor's store write
  // (--set outside owner/, with the page's --password if it has one) still goes through the share link.
  if (target && isLink(target)) {
    if (!changes) return readCmd(target, opts, str);
    const visitorWrite = !!set && !setting && !replaces.length && !resolve && !reply && !Object.keys(set).some((k) => k.startsWith('owner/'));
    if (isEditLink(target) || (KEY && !visitorWrite)) edit = target;
    else if (!set || replaces.length || resolve || reply) die('changes need the editLink (only --set works with the share link), or artifact7 login if the page is yours');
    target = undefined;
  }

  const params: Record<string, unknown> = {};
  if (edit) params.edit = edit;
  else if (!target && pos[0]) params.link = pos[0];
  const settings: Record<string, string> = { name: 'name', type: 'type', file: 'file', lifetime: 'lifetime', 'max-opens': 'maxOpens', password: 'password' };
  for (const [flag, p] of Object.entries(settings)) if (str(flag) !== undefined) params[p] = str(flag);
  if (set) params.set = set;
  if (resolve) params.resolve = resolve;
  if (reply) params.reply = reply;
  if (replaces.length) params.replace = replaces.map((find, i) => ({ find, with: withs[i] }));

  let r: Record<string, any>;
  if (target && target !== '-' && existsSync(target) && statSync(target).isDirectory()) {
    params.name ??= basename(target.replace(/[\\/]+$/, ''));
    r = await publishFolder(target, params);
  } else if (target) {
    if (target !== '-' && !params.file) params.name ??= basename(target);
    const size = target === '-' ? 0 : (statSync(target, { throwIfNoEntry: false })?.size ?? die(`cannot read ${target}`));
    if (size > SINGLE_MAX) {
      // Too big to send in one request: the upload path, as a one-file artifact.
      if (params.file) die(`files over ${SINGLE_MAX / 1024 / 1024} MB inside a site: publish the whole folder`);
      r = await publishFiles([[String(params.name), target]], params);
      if (opts.json) return void process.stdout.write(JSON.stringify(r, null, 2) + '\n');
      return void process.stdout.write(summary(r) + '\n');
    }
    const content = target === '-' ? await stdin() : new Uint8Array(await readFile(target).catch(() => die(`cannot read ${target}`)));
    if (content.byteLength > SINGLE_MAX) die(`stdin over ${SINGLE_MAX / 1024 / 1024} MB: save it to a file and publish the file`);
    if (params.set || params.resolve || params.reply || params.replace) r = await postJson('/api/publish', { ...params, content: Buffer.from(content).toString('base64'), encoding: 'base64' });
    else {
      const q = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
      r = await call(`/api/publish?${q}`, { method: 'POST', body: content, headers: { 'content-type': 'application/octet-stream' } });
    }
  } else r = await postJson('/api/publish', params);

  if (opts.json) return void process.stdout.write(JSON.stringify(r, null, 2) + '\n');
  process.stdout.write(summary(r) + '\n');
}

main().catch((e) => die(e instanceof Error ? e.message : String(e)));
