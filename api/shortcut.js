const { readVerifiedBody } = require("../lib/slack");
const core = require("../lib/tldr");

// POST /api/shortcut  <- the "Summarize thread" message shortcut
// (Slack sends interactivity as a form field named "payload" holding JSON.)
module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.statusCode = 405;
    res.setHeader("Allow", "POST");
    return res.end("Method Not Allowed");
  }

  const rawBody = await readVerifiedBody(req, res, process.env.SLACK_SIGNING_SECRET);
  if (rawBody === null) return;

  let payload;
  try {
    payload = JSON.parse(new URLSearchParams(rawBody).get("payload") || "");
  } catch {
    res.statusCode = 400;
    return res.end("Bad payload");
  }

  if (payload.type !== "message_action" || payload.callback_id !== "summarize_thread") {
    res.statusCode = 200;
    return res.end();
  }

  // Summarise the whole thread; a plain message is its own thread root.
  const threadTs = payload.message && (payload.message.thread_ts || payload.message.ts);

  core.deps.waitUntil(
    core.runSummary(
      {
        channel: payload.channel && payload.channel.id,
        threadTs,
        limit: 100,
        isPublic: false, // private to whoever clicked it
        responseUrl: payload.response_url,
        replace: false,
      },
      process.env
    )
  );

  res.statusCode = 200;
  res.end();
};
