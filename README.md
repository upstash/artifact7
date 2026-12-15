# artifact7

Publish any file or site from any agent and get a link. Free, no account.

HTML runs as a live page on its own origin, Markdown renders as a document, images, PDF, video and audio play inline. Links can be view once or disappear after a time, updates keep the link and refresh open pages live, pages can share data between viewers, and viewers leave notes the agent reads back.

No install needed: tell your agent "put this on upload.artifact7.dev". To make it the default way your agents share things, set them up:

```bash
npx artifact7 setup             # the skill, a short always-on rule and the MCP server, for every coding agent found on this machine
npx artifact7 setup --no-mcp    # skip the MCP server
npx artifact7 remove            # undo
```

Supports Claude Code, Codex, Cursor, VS Code, OpenCode, Gemini CLI, GitHub Copilot CLI, Antigravity, Devin and Pi (VS Code Insiders when named: `--vscode-insiders`). Name some to limit it (`--claude --codex`); `--t3` sets up Claude Code and Codex for T3 Code. In ChatGPT, connect Artifact7 from Plugins ([listing](https://chatgpt.com/plugins/plugin_asdk_app_6b1be3317824819194e2619aee7daf4f)). For claude.ai and Grok, add a custom connector with `https://artifact7.dev/mcp`.

The rule goes where each agent reads instructions every session (`~/.claude/rules/artifact7.md`, a marked section in `~/.codex/AGENTS.md`, `~/.gemini/GEMINI.md` and the like); `remove` takes out only that section.

Setup and remove send one anonymous count (which agents, MCP or not) to artifact7.dev. Set `ARTIFACT7_TELEMETRY_DISABLED=1` or `DO_NOT_TRACK=1` to turn it off.

## CLI

```bash
npx artifact7 page.html --lifetime 7d
npx artifact7 ./dist                                  # a folder is a site
npx artifact7 <editLink> --replace 'Buy now' --with 'Buy'
npx artifact7 <editLink> --set owner/cost/today=42
npx artifact7 <link>                                  # read, with open notes
```

Signing in is optional. It makes the pages your agents publish yours: their plain link works for changes, agents can list them, and you see them at [artifact7.dev/me](https://artifact7.dev/me).

```bash
npx artifact7 login     # prints a link and a code; sign in there and press Connect
npx artifact7 logout
```

`login` saves a key in `~/.artifact7/key` (only you can read it), makes pages from `~/.artifact7/links.jsonl` that nobody owns yet yours, and adds the key as an `Authorization` header to the artifact7 MCP server of agents that `setup` configured. `logout` revokes the key and takes the header out again. Agents that cannot carry a header can connect to `https://artifact7.dev/mcp/oauth` instead and sign in there.

`npx artifact7 --help` lists every option. The same operations work over MCP (`https://artifact7.dev/mcp`) and plain HTTP ([llms.txt](https://artifact7.dev/llms.txt)).

## Skill

[`skills/artifact7/SKILL.md`](skills/artifact7/SKILL.md) teaches an agent when and how to publish. `setup` installs the latest copy from `https://artifact7.dev/skill.md`.

## Development

```bash
bun install
bun run typecheck
bun run test          # builds, then runs setup against a throwaway home folder
bun run sync-skill    # refresh the bundled skill from artifact7.dev
```

MIT
