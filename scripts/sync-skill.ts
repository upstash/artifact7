// Refreshes skills/artifact7/SKILL.md from the live site, which is where the skill is maintained.
// `setup` downloads the live copy too; this one is the fallback bundled into the CLI and the file skill installers read.
// Always production: the site rewrites the skill's links to whichever host serves it, and this copy ships in the package.
const base = 'https://artifact7.dev';
const res = await fetch(`${base}/skill.md`);
if (!res.ok) throw new Error(`${base}/skill.md: HTTP ${res.status}`);
const text = await res.text();
if (!/^---\nname: artifact7\n/.test(text)) throw new Error(`${base}/skill.md does not look like the artifact7 skill`);
await Bun.write(new URL('../skills/artifact7/SKILL.md', import.meta.url), text);
console.log(`skills/artifact7/SKILL.md updated from ${base}/skill.md`);
