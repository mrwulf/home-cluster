# TODO — known-broken / blocked items

Tracks things that are intentionally left broken, pinned, or unmerged because of a known
upstream issue or an open question — not because they were missed. **Check this file before
applying any fix or merging a Renovate PR** in an area listed here; the block may still apply.

Remove an entry once the underlying issue is resolved and the real fix is applied/merged.

## Blocked on upstream

- **LifeOS agent runs an unmerged Rowboat worker** (`.github/lifeos-agent/`).
  The image builds the fork `mrwulf/rowboat`, branch `claude-worker`: a Claude Code runtime on top of
  [rowboat#1317](https://github.com/rowboatlabs/rowboat/pull/1317) (stacked on #1316). When #1317
  merges, rebase onto `main` and point the upstream pin there; a deleted upstream branch stops
  Renovate updating it. Check whether upstream shipped its own Claude adapter, and drop the fork once
  a release carries one. The runtime has not been proposed upstream yet.
  Checked 2026-11-25.

- **basic-memory must never mount the live Obsidian vault** (`cluster/apps/ai/obsidian-vault/`).
  It adds a `permalink:` to every note it indexes (no setting disables it in 1.1.0) and re-serializes
  some frontmatter, and LiveSync replicates those rewrites to every device. It indexes a disposable
  copy under `/state/mirror` instead; only that copy's `AI/` folder is copied back. Also: if an init
  container hangs, Helm's `rollback` upgrade strategy reinstates the previous release, which for this
  app was the whole-vault one. Revisit when basic-memory can leave frontmatter alone.
  Checked 2026-12-20.

- **Cloudflare Terraform provider pinned at `5.25.0`** (`cluster/apps/networking/ingress-vps/{eu,us}/.terraform.lock.hcl`).
  `5.26.0` regresses `modified_on` planning on `cloudflare_dns_record` updates, causing
  `Provider produced inconsistent result after apply` (other projects report it failing _every_
  DNS record apply, not only out-of-band changes). The failover Workers that exposed it first
  (they updated a record every minute) were removed on 2026-10-03, but that doesn't remove the bug:
  any update to `vps_us`/`vps_eu` (a VPS IP change, for example) would hit it, so unpinning is
  **not** safe yet. Checked 2026-10-03: upstream issue is still open, and `5.27.0` (released the same
  day) has no change to the `dns_record` resource that addresses it.
  Renovate is blocked from re-proposing `>= 5.26.0` via `allowedVersions` in `.github/renovate.json5`.
  Upstream: [cloudflare/terraform-provider-cloudflare#7387](https://github.com/cloudflare/terraform-provider-cloudflare/issues/7387) — unpin once it's closed and a release notes the fix, then verify
  with a plan-only run (`approvePlan` manual) and a harmless record update before trusting auto-apply.

- **scrob pinned at `2.31.0`** (`cluster/apps/media/scrob/app/helm-release.yaml`).
  `2.31.1` moved the image to Alpine, and its entrypoint's `ln -snf ... /etc/localtime` (under `set -e`)
  fails with `File exists` over the file k8tz mounts there, so the pod exits 1 before the app starts.
  Reproduced on the cluster 2026-10-20; `2.31.0` runs the same line fine. Renovate is blocked from
  proposing exactly `2.31.1` via `allowedVersions` in `.github/renovate.json5`; a later release can still
  be proposed, so check it before merging.
  Upstream: [ellite/scrob#491](https://github.com/ellite/scrob/issues/491) — drop the Renovate rule once a
  release notes the fix and a pod with the k8tz mount starts cleanly.

- **flate pinned at `0.6.5`** (`mise.toml`). Renovate is blocked from proposing `>= 0.7.0` via
  `allowedVersions` in `.github/renovate.json5` — it already tried once as PR #6043 the moment the
  pin went from the literal string `latest` to an exact version, and that PR fails CI the same way
  described below, so close it rather than merging. Two separate problems in `0.7.x`, found 2026-11-09:
  1. `0.7.0` (released 2026-11-08) intentionally stopped filling SOPS-encrypted values it can't
     decrypt with a placeholder during offline rendering — see
     [home-operations/flate#1435](https://github.com/home-operations/flate/issues/1435) ("treat
     SOPS-encrypted values as unreadable"). CI never had real decrypt access to begin with; it
     relied on the old placeholder behavior to keep `${VAR}` substitutions non-empty. Without it,
     every `cluster-secrets`-driven substitution renders empty, cascading into unrelated
     `test:all`/`flate:all` failures on `auth/pocket-id` (hostname pattern), `mlm/wordpress` (null
     route hostnames), and `monitoring/blackbox-exporter` (wrong value type) on every PR, regardless
     of what the PR actually touched — first seen on PR #6033. The intended fix is flate's new
     `--supply` flag, confirmed working locally for this case (and for `vps-us-output`/
     `vps-eu-output`, which `cluster/apps/networking/ddup/ks.yaml` needs non-optionally and which
     aren't SOPS at all — they're written by the `ingress-vps` OpenTofu stacks and never exist offline).
  2. Separately, `flate test hr`/`build hr` (0.7.0 through at least 0.7.3) silently default into a
     "changed-only" render scope — confirmed via debug logging (`orchestrator: changed-only keep set`)
     and timing (a full run over ~130 HelmReleases completes in well under a second with a cold
     cache) — even with neither `--base` nor `--path-orig` set, which per `--help` are the only
     documented triggers for that mode. In this repo it narrows to just whatever's reachable from
     `kube-system/cilium`'s `configMapGenerator`-fed `valuesFrom` (itself a third, unrelated 0.7.x
     regression: that ConfigMap is plain in-repo content, not external, and resolved fine on
     `0.6.5`). Net effect: `flate test hr` would stop actually rendering/schema-checking nearly
     every HelmRelease in the repo, a much bigger coverage loss than either issue above, and no
     flag was found to disable it. Needs a real upstream fix (or at least a documented escape
     hatch) before `--supply` alone makes `0.7.x` safe to adopt here.
     No upstream issues filed yet for either `0.7.x` problem.
     Found: 2026-11-09.

- **Rowboat desktop client can't sign in to Harbor via Pocket ID** (`cluster/apps/ai/rowboat/`).
  The client's self-hosted sign-in requires OAuth Dynamic Client Registration and has no field for a
  pre-registered client ID. Pocket ID does not support DCR (upstream closed it in favour of CIMD, which
  the client doesn't use either), so Harbor is deployed with `AUTH_ISSUER` pointing at Pocket ID but
  the stock client can't complete sign-in. Checked 2026-11-21. Options when revisited: upstream client
  support for a pre-registered client ID or CIMD, a DCR-capable IdP such as standalone GoTrue, or a
  patched client. Likely path: fork `rowboatlabs/rowboat` and implement the fix there (a
  pre-registered client ID, or CIMD, which Pocket ID does support), then upstream it. Harbor's image is built by `.github/workflows/rowboat-harbor-image.yaml`.
  Workaround in place for the browser only: the self-hosted Spaces web app (`spaces.home.${SECRET_DOMAIN}`) is built
  from the pinned release with `.github/rowboat-web/patch.mjs`, which swaps DCR for the fixed Pocket ID client
  `rowboat-web`. The desktop app still can't sign in. Re-check the patch anchors on every Rowboat bump.

- **Kubernetes held at `v1.37.4`** (`cluster/apps/system-upgrade/tuppr/upgrades/kubernetesupgrade.yaml`, `talos/talenv.yaml`).
  tuppr's upgrade job fails with `unsupported upgrade path 1.37->1.38` because the talosctl shipped with
  Talos `v1.14.8` doesn't support Kubernetes 1.38. Renovate is held to `1.37.x` for `ghcr.io/siderolabs/kubelet`
  in `.github/renovate/groups.json5`. After the next Talos upgrade that supports 1.38, drop that rule and
  bump both files to `v1.38.x`.
  Checked 2026-12-21.

## Needs a real fix (not upstream-blocked, just not done yet)

- **No BMC/IPMI check yet for node3's 2026-09-24T19:46:41Z reboot.**
  Confirmed a genuine full reboot via fresh Talos `Member`/`PlatformMetadata` resources, ruled out
  a tuppr-triggered Talos upgrade (last one completed 121 days prior) and a fatal hardware error
  (`CperHardwareErrorFatal` untouched since Feb 25). `talosctl dmesg`'s ring buffer only retains
  ~36-48h and rotates on volume, not on reboot, so the actual boot-time kernel log was already
  gone by the time this was investigated — inconclusive whether it was a clean power-cycle
  (`NodeShutdown` leans this way) or a crash. Kernel-log shipping to Vector/Loki is now fixed and
  fully rolled out across all 3 nodes (2026-09-26), so the _next_ reboot will be diagnosable from
  Loki directly; this one still needs node3's BMC/IPMI SEL log checked directly, if it's still
  retained there.
  Found: 2026-09-26.

- **Narrow the Cloudflare token the `ingress-vps` Tofu stacks use.** They read `CLOUDFLARE_APIKEY` from
  `ingress-tunnel-secrets`, which is the Bitwarden `api-token-external-dns` field that external-dns also uses.
  That token is broader than the stacks need; give them their own token scoped to the records they manage.

- **Gatus keeps connections open forever, so its external checks stop following DNS.** Gatus v5.37.0
  builds its shared HTTP transport with `MaxIdleConns: 100` and no `IdleConnTimeout`, so every
  connection it opens is reused indefinitely and a hostname is only resolved when a new connection is
  needed. A check therefore keeps talking to whichever address it first got, and its duration is the
  request time on that warm connection, not a fresh one. Seen 2026-10-14: "Fast Ingress via ddup" sat at
  a flat 335 ms (the EU VPS path) and "Cloudflare Tunnel Direct" at 650 ms, while a fresh connection
  from inside the cluster took 55 ms and 45 ms; after restarting the Gatus pod they read 50 to 58 ms and
  42 to 52 ms. "VPS-Primary Ingress via ddup" showed 128 ms (the US VPS) for days and, after the
  restart, 333 ms (the EU VPS), because `ingress-lb` publishes both addresses. Consequence: these checks
  do not verify what ddup currently publishes, so a failover that ddup performs is invisible to Gatus
  until its connection drops. Options: a `Connection: close` header on each affected check (reported to work in the
  upstream Gatus issues TwiN/gatus#1824 and #1539; applied to the external checks in PR #5567 and
  confirmed on the live cluster on 2026-10-14: no connections to the Cloudflare edge or the VPSs stay
  open, `fast-lb` reads 115 to 126 ms and the tunnel 61 to 147 ms on fresh connections, and the
  `ingress-lb` check now alternates between about 280 ms and 690 ms as DNS round-robins the two VPSs), a periodic restart of the Gatus
  pod, or an upstream change to Gatus (a client option for idle timeout or disabling keep-alives).
  Related upstream issues with the same cause: #1824 and #856 (certificate checks showing an old cert).
  Filed upstream to close connections by default, with an explicit option to reuse them: TwiN/gatus#1857.
  Found: 2026-10-14.
