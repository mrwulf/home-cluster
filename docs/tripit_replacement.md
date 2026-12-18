<!-- markdownlint-disable MD013 -->

# TripIt Replacement — Trip Ingestion Pipeline

**What this is**: a self-hosted replacement for TripIt-style trip aggregators. Forward any booking confirmation email to a dedicated address; it gets parsed, matched or created as a trip, and written into [Trek](https://github.com/liketrek/trek) (a self-hosted travel-planning app) — no third party ever sees your itinerary.

**Status**: live and in daily use. See the [features checklist](#features-checklist) for what's built vs. not.

**Audience for this doc**: someone implementing this pattern in their own cluster, or extending this one. It's a from-scratch architecture reference, not a build log — for the detailed decision-by-decision history (what was tried, what broke, exact live-test evidence), see git history on the docs this one replaces: `trip_ingestion_pipeline_tdd_sdd.md`, `kitinerary_mcp_server_spec.md`, `trip_ingest_kitinerary_integration_spec.md`.

---

## Why this exists

Commercial trip aggregators are convenient but come with real costs: your travel dates, confirmation numbers, traveler names, and payment details flow through a third party's ad-supported business model; core features sit behind a subscription; and there's no way to own or self-host your own data. This pipeline gets the same convenience — forward a confirmation email, watch a trip build itself — without any of that.

## Architecture

Trek (5.2+) ships a native booking-mail import: it parses a forwarded confirmation (machine-readable booking data via its bundled KDE Itinerary extractor, wallet passes, calendar files, and an AI model for everything else), matches it to a trip, checks dates, plausibility and duplicates, writes the booking with the original mail attached as a document, and offers a 7-day undo. This pipeline uses all of that as is. The only things Trek does not do — and so the only things this repo adds — are **creating a trip when none fits**, **routing every household member's mail through one shared import address**, and **telling the forwarder what happened**.

```mermaid
graph TD
    Family["Family member"] -->|forwards booking email| CFRouting["Cloudflare Email Routing"]
    CFRouting --> CFWorker["Cloudflare Worker<br/>(sender allowlist, out-of-repo)"]
    CFWorker -->|"POST raw MIME<br/>+ shared-secret header"| Webhook["n8n webhook<br/>/webhook/trip-ingest"]

    Webhook --> Auth{"shared secret<br/>valid?"}
    Auth -->|no| Reject["401, no further work"]
    Auth -->|yes| Relay["Relay to Trek<br/>(HMAC-signed, one household address)"]

    Relay --> TrekImport["Trek booking-mail import<br/>parse, match trip, check, add"]
    TrekImport -->|"trip found, checks pass"| Added["booking added<br/>(mail kept as document)"]
    TrekImport -->|"no_trip_in_range"| Waiting["waits in Pending bookings"]

    Added --> Resolve["Resolve Bookings<br/>polls Trek's inbox over MCP"]
    Waiting --> Resolve
    Resolve -->|"create_trip + add_mail_booking<br/>add_trip_member(forwarder)"| TrekMCP["Trek native /mcp"]
    Resolve --> Notify["Notify<br/>(one email per booking)"]
    Notify --> Family
```

**Namespace map** (this cluster; adjust for your own):

| Component                         | Namespace       | Notes                                                                             |
| :-------------------------------- | :-------------- | :-------------------------------------------------------------------------------- |
| Cloudflare Email Routing + Worker | Cloudflare edge | Out-of-repo — lives in the Worker's own deploy pipeline; unchanged by this design |
| n8n (relay + trip creation)       | `household`     | Workflow content synced from git, see [Deployment](#deployment--how-to-change-it) |
| Trek (import, parsing, storage)   | `household`     | Webhook transport on; AI Parsing pointed at the cluster's Ollama                  |
| `ollama` (Trek's AI Parsing)      | `ai`            | Already deployed for other purposes                                               |

## Components

### 1. Email ingestion — Cloudflare Worker

A Cloudflare Worker already bound to Email Routing traffic gets one extra rule: if the recipient matches the trip-ingest alias, stream the raw RFC-822 MIME (headers + body + attachments, unparsed) as the POST body to the n8n webhook, with `Content-Type: message/rfc822`. Two headers ride along: `X-Trip-Ingest-Secret` (the real auth gate) and `X-Envelope-From` (n8n needs this to know who to notify and, for a new trip, who to add as a member).

The Worker also does a cheap sender-allowlist check before forwarding anything — not real auth (envelope `from` is trivially spoofable), just a deterrent against opportunistic scanner traffic. **The real gate is the shared secret**: the webhook route has zero auth at the ingress/proxy level (it has to stay open — it's shared infrastructure for every external trigger n8n handles), so the workflow's first node validates `X-Trip-Ingest-Secret` and returns a bare 401 with no further processing on mismatch. This is not optional — without it, the endpoint is an open door to both arbitrary compute consumption and arbitrary data injection.

The Worker lives in a separate repo, [`cloudflare-implementation`](https://github.com/mrwulf/cloudflare-implementation). It also parses the raw message's own `From:` header as a second trust signal, because the household mail relay can rewrite the SMTP envelope sender into a VERP bounce address that matches no allowlist rule.

The Worker is not given Trek's own signing secret and does not post to Trek directly. n8n holds that secret, so the Worker's allowlist, shared secret and envelope-sender handling keep working unchanged, and the one household import address never leaves the cluster.

### 2. n8n workflow — `cluster/apps/household/n8n/app/workflows/trip-ingest.json`

```text
Webhook → Authenticate (secret check, header peek) → If (401 branch)
        → Respond Success (fires immediately — see below)
        → Relay to Trek (signed POST of the raw mail) → Resolve Bookings → Notify (one email per booking)
```

- **The HTTP response fires before the real work finishes.** `Respond Success` returns right after the secret check; everything downstream continues asynchronously in the same execution via n8n's `responseMode: "responseNode"`. Trek reads queued mail every couple of minutes, so `Resolve Bookings` legitimately waits (up to 8 minutes), and neither the sending mail server nor Cloudflare's Worker subrequest budget should have to survive that. Only the secret check can still bounce the inbound SMTP transaction; everything past it relies on the notification email.
- **`Relay to Trek`** signs the raw mail the way Trek's webhook documents (`HMAC-SHA256` over `<timestamp>\n<recipient>\n<raw mail>`) and posts it to `/api/mail-ingest/inbound` with the household recipient address. It retries a 429 or a dropped connection, re-signing each attempt so the timestamp stays inside Trek's five-minute window. A mail Trek has already seen answers `duplicate: true` and ends in an "Already received" notification.
- **`Resolve Bookings`** polls Trek's inbox over MCP (`list_mail_inbox`) for entries from this mail, matched by arrival time and decoded subject. Then, per entry:
  - **Added by Trek** (`auto_applied`): notify with the trip link.
  - **`no_trip_in_range`**: create one trip spanning every such booking in the email (title from Trek's suggested destination, else the booking's location; dates from the bookings, widened by Trek's own suggestion), add the forwarder to it, then `add_mail_booking` each booking into it. Trek re-runs its checks for the new trip, so a booking that still fails one stays in Pending bookings.
  - **Anything else Trek held back** (`trip_ambiguous`, `possible_duplicate`, `implausible`, …): notify with the reason in plain words and a pointer to Pending bookings. Nothing is guessed on Trek's behalf.

### 3. Extraction, matching and checks — Trek

Not implemented here. The behaviour comes from Trek's [Booking Mail Import](https://github.com/liketrek/TREK/blob/main/wiki/Booking-Mail-Import.md) and [AI Booking Import](https://github.com/liketrek/TREK/blob/main/wiki/AI-Booking-Import.md): structured data first, the AI addon only for mail with none, trip matching against the import account's open trips (by date, then place), duplicate detection, cost entries, travelers, and the original mail stored as a document of the booking. Quality problems with extraction are tuned in Trek's admin settings (model, **Read with AI**, daily AI allowance), not in this repo.

### 4. Identity: one shared import address

Every family member's mail reaches Trek as **one** user — the account that owns `TREK_API_TOKEN` — using that account's own forwarding address (`plans+<token>@…`; the domain part is only a template, nothing is ever delivered to it). Consequences worth knowing:

- Trek can only add bookings to trips the import account may edit, so trips are owned by it and family members are added as members. Trips created by hand in Trek by someone else must be shared with the import account to receive bookings.
- Trek's own "added, undo" notification goes to the import account, not the forwarder, which is why `Resolve Bookings` sends its own email to whoever forwarded.
- The address token is a secret like a password. It is stored as `TREK_MAIL_RECIPIENT` and only n8n needs it. Renewing it in Trek (Settings → Integrations → Booking mails) stops the old one immediately; update the Bitwarden field afterwards.
- Limits Trek enforces per address: 50 mails a day, 200 pending bookings.

### 5. Notification

One email per booking via the cluster's existing outbound relay — no new SMTP credential. Every notification ends with a `Ref: n8n-exec-<id>` correlation ID, a direct key into n8n's own execution history. A failure anywhere (relay refused, Trek unreachable) still produces a notification — the pipeline never fails silently. The `Trip:` line carries the trip's title alongside its link.

## Deployment — how to change it

**Editing a Code node's JavaScript.** `trip-ingest.json` is the literal export n8n's Public API expects — every Code node's script sits inline as one long JSON string, which makes it unreadable and gives every edit a one-line, whole-blob git diff. The reviewable source lives instead in `workflows/trip-ingest/`: `workflow.json` (the same export with each Code node's `jsCode` blanked out) plus one formatted `<node name>.js` file per Code node (`Resolve Bookings.js`, `Relay to Trek.js`, etc.). To change a node's logic: edit its `.js` file, then run `task n8n:build` to fold it back into `trip-ingest.json` (which also runs `prettier --write` on the result) and commit both. `task n8n:extract` does the reverse — bootstrap or re-adopt after an edit made directly in the n8n UI and re-exported. `task test:all` (via `task n8n:check`) fails the build if `trip-ingest.json` and the `.js` files ever drift apart, so the two can't silently diverge. The sync script is `scripts/n8n-workflow-sync.mjs`; both directions only move text, they never reformat it — that's prettier's job, which is why every edit still needs a `task n8n:build` before it will pass lint.

There's no file-mount or CLI-import path into a running n8n instance; the live workflow lives in n8n's own DB. The chain from a git commit to a live change:

```text
git commit → git push → Flux GitRepository reconcile → Flux Kustomization reconcile
  → ConfigMap (n8n-trip-ingest-workflow) updated → CronJob PUTs it into n8n's own DB via its Public API
  → only then does a live webhook execution reflect the change
```

Every arrow can lag independently, and the sync CronJob runs on its own 15-minute schedule regardless of who last touched the workflow — **editing live via the UI or API without updating the git file first gets silently reverted on the next tick.** Git is genuinely the source of truth; treat the CronJob as adversarial to any uncommitted live edit. When timing matters (active testing), trigger both Flux reconciles explicitly and a one-off `kubectl create job --from=cronjob/n8n-workflow-sync`, and confirm the node list matches via n8n's own API before testing against it.

**Testing methodology**: there's no staging n8n or staging Trek — testing means testing against the real instance. The pattern used throughout this pipeline's development: build a synthetic fixture with a distinctive marker (`ZZTEST`) and dates far in the future, `kubectl exec` into the n8n pod and drive everything through `node -e '...fetch...'` (no `curl` in the image), and for anything riskier than a read — a change to node execution mode, a new branch in the logic — first push it to a **disposable duplicate n8n workflow** (same content, a different webhook path, created via the Public API, deleted after) rather than the live one. This avoids both the 15-minute sync-CronJob clobbering problem and any chance of leaving broken state in production mid-test. Every test trip gets deleted via Trek's own `delete_trip` MCP tool and confirmed gone via a follow-up DB read before moving on.

## Known limitations

- **No dead-letter/reprocess mechanism in n8n.** A mail Trek could not read waits in its Pending bookings inbox (Trek keeps it up to 30 days), but a relay that never reached Trek is only recoverable by resubmitting the `.eml` by hand.
- **Correlating a mail with its inbox entries is by arrival time and subject.** Two forwards with the same subject within the polling window (about a minute of slack plus the wait) can each see the other's entries. The failure mode is a misdirected or doubled notification, or a trip-membership add for the wrong forwarder.
- **The forwarder's free-text note is no longer read.** The previous pipeline let the forwarder steer the trip in plain language ("this one's for the October trip", "make this its own trip"). Trek has no equivalent, so trip choice is Trek's (dates, then places) or, when none fits, a new trip.
- **The n8n editor UI's WebSocket is broken on this cluster** (`[WebSocketClient] Connection lost, code=1006`) — the backend executes nodes fine, but "Execute step" never shows a result in the UI. Suspected cause: the forward-auth middleware chain doesn't cleanly pass the WebSocket upgrade through. Worked around by testing through the Public API and live webhook calls instead.
- **The SMTP notification credential isn't GitOps-tracked** — created once via n8n's own API, referenced by ID in the workflow JSON. If n8n's DB is ever rebuilt, this needs recreating by hand.
- **Concurrent duplicate-trip creation is an accepted risk.** Two near-simultaneous forwards for the same not-yet-existing trip can each create one before either exists. At household scale this isn't worth distributed locking; the failure is cheap to fix by hand.
- **Trek's admin settings are not in git.** The import switch, the AI Parsing addon and its Ollama connection, and the import account's own preferences (AI on, "add on its own" on) live in Trek's database. A rebuilt Trek needs them redone — see the checklist below.
- **`add_trip_member(envelopeFrom)` only works for a sender with an existing Trek account.** A forward from someone with no account fails harmlessly and surfaces as a notification warning.

### One-time setup (not expressible in git)

1. In Bitwarden's **Trek Service Credentials** item add `MAIL_INGEST_WEBHOOK_SECRET` (32+ random characters).
2. In Trek as an admin: Admin → Settings → Booking mail import — switch **Import on** (the transport, address template and secret come from the environment and should show as set). Admin → Addons — switch on **AI Parsing**, then **Set up AI** with an **Own server** connection pointing at the cluster's Ollama (`/v1`).
3. Signed in as the account that owns `TREK_API_TOKEN`: Settings → Integrations → Booking mails — switch the import on, **Read with AI** on and **Add on its own** on, then copy the address into Bitwarden as `MAIL_INGEST_RECIPIENT` in the same item.
4. Merge, let Flux and the workflow-sync CronJob apply it, then forward a test mail and confirm the notification.

## Features checklist

- [x] Email ingestion via existing Cloudflare Worker, shared-secret auth gate
- [x] Signed relay into Trek's native booking-mail import through one household address
- [x] Deterministic extraction, AI fallback, trip matching, duplicate detection, cost entries, travelers, and the original mail kept as a booking document — all Trek's own
- [x] Trip creation for bookings Trek cannot place; one trip per email spanning all its bookings
- [x] Forwarder added as a member of any trip created for their mail
- [x] Plain-language notification for every outcome: added, new trip, held back for review, duplicate, unreadable, relay failure
- [x] Retry on Trek 429 and dropped connections, with re-signing
- [x] Fast synchronous webhook response, async continuation for the real work
- [x] Declarative workflow in git, synced into the running n8n instance via a CronJob
- [ ] Dead-letter/reprocess mechanism for a relay that never reached Trek
- [ ] n8n editor UI WebSocket fix (workaround in place, root cause not fixed)
- [ ] SMTP credential brought under GitOps tracking
- [ ] Trek admin settings (import switch, AI addon, Ollama connection) under GitOps — not currently possible
- [ ] Remove the now-unused `mcp-kitinerary` ToolHive server once the new path has run in production

## Related

- [Trek booking mail import](https://github.com/liketrek/TREK/blob/main/wiki/Booking-Mail-Import.md) — the native feature this pipeline is a thin layer over
- `cluster/apps/household/n8n/app/workflows/trip-ingest.json` — the actual workflow, source of truth
