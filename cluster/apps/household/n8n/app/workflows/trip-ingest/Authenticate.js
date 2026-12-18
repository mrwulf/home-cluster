const item = $input.first()
const headers = item.json.headers || {}
const expectedSecret = $env.TRIP_INGEST_SHARED_SECRET
const secretValid =
  Boolean(expectedSecret) && headers["x-trip-ingest-secret"] === expectedSecret

// Trek parses the mail itself; this node only needs the raw bytes to relay it
// and the two header lines used to match Trek's inbox entries back to it.
let rawEmailBase64 = null
let subject = null
let mimeFrom = null
if (secretValid && item.binary && item.binary.data) {
  const buffer = await this.helpers.getBinaryDataBuffer(0, "data")
  rawEmailBase64 = buffer.toString("base64")

  const headerBlock = buffer
    .toString("utf-8")
    .split(/\r?\n\r?\n/, 1)[0]
    .replace(/\r?\n[ \t]+/g, " ")
  const headerValue = function (name) {
    const m = new RegExp("^" + name + ":[ \\t]*(.*)$", "im").exec(headerBlock)
    return m ? m[1].trim() : null
  }
  subject = headerValue("Subject")
  mimeFrom = headerValue("From")
}

return [
  {
    json: {
      secretValid: secretValid,
      envelopeFrom: headers["x-envelope-from"] || null,
      mimeFrom: mimeFrom,
      subject: subject,
      rawEmailBase64: rawEmailBase64,
    },
  },
]
