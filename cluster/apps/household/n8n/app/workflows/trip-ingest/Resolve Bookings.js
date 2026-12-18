// Finishes what Trek's own mail import starts. Trek reads the relayed mail and,
// where a trip already covers the booking, adds it by itself. What it never does
// is create a trip, so a booking with no matching trip waits in its inbox with the
// reason `no_trip_in_range`: this node creates that trip, adds the booking to it,
// puts the forwarder on the trip, and tells them how every booking went.
const item = $input.first().json
const helpers = this.helpers

const TREK_URL = "http://trek.household.svc.cluster.local:3000/mcp"
const TREK_TOKEN = $env.TREK_API_TOKEN
const TREK_LINK = "https://${TREK_SUBDOMAIN}.${SECRET_DOMAIN}/"
const POLL_INTERVAL_MS = 15000
const POLL_DEADLINE_MS = 8 * 60 * 1000
// Trek's clock and this one are both cluster time, but not the same clock.
const CLOCK_SLACK_MS = 60000

// Maps a first name (lowercased) or an email to the Trek account that should be
// added as a trip member. Household emails are PII and this repo is public, so
// the map lives in Bitwarden - see docs/tripit_replacement.md.
let FAMILY_MEMBER_EMAILS = {}
try {
  FAMILY_MEMBER_EMAILS = JSON.parse(
    $env.TRIP_INGEST_FAMILY_MEMBERS_JSON || "{}"
  )
} catch (e) {
  // A malformed map only costs the forwarder their membership on a new trip.
}

// What a person reads for each reason Trek can park a booking for. Anything not
// listed falls back to the code itself, so a reason added upstream still shows.
const REASON_TEXT = {
  trip_ambiguous: "more than one trip could be meant",
  trip_without_dates: "the matching trip has no dates to check against",
  outside_trip_dates: "the booking falls outside the trip's dates",
  no_edit_permission: "the import account may not add bookings to that trip",
  possible_duplicate: "a similar booking is already in the trip",
  change_available:
    "the trip already holds this booking and the email says something different",
  conflict: "the same booking exists with different details",
  change_or_cancellation:
    "it is a change or cancellation of an earlier booking",
  cancelled: "the booking is cancelled",
  source_mismatch: "the AI and the email's booking data disagree",
  implausible: "a value in it looks wrong",
  not_in_text: "a value the AI read is not in the email",
  image_only: "it could only be read from an image",
  missing_critical_field: "a type, date or route is missing",
  missing_confirmation: "no booking reference was found",
  too_many_bookings:
    "the email holds more bookings than are added automatically",
  ask_first: "the import account is set to ask before adding",
  ai_disabled: "AI reading is not available for the import account",
  ai_user_cap: "the daily limit of AI-read emails is used up",
  ai_provider_error: "the AI provider failed",
  mail_unreadable: "the email could not be read",
  not_a_booking: "it does not look like a booking",
  newsletter: "it looks like a newsletter",
  empty_mail: "it has no readable content",
}

function baseHeaders(sessionId) {
  const h = {
    Authorization: "Bearer " + TREK_TOKEN,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "X-Forwarded-Proto": "https",
    Host: "${TREK_SUBDOMAIN}.${SECRET_DOMAIN}",
  }
  if (sessionId) h["Mcp-Session-Id"] = sessionId
  return h
}

function parseMcpBody(bodyText) {
  const match = bodyText.match(/data:\s*(\{[\s\S]*\})/)
  return JSON.parse(match ? match[1] : bodyText)
}

function sleep(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms)
  })
}

// Retried only when the HTTP exchange itself fails (pod restart, reset
// connection). A response Trek actually sent - success or an application error -
// is never retried, so a write Trek already applied is not issued twice.
async function mcpRpc(sessionId, method, params) {
  let lastErr
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await helpers.httpRequest({
        method: "POST",
        url: TREK_URL,
        headers: baseHeaders(sessionId),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: Date.now(),
          method: method,
          params: params || {},
        }),
        returnFullResponse: true,
      })
      return { parsed: parseMcpBody(String(res.body)), headers: res.headers }
    } catch (e) {
      lastErr = e
      await sleep(1000 * (attempt + 1))
    }
  }
  throw lastErr
}

async function mcpTool(sessionId, toolName, args) {
  const r = await mcpRpc(sessionId, "tools/call", {
    name: toolName,
    arguments: args || {},
  })
  if (r.parsed.error) {
    throw new Error(
      "Trek MCP error calling " +
        toolName +
        ": " +
        JSON.stringify(r.parsed.error)
    )
  }
  const content = (r.parsed.result && r.parsed.result.content) || []
  const textPart = content[content.length - 1]
  const raw = textPart ? textPart.text : "{}"
  if (r.parsed.result && r.parsed.result.isError) {
    throw new Error("Trek tool " + toolName + " failed: " + raw)
  }
  try {
    return JSON.parse(raw)
  } catch (e) {
    throw new Error(
      "Trek tool " + toolName + " returned a non-JSON response: " + raw
    )
  }
}

// Decodes RFC 2047 encoded-words so a subject Trek stored decoded still equals
// the raw header this workflow received.
function decodeSubject(s) {
  return String(s || "")
    .replace(
      /=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g,
      function (_, charset, enc, text) {
        try {
          const bytes =
            enc.toLowerCase() === "b"
              ? Buffer.from(text, "base64")
              : Buffer.from(
                  text
                    .replace(/_/g, " ")
                    .replace(/=([0-9A-Fa-f]{2})/g, function (__, h) {
                      return String.fromCharCode(parseInt(h, 16))
                    }),
                  "latin1"
                )
          return bytes.toString(/utf-?8/i.test(charset) ? "utf-8" : "latin1")
        } catch (e) {
          return text
        }
      }
    )
    .replace(/\?=\s+=\?/g, "")
    .replace(/\s+/g, " ")
    .trim()
}

// Decoded once: the raw header may be an RFC 2047 encoded-word.
const displaySubject = decodeSubject(item.subject)

const execRef =
  "n8n-exec-" + ($execution && $execution.id ? $execution.id : "unknown")

function notification(subject, lines) {
  return {
    json: {
      envelopeFrom: item.envelopeFrom,
      notifySubject: subject,
      notifyText: lines.filter(Boolean).join("\n") + "\n\nRef: " + execRef,
    },
  }
}

function bookingLabel(entry) {
  return (entry.item && entry.item.title) || "Booking"
}

function pendingHint() {
  return (
    "Open it under Pending bookings in Trek (account menu) to add it, choose a trip, or discard it:\n" +
    TREK_LINK
  )
}

if (item.relayError) {
  return [
    notification(
      "Could not process trip email: " + (displaySubject || "no subject"),
      [
        "I could not hand this email to Trek.",
        "",
        "Error: " + item.relayError,
        "Original subject: " + (displaySubject || "n/a"),
        "From: " + (item.mimeFrom || "n/a"),
        "",
        "Please add this to Trek manually if it is a real booking.",
      ]
    ),
  ]
}
if (item.relayDuplicate) {
  return [
    notification("Already received: " + (displaySubject || "trip email"), [
      "Trek had already received this exact email, so nothing new was added.",
    ]),
  ]
}

try {
  const initRes = await mcpRpc(null, "initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "n8n-trip-ingest", version: "2.0" },
  })
  const sessionId =
    initRes.headers["mcp-session-id"] || initRes.headers["Mcp-Session-Id"]

  function isFromThisMail(entry) {
    const m = entry.message || {}
    if (Date.parse(m.received_at) < item.relayedAt - CLOCK_SLACK_MS)
      return false
    return !displaySubject || decodeSubject(m.subject) === displaySubject
  }

  async function inboxEntries() {
    const seen = new Map()
    for (const status of ["open", "resolved"]) {
      const page = await mcpTool(sessionId, "list_mail_inbox", {
        status: status,
        limit: 50,
      })
      for (const e of page.entries || []) {
        if (isFromThisMail(e)) seen.set(e.id, e)
      }
    }
    return Array.from(seen.values())
  }

  // Trek reads queued mails every couple of minutes, a few at a time, so poll until
  // this mail's bookings show up. They are written together, so a short settle
  // pass after the first sighting catches the rest.
  let entries = []
  const deadline = Date.now() + POLL_DEADLINE_MS
  while (Date.now() < deadline) {
    entries = await inboxEntries()
    if (entries.length) {
      await sleep(POLL_INTERVAL_MS / 3)
      entries = await inboxEntries()
      break
    }
    await sleep(POLL_INTERVAL_MS)
  }

  if (!entries.length) {
    return [
      notification("No booking added: " + (displaySubject || "trip email"), [
        "Trek received this email but produced no booking from it. It may not contain a booking, or Trek may still be reading it.",
        "",
        "Original subject: " + (displaySubject || "n/a"),
        "From: " + (item.mimeFrom || "n/a"),
        "",
        "Check Pending bookings in Trek:",
        TREK_LINK,
      ]),
    ]
  }

  const ADDED = ["auto_applied", "applied"]
  const results = []
  const tripTitles = new Map()

  async function tripTitle(tripId) {
    if (tripTitles.size === 0) {
      const trips = (await mcpTool(sessionId, "list_trips", {})).trips || []
      for (const t of trips) tripTitles.set(t.id, t.title)
    }
    return tripTitles.get(tripId) || null
  }

  function tripLine(tripId, title) {
    return (
      "Trip: " + (title ? title + " - " : "") + TREK_LINK + "trips/" + tripId
    )
  }

  // A trip is created only for bookings Trek could not place, once per email, and
  // spans every such booking so a round trip's return leg lands in the same trip.
  const needTrip = entries.filter(function (e) {
    return (
      !ADDED.includes(e.resolution) && e.reason === "no_trip_in_range" && e.item
    )
  })

  function dateOnly(value) {
    const m = /^(\d{4}-\d{2}-\d{2})/.exec(value || "")
    return m ? m[1] : null
  }

  let newTrip = null
  let memberWarning = null
  if (needTrip.length) {
    const dates = []
    for (const e of needTrip) {
      dates.push(
        dateOnly(e.item.reservation_time),
        dateOnly(e.item.reservation_end_time)
      )
      if (e.suggested_new_trip) {
        dates.push(
          dateOnly(e.suggested_new_trip.start_date),
          dateOnly(e.suggested_new_trip.end_date)
        )
      }
    }
    const known = dates.filter(Boolean).sort()
    const suggestion = needTrip
      .map(function (e) {
        return e.suggested_new_trip
      })
      .find(Boolean)
    const destination =
      (suggestion && suggestion.destination) ||
      (needTrip[0].item.location || "").split(",")[0].trim() ||
      null

    if (known.length) {
      const createArgs = {
        title: destination ? "Trip to " + destination : "New trip",
        currency: "USD",
        start_date: known[0],
        end_date: known[known.length - 1],
      }
      const created = await mcpTool(sessionId, "create_trip", createArgs)
      const trip = created.trip || created
      newTrip = { id: trip.id, title: trip.title || createArgs.title }
      tripTitles.set(newTrip.id, newTrip.title)

      // The trip is owned by the import account, so put the forwarder on it too.
      // Best effort: a sender with no Trek account must not block the booking.
      if (item.envelopeFrom && item.envelopeFrom.indexOf("@") !== -1) {
        const firstName = (item.mimeFrom || "")
          .replace(/<[^>]*>/g, "")
          .trim()
          .split(/\s+/)[0]
          .toLowerCase()
          .replace(/[^a-z]/g, "")
        const identifier =
          FAMILY_MEMBER_EMAILS[firstName] ||
          FAMILY_MEMBER_EMAILS[item.envelopeFrom.toLowerCase()] ||
          item.envelopeFrom
        try {
          await mcpTool(sessionId, "add_trip_member", {
            tripId: newTrip.id,
            identifier: identifier,
          })
        } catch (e) {
          memberWarning =
            "Could not add " +
            identifier +
            " as a trip member: " +
            (e.message || String(e))
        }
      }
    }
  }

  for (const entry of entries) {
    let current = entry
    let createdTrip = false
    let failure = null
    if (newTrip && needTrip.includes(entry)) {
      try {
        const answer = await mcpTool(sessionId, "add_mail_booking", {
          candidateId: entry.id,
          trip_id: newTrip.id,
        })
        current = answer.candidate || entry
        createdTrip = true
      } catch (e) {
        failure = e.message || String(e)
      }
    }

    const label = bookingLabel(current)
    if (ADDED.includes(current.resolution)) {
      const tripId = current.resolved_trip_id
      const title = await tripTitle(tripId)
      results.push(
        notification("Added to Trek: " + label, [
          createdTrip
            ? "Created a new trip and added this booking."
            : "Added this booking to an existing trip.",
          "",
          tripLine(tripId, title),
          "Type: " + ((current.item && current.item.type) || "unknown"),
          "Confirmation: " +
            ((current.item && current.item.confirmation_number) || "n/a"),
          createdTrip ? memberWarning && "\nWarning: " + memberWarning : null,
          "",
          "You can undo this from the notification in Trek for 7 days.",
        ])
      )
    } else if (current.resolution === "duplicate") {
      results.push(
        notification("Already in Trek: " + label, [
          "This booking was already in a trip (" +
            (REASON_TEXT[current.reason] || "matched an existing booking") +
            ") - no duplicate was created.",
          current.resolved_trip_id
            ? tripLine(
                current.resolved_trip_id,
                await tripTitle(current.resolved_trip_id)
              )
            : null,
          "Confirmation: " +
            ((current.item && current.item.confirmation_number) || "n/a"),
        ])
      )
    } else if (["discarded", "filed", "undone"].includes(current.resolution)) {
      results.push(
        notification("Set aside: " + label, [
          "Trek did not add this as a booking (" + current.resolution + ").",
          pendingHint(),
        ])
      )
    } else {
      const why = failure
        ? "Trek refused to add it: " + failure
        : "Trek held it back because " +
          (REASON_TEXT[current.reason] || current.reason || "it was not sure") +
          "."
      results.push(
        notification("Needs your review: " + label, [
          why,
          "",
          "Type: " + ((current.item && current.item.type) || "unknown"),
          "Confirmation: " +
            ((current.item && current.item.confirmation_number) || "n/a"),
          newTrip && !failure ? tripLine(newTrip.id, newTrip.title) : null,
          "",
          pendingHint(),
        ])
      )
    }
  }

  return results
} catch (e) {
  // Trek unreachable, a tool rejected, or the poll hit an error: the email may
  // already be in Trek's inbox, so say so instead of failing silently.
  return [
    notification("Trek add failed: " + (displaySubject || "trip email"), [
      "I could not finish processing this email automatically. Trek may have received it - check Pending bookings.",
      "",
      "Error: " + (e.message || String(e)),
      "",
      TREK_LINK,
    ]),
  ]
}
