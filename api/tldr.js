const { readVerifiedBody } = require("../lib/slack");
const core = require("../lib/tldr");

// POST /api/tldr  <- the /tldr slash command
module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.statusCode = 405;
    res.setHeader("Allow", "POST");
    return res.end("Method Not Allowed");
  }

  const rawBody = await readVerifiedBody(req, res, process.env.SLACK_SIGNING_SECRET);
  if (rawBody === null) return;

  const params = new URLSearchParams(rawBody);
  const { limit, isPublic } = core.parseArgs(params.get("text"));

  // Slack wants an answer within 3 seconds; the summary takes longer, so
  // acknowledge now and finish in the background via response_url.
  core.deps.waitUntil(
    core.runSummary(
      {
        channel: params.get("channel_id"),
        limit,
        isPublic,
        responseUrl: params.get("response_url"),
        replace: !isPublic,
      },
      process.env
    )
  );

  res.statusCode = 200;
  if (isPublic) return res.end(); // the summary will appear in the channel
  res.setHeader("Content-Type", "application/json");
  res.end(
    JSON.stringify({
      response_type: "ephemeral",
      text: `Reading the last ${limit} messages…`,
    })
  );
};
