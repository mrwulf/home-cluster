# Agent memory (Obsidian vault via MCP)

Agents share one long-term memory: the Obsidian vault, exposed as the `mcp-obsidian-vault` tools on the ToolHive gateway
(see [cluster/apps/ai/toolhive/README.md](../cluster/apps/ai/toolhive/README.md) for connecting to the gateway).

## How it works

- The `obsidian-vault` app syncs the vault from CouchDB with the headless Self-hosted LiveSync client.
- basic-memory indexes a disposable **copy** of the vault's Markdown, never the vault itself.
  It adds a `permalink:` to the frontmatter of every note it indexes, and LiveSync would replicate that to every device.
- Agents can search every note. Only the copy's `AI/` folder is copied back into the vault, where LiveSync sends it to Obsidian.
  A note written or edited anywhere else stays in the copy and never reaches Obsidian.
- A note deleted from `AI/` in Obsidian is copied back until it is also removed from the copy.

## What to tell other agents

Paste this into the agent's instructions file (`CLAUDE.md`, `AGENTS.md`, or the tool's equivalent), after connecting it to the gateway:

```markdown
## Memory

You have a long-term memory through the `mcp-obsidian-vault` MCP tools.

- Before starting a task, search it for earlier decisions, known dead ends,
  and context on the system you are about to change.
- After finishing, save durable findings as a note: a root cause, a
  non-obvious constraint, or a decision and its reason. Do not save what the
  repo or git history already records.
- Write notes only under the `AI/` folder, for example `AI/<project>/<topic>`.
  Notes written anywhere else are lost.
- Never put secrets, tokens, or personal data in a note. The vault syncs to
  personal devices.
- Search before writing, and update an existing note rather than creating a
  duplicate.
```

## Checking it works

Ask the agent to write a note under `AI/`, then look for it in Obsidian within a couple of minutes (the copy runs every 60 seconds, then LiveSync syncs it).
