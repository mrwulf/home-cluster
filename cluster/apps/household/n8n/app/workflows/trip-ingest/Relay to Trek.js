// Hands the raw mail to Trek's booking-mail import (POST /api/mail-ingest/inbound).
// Trek reads it, finds or fails to find a trip, and files the booking or parks it
// in its Pending bookings inbox; 'Resolve Bookings' picks up from there.
//
// Every mail is sent as the one household import address (TREK_MAIL_RECIPIENT),
// whichever family member forwarded it - the Cloudflare Worker has already
// checked the sender against its allowlist.
let crypto = null
let cryptoError = null
try {
  crypto = require("crypto")
} catch (e) {
  // Needs NODE_FUNCTION_ALLOW_BUILTIN=crypto on n8n; report it rather than crash.
  cryptoError = e.message || String(e)
}
const helpers = this.helpers

const item = $input.first().json
const TREK_BASE_URL = "http://trek.household.svc.cluster.local:3000"
const secret = $env.MAIL_INGEST_WEBHOOK_SECRET
const recipient = $env.TREK_MAIL_RECIPIENT

function done(extra) {
  // The raw mail is only needed here; keep it out of the rest of the run.
  const rest = Object.assign({}, item)
  delete rest.rawEmailBase64
  return [{ json: Object.assign(rest, { relayedAt: Date.now() }, extra) }]
}

if (!crypto) {
  return done({ relayError: "Cannot sign the mail: " + cryptoError })
}
if (!secret || !recipient || !item.rawEmailBase64) {
  const missing = !secret
    ? "MAIL_INGEST_WEBHOOK_SECRET"
    : !recipient
      ? "TREK_MAIL_RECIPIENT"
      : "the raw email"
  return done({ relayError: "Relay is missing " + missing })
}

// Code nodes run in n8n's task runner, which proxies helpers.httpRequest over JSON:
// a Buffer body arrives mangled (verified live: 57 bytes became 227) while a string
// arrives byte-for-byte. So the mail goes out as a UTF-8 string, and the signature
// is computed over exactly the bytes that string encodes to. Mail is overwhelmingly
// 7-bit, quoted-printable or base64; a stray non-UTF-8 byte is replaced rather than
// corrupting the signature.
const bodyText = Buffer.from(item.rawEmailBase64, "base64").toString("utf-8")
const raw = Buffer.from(bodyText, "utf-8")

async function post() {
  const timestamp = String(Math.floor(Date.now() / 1000))
  const signature = crypto
    .createHmac("sha256", secret)
    .update(
      Buffer.concat([Buffer.from(timestamp + "\n" + recipient + "\n"), raw])
    )
    .digest("hex")
  return helpers.httpRequest({
    method: "POST",
    url: TREK_BASE_URL + "/api/mail-ingest/inbound",
    headers: {
      "Content-Type": "message/rfc822",
      "X-Trek-Timestamp": timestamp,
      "X-Trek-Recipient": recipient,
      "X-Trek-Signature": "sha256=" + signature,
      "X-Forwarded-Proto": "https",
      Host: "${TREK_SUBDOMAIN}.${SECRET_DOMAIN}",
    },
    body: bodyText,
    json: false,
    returnFullResponse: true,
    ignoreHttpStatusCode: true,
  })
}

// Trek answers 429 when it is busy or an address is over its daily share, and a
// pod restart drops the connection; both are worth another try. A signed request
// is re-signed on each attempt so the timestamp stays inside Trek's 5 minute window.
let lastProblem = null
for (let attempt = 0; attempt < 4; attempt++) {
  if (attempt > 0) {
    await new Promise(function (resolve) {
      setTimeout(resolve, 5000 * attempt)
    })
  }
  let res
  try {
    res = await post()
  } catch (e) {
    lastProblem = "Could not reach Trek: " + (e.message || String(e))
    continue
  }
  const status = Number(res.statusCode)
  if (status === 429) {
    lastProblem = "Trek is rate limiting mail import (429)"
    continue
  }
  if (status !== 200) {
    return done({
      relayError:
        "Trek refused the mail (HTTP " +
        status +
        "): " +
        String(res.body).slice(0, 300),
    })
  }
  let answer = {}
  try {
    answer = JSON.parse(String(res.body))
  } catch (e) {
    // A 200 whose body is not JSON still means Trek took the mail.
  }
  return done({ relayDuplicate: answer.duplicate === true })
}
return done({ relayError: lastProblem })
