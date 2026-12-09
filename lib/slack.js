const crypto = require("crypto");

// Slack rejects requests older than 5 minutes; do the same.
const MAX_AGE_SECONDS = 60 * 5;

class SlackError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function verifySignature(secret, timestamp, signature, rawBody) {
  if (!secret || !timestamp || !signature) return false;
  const age = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
  if (!Number.isFinite(age) || age > MAX_AGE_SECONDS) return false;

  const expected =
    "v0=" +
    crypto
      .createHmac("sha256", secret)
      .update(`v0:${timestamp}:${rawBody}`)
      .digest("hex");

  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Read the body, check the signature, and hand back the raw string.
// Returns null (after sending 401) when the request is not from Slack.
async function readVerifiedBody(req, res, secret) {
  const rawBody = await readRawBody(req);
  const ok = verifySignature(
    secret,
    req.headers["x-slack-request-timestamp"],
    req.headers["x-slack-signature"],
    rawBody
  );
  if (!ok) {
    res.statusCode = 401;
    res.end("Invalid signature");
    return null;
  }
  return rawBody;
}

// Slack Web API GET call. Throws SlackError with Slack's error code.
async function slackApi(method, params, token, fetchFn) {
  const url = new URL(`https://slack.com/api/${method}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  const res = await fetchFn(url.toString(), {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await res.json();
  if (!data.ok) throw new SlackError(data.error || "unknown_error");
  return data;
}

// response_url values come from Slack, but never post anywhere else.
function isSlackResponseUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === "https:" && u.hostname === "hooks.slack.com";
  } catch {
    return false;
  }
}

async function postToResponseUrl(responseUrl, body, fetchFn) {
  if (!isSlackResponseUrl(responseUrl)) return;
  await fetchFn(responseUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

module.exports = {
  SlackError,
  readRawBody,
  verifySignature,
  readVerifiedBody,
  slackApi,
  isSlackResponseUrl,
  postToResponseUrl,
};
