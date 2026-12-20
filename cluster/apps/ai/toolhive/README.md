# ToolHive & Model Context Protocol (MCP) Integration Guide

This application deploys **ToolHive** as an enterprise-grade control plane and runtime for managing containerized Model Context Protocol (MCP) servers in the cluster.

---

## Architecture Overview

ToolHive operates in two distinct tiers:

1. **Operator (`operator/`)**: Manages CRDs (`kind: MCPServer`), metrics scraping, Prometheus alerts, Grafana dashboards, and Gateway API routes protected by Pocket ID OIDC authentication.
2. **Servers (`servers/`)**: Contains declarative manifests for isolated production MCP servers and dedicated ExternalSecrets enforcing least privilege.

---

## Connecting External IDEs & Workstation Agents

ToolHive aggregates all active backend MCP servers into a single **Virtual MCP Server (vMCP)** gateway (`toolhive-gateway`).
**You only need to configure a single MCP entry in your agent/IDE settings.**
Do NOT configure individual per-server endpoints; the single vMCP connection automatically exposes all 92+ tools across all backend servers.

### 1. Claude Desktop & Claude Code

Add the single unified vMCP endpoint to your configuration file (e.g., `~/.claude.json` or `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "toolhive": {
      "type": "http",
      "url": "https://toolhive.home.${SECRET_DOMAIN}/mcp"
    }
  }
}
```

Or via the CLI: `claude mcp add --transport http -s user toolhive https://toolhive.home.<domain>/mcp`.

The gateway speaks **streamable HTTP only**. `/sse` returns `400 GET requires an Mcp-Session-Id header`, so legacy SSE clients cannot connect.

### 2. Antigravity / Cursor / Windsurf

Add a single streamable HTTP MCP server under your IDE settings:

- **Type**: Streamable HTTP
- **URL**: `https://toolhive.home.${SECRET_DOMAIN}/mcp`

_Note: If connecting outside your LAN, authenticating through Pocket ID OIDC is required via browser redirect or cookie session._

---

## Connecting In-Cluster Local LLM Deployments

For AI frameworks running directly inside the Kubernetes cluster (e.g., **Open WebUI** or **OpenClaw** in the `ai` namespace), connect over high-speed internal Kubernetes DNS.

### Internal Endpoint Format

`http://vmcp-toolhive-gateway.ai.svc.cluster.local:4483/mcp`

### Open WebUI Setup

1. Navigate to **Admin Panel** $\rightarrow$ **Settings** $\rightarrow$ **Tools / MCP**.
2. Add the internal cluster URL: `http://vmcp-toolhive-gateway.ai.svc.cluster.local:4483/mcp`.
3. Save and verify tool availability across chat sessions.

---

## Active MCP Tool Inventory

| Server Name              | Purpose                                                                                  | Credentials Source                    |
| :----------------------- | :--------------------------------------------------------------------------------------- | :------------------------------------ |
| **`mcp-kubernetes`**     | Pod logs, crashes, events, resource status                                               | Cluster RBAC                          |
| **`mcp-github`**         | GitHub PRs, issues & workflow status                                                     | `mcp-github-secret`                   |
| **`mcp-obsidian-vault`** | Search the Obsidian vault and write notes to its `AI/` folder (basic-memory)             | `obsidian-vault` (LiveSync Setup URI) |
| **`mcp-flux`**           | Flux GitOps reconciliation & drift auditing                                              | `mcp-flux` RBAC                       |
| **`mcp-home-assistant`** | Home Assistant IoT entity & automation control                                           | `mcp-home-assistant-secret`           |
| **`mcp-arr-stack`**      | Sonarr, Radarr, Prowlarr management                                                      | Flux Secrets / Env                    |
| **`mcp-pullmd`**         | Convert any URL to clean Markdown                                                        | None (unauthenticated core)           |
| **`mcp-kitinerary`**     | Extract schema.org Reservation JSON-LD from travel confirmation emails/PDFs/pkpass files | None (no network egress)              |

`mcp-obsidian-vault` is not an operator-managed pod: an `MCPServerEntry` points the gateway at the `obsidian-vault` app ([`../obsidian-vault/`](../obsidian-vault/)).
That app runs the headless Self-hosted LiveSync client, which keeps the vault's files in sync with `obsidian-couchdb`, and [basic-memory](https://github.com/basicmachines-co/basic-memory).
basic-memory rewrites the frontmatter of every note it indexes, so it never sees the vault: it indexes a disposable copy of the vault's Markdown, and only that copy's `AI/` folder is
copied back into the vault. Agents can search every note, but notes they write or edit outside `AI/` stay in the copy and never reach Obsidian. Its credentials come from a LiveSync Setup URI
stored in the Bitwarden item `Obsidian LiveSync Agent` (`setup-uri`, `setup-passphrase`).

---

## Planned & Desired MCP Servers Roadmap (Backlog)

The following target servers are desired for future deployment once verified public images or official solutions are established:

| Server Name               | Target Purpose                                     | Desired Integration            |
| :------------------------ | :------------------------------------------------- | :----------------------------- |
| **`mcp-talos`**           | Talos Linux OS cluster node management             | Sidero / Official Talos Server |
| **`mcp-postgres`**        | Read-only SQL schema inspection and queries        | CloudNative-PG Cluster         |
| **`mcp-forgejo`**         | Self-hosted Forgejo repositories and pull requests | Forgejo Service                |
| **`mcp-gatus`**           | Endpoint health checks and uptime monitoring       | Gatus Dashboard                |
| **`mcp-victoriametrics`** | PromQL metrics queries and alert inspection        | VictoriaMetrics Cluster        |
| **`mcp-cloudflare`**      | Public DNS and Zero Trust tunnel auditing          | Cloudflare API                 |
| **`mcp-traefik`**         | Ingress routing and middleware inspection          | Traefik Controller             |
| **`mcp-kyverno`**         | Policy violation auditing and security compliance  | Kyverno Engine                 |
| **`mcp-searxng`**         | Privacy-focused local web search integration       | SearXNG AI Instance            |
