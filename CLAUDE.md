# CLAUDE.md

Guidance for working in this repository. Read this before adding or changing anything.

## What this repo is

A GitOps-managed home Kubernetes cluster. The cluster runs on **Talos Linux**; everything in the cluster is reconciled from this Git repo by **Flux**.
There is no `kubectl apply` workflow — you change YAML, it gets committed, and Flux applies it. Talos node/control-plane config is declared in [talos/patches/](talos/patches/) and rendered with native `talosctl` via `task talos:generate-configs`.

## Non-negotiable rules

These apply to **every** change. Do not check anything in that violates them.

0. **Check [TODO.md](TODO.md) before applying a fix or merging a Renovate PR.** It tracks
   known-broken/blocked items (upstream regressions, unreviewed updates, open investigations) —
   a version bump or "fix" that looks obviously right may already be a known dead end there.

1. **Tests must pass before commit.** Run:

   ```sh
   mise x -- task test:all
   ```

   This is `lint:all` (markdown, yaml, kubeconform, prettier/format) + `flux:validate` + `flate:all`.
   `flux:validate` runs `flux build kustomization --dry-run` over each top-level kustomization (cluster-meta, cluster-apps) and then `flux check`.
   `flate:all` fully renders every HelmRelease (Helm template + `postRenderers`) and Kustomization with [flate](https://github.com/home-operations/flate) — this is what actually catches a
   `postRenderers` strategic-merge patch with no unique target (e.g. a missing `namespace:` on the patch metadata), which `flux build --dry-run` does not render far enough to catch.
   Note: `flux:check` is `ignore_error: true` (it needs a live cluster), but `flux:build` and `flate:all` fail the task, so `lint:all`, `flux:build`, and `flate:all` are the hard gate.
   `flux-local` is only used by the separate `flux:diff:*` tasks (not part of `test:all`). CI runs the same checks via `test:all` (lint + flux:validate) and a separate `flate.yaml` workflow — keep both green.

2. **Every external artifact must be tracked by Renovate.** Charts, container images, GitHub-release tarballs, CRDs — all of it. If you add a dependency Renovate can't see, you've created drift.
   Make it trackable (see the Renovate section) and confirm it shows up on the **Renovate Dashboard** issue after the first run. Pin exact versions; never use `latest` for anything that ships to the cluster.

3. **Secrets are always SOPS-encrypted (age).** Never commit plaintext secrets. Files are `*.sops.yaml`; only `data`/`stringData` are encrypted. The age recipient is configured in [.sops.yaml](.sops.yaml). Use `task sops:...` helpers.

4. **Conventional commits, kept short.** `feat(scope): ...`, `fix(scope): ...`, etc. — Renovate relies on semantic commits. Keep messages to a few lines; do **not** add `Co-Authored-By` or other AI-attribution trailers.

5. **Keep documentation current.** A change that makes [README.md](README.md) or this file wrong is not done until the docs are fixed in the same change.
   When you add/remove a component, change the repo layout, swap a tool, or alter the workflow, update the affected docs.
   Docs must stay factual — describe what the repo actually does, not what it used to or might.

6. **Never set CPU limits.** CPU limits can cause unnecessary throttling in Kubernetes. Always define CPU requests to guarantee resources, but avoid setting CPU limits.
   The Kyverno policy [require-requests-limits](cluster/apps/system/kyverno/policies/audit-pod-resources.yaml) requires cpu+memory requests and a memory limit
   on every container — **including init containers**, which are easy to miss since they only run briefly at pod startup.

7. **Protect PII and local paths.** Never commit local filesystem paths, personal usernames, or any Personally Identifiable Information (PII).
   Since this repository is public, all local paths and personal metadata must be kept strictly out of committed code and documentation.
   This covers **everything that becomes public, not only files**: commit messages, PR titles and bodies, issue and review comments, code comments, and doc examples.
   The pre-commit PII hook only scans files, so it never sees PR text or commit messages — the check there is yours.
   - Counts as PII: full names, a household member's first name tied to a real trip or record, email addresses, confirmation/ticket/account numbers,
     real itineraries (airline, route, dates), and internal record ids (trip, member, execution) taken from live data.
   - When a real event is the repro (a forwarded booking, a live record), describe the failure generically ("an airline round trip", "a family member") and use placeholders in examples: `Jane Doe`, `ABC`, `example.com`.
   - Before `git commit`, `gh pr create`, and `gh pr edit`, reread the text you are about to publish for the above. If the real detail is needed to debug, keep it in the session, not in the repo.

8. **Strictly adhere to the DRY (Don't Repeat Yourself) principle.** Never duplicate configurations, secrets, credentials, or code patterns across the cluster unless explicitly allowed to deviate.
   Any intentional deviation must be documented with a clear comment explaining why.

9. **Enforce least privilege and security isolation.** Workloads and tools must only have access to the bare minimum secrets, credentials, and network permissions required for their specific function.
   Never create monolithic shared secrets across multiple separate components.

10. **Completely fulfill approved implementation plans.** Before concluding execution, review the approved implementation plan to verify that
    all agreed-upon design details (authentication, secrets, networking, observability) are fully built and tested.

11. **Verify and pin container image tags.** Never use mutable `latest` image tags — always specify explicit, stable version tags for all container workloads and MCP servers.

12. **Use the tools you have.** Use the MCP servers you have whenever possible. Additional local tools are managed via `mise`. There are some common tasks defined in `Taskfile.yml`. You can also run `task` to see the available tasks.

13. **Always use the Obsidian vault memory MCP.** Before starting, search `mcp-obsidian-vault` for earlier decisions and known dead ends; after finishing, save durable findings under `AI/home-cluster/`.
    Never store secrets, tokens, or PII in a note. See [docs/agent_memory.md](docs/agent_memory.md).

14. **Work in a git worktree or a clean branch, never in a dirty checkout.** Start every task from a fresh worktree (`git worktree add <path> -b <user>/<topic> origin/main`) or a clean branch off `main`.
    Do not pile changes onto an unrelated branch or a working tree that has uncommitted changes from other work.

15. **A PR is always the end of coding work.** When the change is committed and `task test:all` passes, push the branch and open a PR without asking. Never stop to ask whether a PR is wanted.
    This covers opening the PR only, not merging it. Rule 7 applies to the PR title and body.

## Toolchain

| Concern           | Choice                                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| OS / node config  | Talos Linux (`talosctl`, [talos/patches/](talos/patches/))                                                                     |
| GitOps engine     | Flux                                                                                                                           |
| CNI / LB          | Cilium (BPF, no kube-proxy; L2/BGP LB)                                                                                         |
| Ingress           | Traefik via **Gateway API** (`internal-gateway` / `external-gateway` in `networking`)                                          |
| Auth              | Pocket ID (OIDC for capable apps; Traefik forward-auth via oauth2-proxy otherwise)                                             |
| Secrets           | SOPS+age (in-repo) and External Secrets Operator → Bitwarden (`ClusterSecretStore`)                                            |
| Policy            | Kyverno                                                                                                                        |
| Generic app chart | **bjw-s `app-template`** (OCI, pinned in [oci/app-template.yaml](cluster/flux/meta/repositories/oci/app-template.yaml))        |
| Metrics           | VictoriaMetrics + prometheus-operator (`ServiceMonitor` CRD)                                                                   |
| Dashboards        | grafana-operator (`GrafanaDashboard` CRD)                                                                                      |
| Timezone          | **k8tz** injects TZ cluster-wide — do **not** set per-app `TZ` env                                                             |
| Local tooling     | **mise** ([mise.toml](mise.toml)) pins kubectl, task, flux2, kubeconform, flux-local, etc. Run everything through `mise x --`. |
| Task runner       | go-task ([Taskfile.yml](Taskfile.yml) + [.taskfiles/](.taskfiles/))                                                            |

## Repository layout

```text
cluster/
  flux/meta/repositories/
    oci/     # OCIRepository sources (preferred)
    helm/    # HelmRepository sources (when no OCI exists)
  apps/
    <namespace>/             # one dir per namespace
      kustomization.yaml     # lists each app's ks.yaml + namespace.yaml
      <app>/
        ks.yaml              # Flux Kustomization (targetNamespace, path)
        app/
          kustomization.yaml # plain kustomize: lists the resources
          helmrelease.yaml   # (or helm-release.yaml — both spellings exist)
          httproute.yaml     # Gateway API route, if exposed
          *.sops.yaml        # SOPS secrets, if any
          externalsecret.yaml # ESO/Bitwarden, if used
talos/                       # patches/, schematic.yaml, talenv.yaml, talsecret.sops.yaml
.taskfiles/                  # task definitions
.github/renovate*            # Renovate config + custom managers
```

## Adding an app — the standard pattern

1. **Source the chart.** Prefer an `OCIRepository` under `cluster/flux/meta/repositories/oci/` and register it in that dir's `kustomization.yaml`. Use `app-template` for most services.
   If a chart has no upstream OCI artifact, use the cosign-signed `ghcr.io/home-operations/charts-mirror/<chart>` OCI mirror before falling back to a `HelmRepository`. Pin the version on the `OCIRepository` `ref.tag`.
2. **HelmRelease.** For OCI sources, reference the source with `chartRef` (kind `OCIRepository`), **not** `chart.spec` — see [forgejo](cluster/apps/development/forgejo/app/helm-release.yaml)
   and [headlamp](cluster/apps/monitoring/headlamp/app/helmrelease.yaml) for the form.
3. **`ks.yaml`** — copy an existing one (e.g. [goldilocks](cluster/apps/monitoring/goldilocks/ks.yaml)): `targetNamespace`, `path: ./cluster/apps/<ns>/<app>/app`, `postBuild.substitute.APP`.
4. **`app/kustomization.yaml`** lists the resources.
5. **Register** the app's `ks.yaml` in `cluster/apps/<namespace>/kustomization.yaml`.
   Always prefer the shared `postgres17` instance ([cluster/apps/databases/postgres/cluster/cluster17.yaml](cluster/apps/databases/postgres/cluster/cluster17.yaml)) for a new app's database.
   Only reach for the separate `postgres17-postgis` instance when the app specifically needs PostGIS (e.g. [dawarich](cluster/apps/household/dawarich/app/)).
6. **Namespaces:** Do not specify `metadata.namespace` in application resource manifests (like Ingress, Service, ConfigMap, Secrets) unless absolutely necessary.
   Let the Flux `Kustomization`'s `targetNamespace` handle namespace assignment automatically.
7. **Stagger VolSync backups:** If the app uses VolSync, you MUST run `python3 scripts/stagger-volsync.py` to calculate and apply staggered backup start minutes to its `ks.yaml`.
8. Run `mise x -- task test:all`.

### Secrets

- Simple/global values: store in [cluster-secrets.sops.yaml](cluster/flux/meta/cluster-secrets.sops.yaml) and consume via Flux `postBuild` substitution as `${VAR}`
  (e.g. `${SECRET_DOMAIN}`, `${GRAFANA_OAUTH_CLIENTID}`). This is the lightest path for things like OIDC client IDs.
- App-scoped credentials from Bitwarden: use an `ExternalSecret` against a `bitwarden-*` `ClusterSecretStore` (see [paperless](cluster/apps/household/paperless/app/externalsecret.yaml)).
- App-local one-offs: a `*.sops.yaml` `Secret` in the app dir (see [minio](cluster/apps/databases/minio/app/)).

### Exposing a web UI (networking)

- Create an `HTTPRoute` (Gateway API), `parentRefs` → `internal-gateway` (or `external-gateway`) in `networking`, hostname `*.home.${SECRET_DOMAIN}` for internal.
- Attach Traefik middleware via `ExtensionRef` filters. `rfc1918-ips` restricts to LAN/VPN; `traefik-middleware-chain-pocket-id` adds Pocket ID forward-auth.
- Add `gatus.io/enabled: "true"` so the route is picked up by Gatus uptime monitoring.
- **Middleware availability:** Traefik resolves `ExtensionRef` middleware in the route's **own namespace**.
  Middlewares live in `networking` and are copied into other namespaces by the Kyverno policy [sync-middlewares.yaml](cluster/apps/system/kyverno/policies/sync-middlewares.yaml).
  If you reference a middleware in a namespace that doesn't yet receive it, add that namespace (or a new clone rule) to that policy.

### Apps in the `vpn` namespace

Egress through the VPN is opt-in per pod: pod-gateway's `gatewayDefault` is `false`, so the `routed-gateway` namespace label alone does nothing.
Any app added to `cluster/apps/vpn/` that should leave via the VPN must set `setGateway: "true"` in `defaultPodOptions.annotations` (see [qbittorrent](cluster/apps/vpn/qbittorrent/app/helmrelease.yaml)).
An annotation on `controllers.*.annotations` lands on the Deployment and is ignored. Verify with `kubectl -n vpn exec deploy/<app> -- curl -s ifconfig.me` — it must not return the home IP.

### Monitoring an app

- Metrics: add a `ServiceMonitor` (prometheus-operator CRD) selecting the app's Service and port; no special labels are required for discovery.
- Dashboards: add a `GrafanaDashboard` CR with `instanceSelector.matchLabels.dashboards: grafana`.
  Use `url:`/`grafanaCom:` for published dashboards, or inline `json:` with a `datasources: [{inputName: DS_PROMETHEUS, datasourceName: Prometheus}]` mapping for hand-built ones.
  Keep it in the app's own dir (same namespace as the Grafana instance).

### Sending email

Apps that need outbound mail relay through the cluster's own `smtp-relay` ([cluster/apps/system/smtp-relay/](cluster/apps/system/smtp-relay/)) rather than talking to an external SMTP provider directly:
`smtp-relay.system.svc.cluster.local:2525`, no auth. See [mealie](cluster/apps/household/mealie/app/helm-release.yaml) for a consuming example (`SMTP_HOST`/`SMTP_PORT`/`SMTP_AUTH_STRATEGY: none`).

### Adding an MCP server (ToolHive)

A dedicated pattern, distinct from the standard app-template scaffold above. ToolHive ([cluster/apps/ai/toolhive/](cluster/apps/ai/toolhive/)) is the declarative control plane for every MCP server in the cluster.
See its own [README.md](cluster/apps/ai/toolhive/README.md) for the connection model: a single aggregated vMCP gateway at `toolhive.home.${SECRET_DOMAIN}`, LAN-only for MCP paths, Pocket ID OIDC for anything else on that route.

1. Add one `MCPServer` manifest (`toolhive.stacklok.dev/v1beta1`) under `cluster/apps/ai/toolhive/servers/`, `groupRef.name: toolhive-servers`.
2. Pick the transport that matches the upstream tool. `stdio` + `proxyMode: streamable-http` wraps a CLI-only server — the most common case, see [mcp-searxng.yaml](cluster/apps/ai/toolhive/servers/mcp-searxng.yaml).
   Use `transport: streamable-http`/`sse` with `mcpPort` set instead when the upstream image already speaks MCP over HTTP natively — see [mcp-pullmd.yaml](cluster/apps/ai/toolhive/servers/mcp-pullmd.yaml).
3. Register the new file in [servers/kustomization.yaml](cluster/apps/ai/toolhive/servers/kustomization.yaml).
4. State, if any: default to an `emptyDir` in `podTemplateSpec.spec.volumes` for disposable/cache data — see [mcp-pullmd.yaml](cluster/apps/ai/toolhive/servers/mcp-pullmd.yaml).
   Only reach for a PVC (`podTemplateSpec.spec.volumes[].persistentVolumeClaim`) when losing that state on every restart would meaningfully hurt startup time, or the volume must be shared across replicas.
   Top-level `spec.volumes` on `MCPServer` only supports `hostPath`, which isn't node-portable — don't use it for either case.
5. Secrets: `spec.secrets[]` reads a key straight out of a named `Secret`/`ExternalSecret` into an env var — see [mcp-github.yaml](cluster/apps/ai/toolhive/servers/mcp-github.yaml) + [externalsecret-github.yaml](cluster/apps/ai/toolhive/servers/externalsecret-github.yaml).
6. Don't add a per-server `HTTPRoute`, OIDC client, or `GrafanaDashboard` — the operator-level ones in `cluster/apps/ai/toolhive/operator/` already cover every registered server generically.
7. Update the "Active MCP Tool Inventory" table in `cluster/apps/ai/toolhive/README.md`.

### Pattern reference

Where to copy each recurring subsystem integration from, verified against the live cluster:

| Need                                 | Canonical example                                                                                                                                                                  |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shared Postgres (init-container job) | [vikunja](cluster/apps/household/vikunja/app/patches/postgres.yaml) + [paperless externalsecret](cluster/apps/household/paperless/app/externalsecret.yaml)                         |
| Native OIDC via Pocket ID            | [mealie oidc-client.yaml](cluster/apps/household/mealie/app/oidc-client.yaml) (`PocketIDOIDCClient` CRD)                                                                           |
| Forward-auth (no native OIDC)        | `traefik-middleware-chain-pocket-id` `ExtensionRef` on the `HTTPRoute` — see [toolhive httproute.yaml](cluster/apps/ai/toolhive/operator/httproute.yaml)                           |
| Single PVC, VolSync-backed           | [atuin](cluster/apps/development/atuin/app/helm-release.yaml) (`components: [.../templates/volsync/primary]`)                                                                      |
| Disposable/cache state (default)     | [mcp-pullmd.yaml](cluster/apps/ai/toolhive/servers/mcp-pullmd.yaml) — `emptyDir`, not a PVC; prefer this unless losing the data on restart would meaningfully hurt startup time    |
| Plain PVC, no backup (exception)     | [tdarr-server](cluster/apps/media/tdarr-server/app/shared-cache-pvc.yaml) — only when state must survive restarts for startup time, or be shared (`ReadWriteMany`) across replicas |
| smtp-relay                           | [mealie helm-release.yaml](cluster/apps/household/mealie/app/helm-release.yaml)                                                                                                    |
| ServiceMonitor + GrafanaDashboard    | [speedtest-exporter](cluster/apps/monitoring/speedtest-exporter/app/) (dashboard always lives in `namespace: monitoring` regardless of the app's own namespace)                    |
| MCP server                           | [ToolHive `servers/`](cluster/apps/ai/toolhive/servers/) — see dedicated section above                                                                                             |

## Renovate — everything is tracked

Config: [.github/renovate.json5](.github/renovate.json5) + [.github/renovate/](.github/renovate/). Managers run over `cluster/**.ya?ml`, `talos/**`, and `.taskfiles/**`:

- **flux** — tracks `OCIRepository`/`HelmRepository` chart versions (the `ref.tag` and `HelmRelease` chart versions). This is why charts go through a pinned source.
- **helm-values** / **kubernetes** — track `image:` and `repository:`/`tag:` values inside HelmReleases and manifests (e.g. app-template `tag:`, raw `initContainers[].image`).
- **helmfile** — tracks chart versions in `talos/*-helmfile.yaml` (the one-time, pre-Flux bootstrap installs of cilium and flux themselves).
  Chart repo aliases used there (e.g. `cilium/cilium`) must be mirrored in `registryAliases` in [renovate.json5](.github/renovate.json5) — the
  manager doesn't read a helmfile's own `repositories:` block for that.
- **customManagers** — for anything else, annotate with a comment Renovate can parse:

  ```yaml
  # renovate: depName=owner/repo datasource=github-releases
  version: v1.2.3
  ```

  (regex defined in [customManagers.json5](.github/renovate/customManagers.json5)).

After adding a dependency, verify it appears on the **Renovate Dashboard** issue.
If it doesn't, it isn't being tracked — fix the source/annotation. Some Flux controller images are intentionally in `ignoreDeps` (managed by the Flux operator).

## Testing reference

- `mise x -- task test:all` — full suite (run before every commit).
- `mise x -- task test:flux:validate` — render + validate Flux resources only.
- `mise x -- task test:flate:all` — fully render every HelmRelease/Kustomization with flate, same as the CI `flate.yaml` workflow.
- `mise x -- task test:lint:all` — linters only.
- `mise x -- task test:flux:diff:all` — diff rendered manifests against the cluster.
