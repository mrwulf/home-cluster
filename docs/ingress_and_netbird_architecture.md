# Edge Ingress & NetBird Mesh Architecture & Operations Guide

This document provides an operational, architectural, and troubleshooting guide
for the **Edge Ingress VPS Nodes**, **Self-Hosted NetBird Mesh & Control Plane**,
and **Dynamic Cloudflare Failover** infrastructure in `home-cluster`.

---

## 1. Overview & Architectural Vision

The cluster ingress infrastructure provides highly available, secure, and
performant public and private ingress without requiring public port forwarding
at the home gateway.

```mermaid
graph TD
    User["Public Traffic"] --> DNS["Cloudflare DNS"]
    DNS -->|Public Services| IngressCNAME["ingress-lb.domain / fast-lb.domain"]

    subgraph FailoverEngine["ddup (health-checked DNS)"]
        IngressCNAME -->|Healthy VPS| ProxyTarget["VPS A records"]
        IngressCNAME -->|Both Down| TunnelTarget["CF Tunnel (proxied CNAME)"]
    end

    subgraph EdgeVPS["Dual Edge VPS Ingress Layer"]
        ProxyTarget --> OVH["OVH VPS (Primary)<br/>Traefik Edge SNI Proxy"]
        ProxyTarget --> Hetzner["Hetzner VPS (Backup)<br/>Traefik Edge SNI Proxy"]
    end

    subgraph OverlayMesh["Encrypted Private Transport"]
        OVH <-->|WireGuard wg0| K8sGW11["Traefik GW VIP 10.0.10.11:443"]
        OVH <-->|NetBird wt0| Router["Netbird Peer"]
        Hetzner <-->|WireGuard wg0| K8sGW11
        Hetzner <-->|NetBird wt0| Router
        Router --> K8sGW20["Traefik GW VIP 10.0.10.20:443"]
    end

    subgraph K8sCluster["Kubernetes Cluster (networking namespace)"]
        K8sGW11 --> TraefikPods["Traefik Ingress Controller"]
        K8sGW20 --> TraefikPods
        TunnelTarget --> CFTunnelPod["Cloudflare Tunnel Connector"]
        CFTunnelPod --> TraefikPods

        TraefikPods --> AppHTTPRoutes["HTTPRoutes / Workloads"]

        subgraph ControlPlane["NetBird Control Plane"]
            Mgmt["NetBird Management (:8080)"]
            Signal["NetBird Signal (:10000)"]
            Dash["NetBird Dashboard"]
            PocketID["Pocket ID SSO"] --> Mgmt
        end
    end
```

---

## 2. Multi-Tier Failover Hierarchy

Traffic routing follows a strict, zero-downtime failover model:

| Tier                  | Path                                            | Description                                                                      | DNS              |
| :-------------------- | :---------------------------------------------- | :------------------------------------------------------------------------------- | :--------------- |
| **Tier 1 (Edge VPS)** | `ingress-lb.domain` ➔ OVH & Hetzner A records   | Requests hit edge VPS nodes; Traefik forwards TLS over WireGuard / NetBird mesh. | `proxied: false` |
| **Tier 2 (Fallback)** | `ingress-lb.domain` ➔ CF Tunnel (proxied CNAME) | If both VPS nodes fail probes, ddup switches `ingress-lb.domain` to the Tunnel.  | `proxied: true`  |

### 2.1 ddup (health-checked DNS failover)

`cluster/apps/networking/ddup/` runs [ddup](https://github.com/mrwulf/ddup) (a
fork of ItalyPaleAle/ddup) in the `networking` namespace. It health-checks
`vps-us`, `vps-eu` and the tunnel (`external.`) (`HEAD`, expecting HTTP 418) and
publishes records through the Cloudflare API,
in priority tiers: only the healthy endpoints with the lowest priority are
published.

It runs two replicas. Both health-check, and a Kubernetes Lease named `ddup`
(leader election) decides which one updates DNS and sends notifications. If the
leader goes away, the other takes over within about 15 seconds. The Lease holder
is identified by its pod IP, and the standby forwards dashboard API requests
(status and "check now") to it, so the dashboard always shows the leader's view.

| Record                        | Priority 0 (published while healthy)  | Priority 1 (fallback)                 | Replaced   |
| :---------------------------- | :------------------------------------ | :------------------------------------ | :--------- |
| `ingress-lb.${SECRET_DOMAIN}` | US + EU VPS A records (round-robin)   | CNAME to the tunnel (`proxied: true`) | `ingress.` |
| `fast-lb.${SECRET_DOMAIN}`    | CNAME to the tunnel (`proxied: true`) | US + EU VPS A records (round-robin)   | `fast.`    |

Measured latency (from inside the cluster, October 2026, on warm connections): a request through
the US VPS takes about 130 ms and through the EU VPS about 335 ms, while the Cloudflare Tunnel is about
45 to 60 ms. A fresh connection adds the TCP and TLS setup, so the VPS paths take about 260 ms (US) and
670 ms (EU) the first time. `ingress-lb` publishes both VPS addresses (round-robin), so a client gets
either path. Gatus reuses connections and only resolves a name when it opens one, so the external
checks send `Connection: close` (Gatus annotation on the external Gateways and the static external
checks); without it their numbers showed one pinned connection and not the published records (see TODO.md).
The measurements above are warm; on fresh connections, as Gatus now measures, `ingress-lb` alternates
between about 280 ms and 690 ms. To make the US VPS the preferred path, give it a lower `priority` than the EU VPS in the
ddup ConfigMap, at the cost of losing the load spread while it is healthy.

When the record type changes, ddup overwrites the existing record in place, so
the name never has no records. ddup never deletes records, so a domain removed
from its config leaves its records in Cloudflare until they are deleted by hand.
Its status dashboard is at `ddup.home.${SECRET_DOMAIN}` (LAN/VPN only).

ddup also keeps the home network's dynamic DNS record up to date (it replaced the
`cloudflare-ddns` CronJob): the endpoint has no health check URL and finds its
address with `ipLookupFamily` and `ipLookupURLs`, asking `icanhazip.com` and `ipify.org` at the same time (the first valid answer wins, over https only) for the
public IPv4 address the cluster reaches the internet from. The record is in a
different Cloudflare zone, so it has its own provider with its own token and zone
ID, and its name stays out of git (`DDNS_RECORD_NAME`, from Bitwarden).

Alerts (a DNS update, a failed update, no healthy endpoints) go to in-cluster ntfy and to
email, configured under `notifications` in the ddup ConfigMap. Email goes through the
in-cluster `smtp-relay` (no TLS, no authentication), which forwards it to Mailgun, so the
sender must be on a domain the relay accepts. Only the Lease holder sends. Credentials come
from the Bitwarden item `ddup Service Credentials` through the `ddup` ExternalSecret: a dedicated
Cloudflare API token (`cloudflare_api_token`, **Zone → DNS → Edit** on the one
zone), the publish-only `ntfy_token`, and the `email_from` / `email_to` addresses
(`email_from` becomes the connection string for the relay).

---

## 3. Kubernetes Gateway API & DNS Architecture

All external traffic enters the cluster via `Gateway/external-gateway` in the
`networking` namespace.

### 3.1 Gateway Configuration (`gateway.yaml`)

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: external-gateway
  namespace: networking
  labels:
    gateway.home-operations.io/type: external
  annotations:
    external-dns.kubernetes.io/target: "fast-lb.${SECRET_DOMAIN}"
    gatus.io/endpoint: |
      group: external
      client:
        dns-resolver: "udp://1.1.1.1:53"
spec:
  gatewayClassName: traefik-external
  addresses:
    - type: IPAddress
      value: "10.0.10.20"
```

- **Unified Gateway**: Consolidates standard services (`docs`, `sp`, `id`, etc.) under a
  single Gateway. Services that need raw TCP, large sustained transfers or long-lived gRPC
  streams (`plex`, `photos`, `backups`, and the NetBird control plane `nb`) attach to
  `external-gateway-vps` instead, so clients reach them on the VPS endpoints and not through
  the Cloudflare proxy, which cuts the NetBird management and signal streams about every 2 minutes.
- **Dynamic Ingress Resolution**: `external-dns.kubernetes.io/target: "fast-lb.${SECRET_DOMAIN}"` (tunnel primary; apps on `external-gateway-vps` use `ingress-lb.${SECRET_DOMAIN}`, VPS primary)
  instructs `external-dns` to publish all attached `HTTPRoute` hostnames as
  CNAME records pointing to `fast-lb.${SECRET_DOMAIN}` (or `ingress-lb.${SECRET_DOMAIN}`).
- **Decoupled Architecture**: `external-dns` manages service CNAMEs (`service ➔ *-lb`);
  ddup exclusively manages `ingress-lb` and `fast-lb` (`➔ VPS IPs / tunnel`). There
  is zero DNS thrashing or competition.
- **Label Filter Parity**: Uses `gateway.home-operations.io/type: external`
  (masking domain names in CR metadata).

### 3.2 Dual-VIP Binding (`traefik-external`)

Traefik External Service is allocated two distinct VIPs via Cilium BGP
(`io.cilium/lb-ipam-ips: "10.0.10.20,10.0.10.11"`):

- `10.0.10.11`: Direct WireGuard uplink interface for primary VPS edge transport.
- `10.0.10.20`: Primary external ingress VIP reachable across the NetBird mesh
  and LAN.

---

## 4. Self-Hosted NetBird Architecture (`nb.${SECRET_DOMAIN}`)

The NetBird control plane runs natively inside the cluster backed by CloudNativePG.

### 4.1 Subnet Allocation & CGNAT Compliance

- **Self-Hosted NetBird Subnet**: **`100.110.0.0/16`** (resides in RFC 6598
  Carrier-Grade NAT block `100.64.0.0/10`).
- **LAN / Services**: `10.0.0.0/16`.

### 4.2 End-to-End Traffic Routing & Group Model

```mermaid
flowchart TD
    subgraph SOURCETYPES["1. Traffic Sources & Client Peer Groups"]
        ADMIN["Admin Devices (Group: admin)"]
        USERS["Standard Users (Group: users)"]
        PUBLIC["Public Internet Traffic"]
        VPS["VPS Reverse Proxies (Group: vps-peers)"]
    end

    PUBLIC -->|HTTPS / WAF| VPS

    subgraph NETBIRD_MESH["2. Self-Hosted NetBird WireGuard Overlay Mesh (100.110.0.0/16)"]
        MGMT["NetBird Management & Signal (nb.<domain>)"]

        subgraph ROUTERS["Routing Gateways (NetworkRouters)"]
            K8S_ROUTER["networkrouter-k8s<br/>(Pods in k8s cluster)"]
            FW_ROUTER["Firewall Peers<br/>(OPNsense FW02 / FW03)"]
        end
    end

    ADMIN -.->|Control / Map Sync| MGMT
    USERS -.->|Control / Map Sync| MGMT
    VPS -.->|Control / Map Sync| MGMT

    ADMIN ==>|Zero-Trust WireGuard Tunnel| K8S_ROUTER
    ADMIN ==>|Zero-Trust WireGuard Tunnel| FW_ROUTER
    USERS ==>|Zero-Trust WireGuard Tunnel| K8S_ROUTER
    USERS ==>|Zero-Trust WireGuard Tunnel| FW_ROUTER
    VPS ==>|Direct P2P / Relay Tunnel| K8S_ROUTER

    subgraph DESTINATIONS["3. Destination Network Resources & Services"]
        subgraph K8S_DESTS["Kubernetes Services (Routed via networkrouter-k8s)"]
            INGRESS_PUB["Public Services (*.<domain>)<br/>VIP: 10.0.10.20:443"]
            INGRESS_PRIV["Private Services (*.home.<domain>)<br/>VIP: 10.0.10.30:443"]
            K8S_API["K8s API Server (k8s.home)<br/>10.0.10.201:6443"]
            TALOS_NODES["Talos Node Subnet<br/>10.0.1.48/29"]
            NAS_STORE["NAS Storage & Management<br/>Core NFS: 443, 7090, 22"]
        end

        subgraph LAN_DESTS["Home LAN & Egress (Routed via Firewall Peers)"]
            FW_MGMT["Firewall Admin Management<br/>10.0.0.2 / 10.0.0.3 / 10.0.0.1"]
            LAN_DEVS["Home LAN Devices<br/>10.0.1.15, IoT VLANs"]
            INET_EXIT["Home Internet Egress / Full VPN<br/>0.0.0.0/0, ::/0"]
        end
    end

    K8S_ROUTER --> INGRESS_PUB
    K8S_ROUTER --> INGRESS_PRIV
    K8S_ROUTER --> K8S_API
    K8S_ROUTER --> TALOS_NODES
    K8S_ROUTER --> NAS_STORE

    FW_ROUTER --> FW_MGMT
    FW_ROUTER --> LAN_DEVS
    FW_ROUTER --> INET_EXIT
```

### 4.3 Access Control & Routing Policy Matrix

| Source          | Target / Destination                    | Ports                 | Gateway             | Policy                               | Description                                                     |
| :-------------- | :-------------------------------------- | :-------------------- | :------------------ | :----------------------------------- | :-------------------------------------------------------------- |
| **`vps-peers`** | `*.${SECRET_DOMAIN}`, `10.0.10.20`      | `80, 443, 8000, 8443` | `networkrouter-k8s` | `Public Sites`, `External Ingress`   | Reverse-proxying public web apps without exposing ports on LAN. |
| **`users`**     | `*.${SECRET_DOMAIN}`, `10.0.10.20`      | `443`                 | `networkrouter-k8s` | `Public Sites Policy`                | Authenticated access to public apps.                            |
| **`users`**     | `*.home.${SECRET_DOMAIN}`, `10.0.10.30` | `443`                 | `networkrouter-k8s` | `Private Sites`, `Internal Ingress`  | Internal home apps (Home Assistant, Grafana, Plex, etc.).       |
| **`users`**     | Gateway `10.0.0.1`, Backup `10.0.1.1`   | Any                   | `firewall02/03`     | `firewall-active`, `firewall-backup` | Core DNS and gateway routing.                                   |
| **`admin`**     | `k8s.home` (`10.0.10.201`)              | `6443`                | `networkrouter-k8s` | `K8s API Policy`                     | Direct kubectl / k8s cluster administration.                    |
| **`admin`**     | Talos Subnet (`10.0.1.48/29`)           | Any                   | `networkrouter-k8s` | `k8s nodes Policy`                   | `talosctl` node management and diagnostics.                     |
| **`admin`**     | NAS Storage (`${CORE_NFS_SERVER}`)      | `22, 443, 7090`       | `networkrouter-k8s` | `NAS Policy`, `Git Access`           | Storage admin, NFS shares, and Git SSH repositories.            |
| **`admin`**     | Firewalls (`10.0.0.2`, `10.0.0.3`)      | Any                   | `firewall02/03`     | `firewall02`, `firewall03`           | OPNsense firewall administrative web GUIs and SSH.              |
| **`admin`**     | Internet Egress (`0.0.0.0/0`)           | Any                   | `firewall02/03`     | `home-internet-access`               | Full tunnel egress through home exit nodes.                     |

### 4.4 Declarative NetworkRouter & Ephemeral Lifecycle Invariants

1. **Ephemeral Peer Lifecycle (`preStop` Hook)**:
   - `networkrouter-k8s` pods are deployed as ephemeral routing peers
     (`ephemeral: true`).
   - Pods define a `lifecycle.preStop: exec: command: ["netbird", "down"]` hook.
   - When Kubernetes drains a node or rolls pods during updates, kubelet runs
     `netbird down` _before_ the pod network namespace is torn down.
   - This explicitly notifies the NetBird Management server of the disconnect,
     marking the peer as offline (`peer_status_connected = false`) so NetBird's
     background ephemeral cleaner immediately purges it.
2. **Resource Groups vs Routing Routers**:
   - `NBResource` (e.g. `public-services`, `internal-ingress`) binds cluster
     addresses/domains to target **Resource Groups** (`routing-peers`).
   - `NetworkRouter/k8s` acts as the router for the entire `networkID`. NetBird
     automatically routes any traffic destined for `NBResource`s in that network
     through the active router pods without requiring the router pods themselves
     to be in `routing-peers`.
   - `netbird-operator` automatically manages its own internal setup keys for
     `NetworkRouter`; manual `NBSetupKey` manifests for `networkrouter` are
     obsolete.
3. **Post-Quantum Security (Rosenpass)**:
   - `NetworkRouter/k8s` enables Rosenpass (`NB_ENABLE_ROSENPASS=true`,
     `NB_ROSENPASS_PERMISSIVE=true`).
   - Rosenpass provides post-quantum defense against "harvest now, decrypt later"
     attacks by rotating WireGuard pre-shared keys (PSKs) every 2 minutes for
     supporting peers, while permissive mode ensures uninterrupted connectivity
     for mobile/standard clients.

---

## 5. Edge VPS Infrastructure & Services

Edge VPS nodes are provisioned with Debian 12 (Bookworm) via OpenTofu
(`cluster/apps/networking/ingress-vps/main.tf`) and initialized via
`vps-cloud-init.yaml`.

```text
Edge VPS Node
├── Traefik (:80, :443) -> SNI TLS Passthrough to 10.0.10.20:443
├── NetBird Relay & STUN (:3478/udp, :33073/tcp, :9091/metrics)
├── NetBird Client (wt0, 100.110.0.0/16, UDP 51822)
├── WireGuard Uplink (wg0 -> dynamic.${SECRET_DOMAIN}:51821)
├── CrowdSec LAPI & Container Engine
├── ingress-watchdog (systemd timer, every 60s)
├── crowdsec-firewall-bouncer-nftables (Host packet filtering)
└── Node Exporter (:9100)
```

### 5.1 Security & Threat Mitigation (CrowdSec + nftables)

- **Edge Dropping**: `crowdsec-firewall-bouncer-nftables` runs natively on the
  host, querying the containerized CrowdSec LAPI.
- **Attack Parsing**: Parses Traefik container access logs and system SSH logs,
  automatically inserting offending IPs into nftables drop sets before traffic
  touches the tunnel.
- **Whitelists**: Whitelists home IPs, private RFC 1918 subnets, and NetBird
  CGNAT ranges (`100.64.0.0/10`).

### 5.2 VPS Name Resolution & Relay Invariant

- **Resolution**: `vps-eu.${SECRET_DOMAIN}` and `vps-us.${SECRET_DOMAIN}` are public
  A records that the `ingress-vps` Tofu stacks keep pointed at the live VPS IPs. In-cluster pods
  resolve them through cluster DNS like any public name (checked from a pod: both return the
  public VPS IPs, and an unknown name under the domain returns NXDOMAIN).
- **No pinned IPs**: `NetworkRouter/k8s` and Gatus deliberately have no `hostAliases` for the
  VPSs. An IP in a pod spec replaces the pods on every VPS rebuild; for the routers that happens right as
  the new VPS is trying to establish sessions with them, leaving stale NetBird sessions. ddup is the
  exception: it publishes the VPS IPs as the A records for `ingress-lb` and `fast-lb`, so it needs them.
- **Relay Invariant**: NetBird Relay containers require
  `NB_EXPOSED_ADDRESS=rel://${PROBE_HOSTNAME}:33073` and `NB_AUTH_SECRET` matching
  `Relay.Secret` in `management.json`.

### 5.3 Ingress Watchdog (Self-Heal)

A NetBird peer session can read `Connected` while no longer passing traffic (seen after the
cluster's router pods were replaced shortly after a VPS rebuild), and nothing in NetBird recovers
it. Each VPS therefore runs `ingress-watchdog` (`cluster/apps/networking/ingress-vps/watchdog/`),
a systemd timer that checks the path bottom-up and restarts only the lowest failing layer:

| Layer     | Healthy when                                               | Repair                                      |
| --------- | ---------------------------------------------------------- | ------------------------------------------- |
| `docker`  | `docker.service` active                                    | restart `docker`                            |
| `wg`      | `wg0` handshake newer than 5 minutes                       | restart `wg-quick@wg0`, then `netbird`      |
| `netbird` | `netbird status` shows Management and Signal `Connected`   | restart `netbird`                           |
| `relay`   | `netbird-relay` active                                     | restart `netbird-relay`                     |
| `traefik` | `traefik` active and `:443` accepting connections          | restart `traefik`                           |
| `e2e`     | local Traefik -> tunnel -> cluster health responder is 418 | restart `netbird` (and `wg0` if it repeats) |

- **Debounce and rate limit**: a layer must fail two consecutive checks before it is
  restarted, and repairs wait at least 4 minutes, backing off to 24 minutes while the fault persists,
  so a cluster outage (which fails `e2e` by itself) cannot become a restart loop.
- **Delivery**: installed by cloud-init. `write_files` lays the shared script and units down before any
  `runcmd` step and the first `runcmd` step starts the timer, so the watchdog is present even if a later
  step fails or hangs. It stays idle until cloud-init has finished, or for 30 minutes of uptime if
  cloud-init is wedged. Changing the watchdog therefore replaces the VPSs, like any other cloud-init edit.
- **Local log**: events (`unhealthy`, `check_failed`, `repair`, `recovered`) go to
  `journalctl -t ingress-watchdog` and to `/var/log/ingress-watchdog.log` (rotated once at 1 MB).
- **Cluster visibility**: counters are written as a node-exporter textfile that the existing
  `VMStaticScrape` already collects over the VPS public IP, so they keep flowing while the NetBird
  tunnel is down. They are not in Loki: the Vector pipeline only ingests in-cluster sources and the
  VPSs have no route to it. Metrics are `ingress_watchdog_{layer_healthy,check_failures_total,repairs_total,recoveries_total,unhealthy_seconds_total,last_repair_timestamp_seconds,last_run_timestamp_seconds}`.
  `recoveries_total{repaired="true"}` versus `repaired="false"` separates faults the watchdog fixed
  from ones that cleared on their own, which is the number to judge whether it earns its keep.
- **Grafana**: the "Edge Ingress - Watchdog Repairs" dashboard shows repairs, recoveries and layer
  health. A "Watchdog repair" annotation marks every restart on it and on the VPS fleet dashboard,
  and "Recovered after repair" marks the end of an incident. `IngressVPSWatchdogRepairing` fires on
  3 or more repairs in 30 minutes (the fix is not holding) and `IngressVPSWatchdogStale` when the
  watchdog stops reporting.
- **Textfile collector**: the cloud-init `node-exporter.service` passes
  `--collector.textfile.directory` so node-exporter publishes the watchdog's counters.

### Duplicate-instance audit

An instance Tofu no longer tracks (for example leaked when a tf-runner pod is killed during a hung
create) keeps running with the same WireGuard key and tunnel address as the real VPS, so the
firewall's single peer endpoint flips between the two and the tunnel drops in alternating windows.
The `ingress-vps-instance-audit` CronJob (`cluster/apps/networking/ingress-vps/app/audit/`) lists
the OVH and Hetzner instances every 5 minutes, counts those named `ingress-vps-<region>*`, and pushes
`ingress_vps_cloud_instances{region}` to VictoriaMetrics. `IngressVPSDuplicateInstances` fires when a
region has more than one for 10 minutes; `IngressVPSInstanceAuditStale` fires when the audit stops
reporting. Fix by deleting the instance that is not in `tfstate-default-ingress-vps-<region>`.

---

## 6. Verification & Troubleshooting Runbook

### 6.1 Testing Public Ingress Endpoints

Because split-horizon DNS resolves `*.${SECRET_DOMAIN}` to `10.0.10.20` locally,
always test public VPS ingress using `--resolve` with the target VPS IP:

```bash
# Test primary US VPS ingress
curl -Iv https://plex.${SECRET_DOMAIN} --resolve plex.${SECRET_DOMAIN}:443:${VPS_US_PUBLIC_IP}

# Test backup EU VPS ingress
curl -Iv https://photos.${SECRET_DOMAIN} --resolve photos.${SECRET_DOMAIN}:443:${VPS_EU_PUBLIC_IP}

# Test NetBird Control Plane through VPS
curl -Iv https://nb.${SECRET_DOMAIN} --resolve nb.${SECRET_DOMAIN}:443:${VPS_US_PUBLIC_IP}
```

### 6.2 Inspecting Edge VPS Services (SSH)

```bash
# Connect to EU Backup VPS
ssh -i ~/.ssh/id_ed25519.personal debian@${VPS_EU_PUBLIC_IP}

# Check services
systemctl status traefik netbird netbird-relay crowdsec
netbird status
docker ps
```

### 6.3 Checking the Failover Status

```bash
# Query public DNS resolver for ingress and service targets
dig +short ingress-lb.${SECRET_DOMAIN} @1.1.1.1
dig +short fast-lb.${SECRET_DOMAIN} @1.1.1.1
dig +short nb.${SECRET_DOMAIN} @1.1.1.1
```
