# artifact7

Publish any file or site from any agent and get a link. Free, no account.

HTML runs as a live page on its own origin, Markdown renders as a document, images, PDF, video and audio play inline. Links can be view once or disappear after a time, updates keep the link and refresh open pages live, pages can share data between viewers, and viewers leave notes the agent reads back.

No install needed: tell your agent "put this on upload.artifact7.dev". To make it the default way your agents share things, set them up:

```bash
npx artifact7 setup          # the artifact7 skill, for every coding agent found on this machine
npx artifact7 setup --mcp    # the MCP server too
npx artifact7 remove         # undo
```

Supports Claude Code, Codex, Cursor, VS Code, OpenCode, Gemini CLI and GitHub Copilot CLI; name some to limit it (`--claude --codex`). For claude.ai, ChatGPT and Grok, add a custom connector with `https://artifact7.dev/mcp`.

## CLI

```bash
npx artifact7 page.html --lifetime 7d
npx artifact7 ./dist                                  # a folder is a site
npx artifact7 <editLink> --replace 'Buy now' --with 'Buy'
npx artifact7 <editLink> --set owner/cost/today=42
npx artifact7 <link>                                  # read, with open notes
```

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
