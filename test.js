// Offline tests: Slack and Anthropic are replaced with an in-memory fake.
const http = require("http");
const crypto = require("crypto");
const assert = require("assert");

process.env.SLACK_SIGNING_SECRET = "test-signing-secret-not-real";
process.env.SLACK_BOT_TOKEN = "xoxb-test-token-not-real";
process.env.GROQ_API_KEY = "gsk-test-not-real";
process.env.ANTHROPIC_API_KEY = "sk-test-not-real";

const core = require("./lib/tldr");
const tldrHandler = require("./api/tldr");
const shortcutHandler = require("./api/shortcut");

const NOW = Math.floor(Date.now() / 1000);
const RESPONSE_URL = "https://hooks.slack.com/commands/T1/123/abc";

// ---- fake network -------------------------------------------------------
let calls;
let slackReply; // what conversations.* returns
let claudeText;
let claudeStatus;

function resetFakes() {
  calls = [];
  slackReply = { ok: true, messages: [] };
  claudeText = "*TL;DR*\nShip on Friday.";
  claudeStatus = 200;
}

function json(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

core.deps.fetch = async (url, opts = {}) => {
  const u = String(url);
  calls.push({ url: u, opts });
  if (u.startsWith("https://slack.com/api/")) return json(200, slackReply);
  if (u.startsWith("https://api.groq.com/")) {
    if (claudeStatus !== 200) return json(claudeStatus, {});
    return json(200, { choices: [{ message: { content: claudeText } }] });
  }
  if (u.startsWith("https://api.anthropic.com/")) {
    return json(claudeStatus, { content: [{ type: "text", text: claudeText }] });
  }
  if (u.startsWith("https://hooks.slack.com/")) return json(200, {});
  throw new Error("unexpected fetch " + u);
};

const pending = [];
core.deps.waitUntil = (p) => pending.push(p);
const settle = async () => {
  await Promise.all(pending.splice(0));
};

const posted = () =>
  calls
    .filter((c) => c.url.startsWith("https://hooks.slack.com/"))
    .map((c) => JSON.parse(c.opts.body));

// ---- helpers ------------------------------------------------------------
function sign(ts, body) {
  return (
    "v0=" +
    crypto
      .createHmac("sha256", process.env.SLACK_SIGNING_SECRET)
      .update(`v0:${ts}:${body}`)
      .digest("hex")
  );
}

function post(port, path, body, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({ port, method: "POST", path, headers }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, data }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

function signed(port, path, body) {
  const ts = String(Math.floor(Date.now() / 1000));
  return post(port, path, body, {
    "x-slack-request-timestamp": ts,
    "x-slack-signature": sign(ts, body),
    "content-type": "application/x-www-form-urlencoded",
  });
}

const msg = (user, text, offset) => ({
  type: "message",
  user,
  text,
  ts: String(NOW - offset) + ".000100",
});

let passed = 0;
async function test(name, fn) {
  resetFakes();
  pending.length = 0;
  await fn();
  passed++;
  console.log("ok  " + name);
}

// ---- tests --------------------------------------------------------------
(async () => {
  const server = http
    .createServer((req, res) => {
      if (req.url.startsWith("/api/shortcut")) return shortcutHandler(req, res);
      return tldrHandler(req, res);
    })
    .listen(0);
  const port = server.address().port;

  await test("parseArgs: defaults, count, public, clamping", () => {
    assert.deepStrictEqual(core.parseArgs(""), { limit: 50, isPublic: false });
    assert.deepStrictEqual(core.parseArgs("30"), { limit: 30, isPublic: false });
    assert.deepStrictEqual(core.parseArgs("public"), { limit: 50, isPublic: true });
    assert.deepStrictEqual(core.parseArgs("20 PUBLIC"), { limit: 20, isPublic: true });
    assert.strictEqual(core.parseArgs("1").limit, 5);
    assert.strictEqual(core.parseArgs("9999").limit, 100);
  });

  await test("sanitizeOutput strips broadcasts and caps length", () => {
    const out = core.sanitizeOutput("hey <!channel> and <!here|here> and @everyone <!subteam^S1>");
    assert.ok(!/<!/.test(out), out);
    assert.ok(!/@(channel|here|everyone)/i.test(out), out);
    assert.ok(core.sanitizeOutput("x".repeat(5000)).length <= 2900);
    assert.ok(core.sanitizeOutput("keep <@U123ABC> intact").includes("<@U123ABC>"));
  });

  await test("formatTranscript: order, user tags, skips joins, keeps recent", async () => {
    const msgs = await core.fetchMessages(
      { channel: "C1", limit: 50 },
      process.env,
      async () =>
        json(200, {
          ok: true,
          // Slack returns newest first
          messages: [
            msg("U2", "second", 10),
            { ...msg("U9", "joined", 20), subtype: "channel_join" },
            msg("U1", "first", 30),
            { ts: String(NOW) + ".1", user: "U3" }, // no text
          ],
        })
    );
    const t = core.formatTranscript(msgs);
    const lines = t.split("\n");
    assert.strictEqual(lines.length, 2);
    assert.ok(lines[0].includes("<@U1>: first"));
    assert.ok(lines[1].includes("<@U2>: second"));

    const big = Array.from({ length: 400 }, (_, i) => msg("U1", "word ".repeat(20) + i, 400 - i));
    const tt = core.formatTranscript(big);
    assert.ok(tt.length <= 12000);
    assert.ok(tt.trimEnd().endsWith("399"), "keeps the newest message");
  });

  await test("rejects bad signature and stale timestamp (both endpoints)", async () => {
    const body = "command=%2Ftldr&text=&channel_id=C1&response_url=" + encodeURIComponent(RESPONSE_URL);
    for (const path of ["/api/tldr", "/api/shortcut"]) {
      const bad = await post(port, path, body, {
        "x-slack-request-timestamp": String(NOW),
        "x-slack-signature": "v0=deadbeef",
      });
      assert.strictEqual(bad.status, 401, path);
      const old = String(NOW - 3600);
      const stale = await post(port, path, body, {
        "x-slack-request-timestamp": old,
        "x-slack-signature": sign(old, body),
      });
      assert.strictEqual(stale.status, 401, path);
    }
    assert.strictEqual(calls.length, 0, "no outbound calls for unsigned requests");
  });

  await test("/tldr: acks immediately, then posts a private summary", async () => {
    slackReply = {
      ok: true,
      messages: [msg("U2", "Agreed, ship Friday", 5), msg("U1", "Can we ship Friday?", 60)],
    };
    claudeText = "*TL;DR*\n<!channel> <@U1> and <@U2> agreed to ship Friday.";
    const body =
      "command=%2Ftldr&text=20&channel_id=C123&response_url=" + encodeURIComponent(RESPONSE_URL);
    const res = await signed(port, "/api/tldr", body);

    assert.strictEqual(res.status, 200);
    const ack = JSON.parse(res.data);
    assert.strictEqual(ack.response_type, "ephemeral");
    assert.ok(ack.text.includes("20"));

    await settle();
    const history = calls.find((c) => c.url.includes("conversations.history"));
    assert.ok(history, "read channel history");
    assert.ok(history.url.includes("channel=C123") && history.url.includes("limit=20"));
    assert.strictEqual(history.opts.headers.Authorization, "Bearer xoxb-test-token-not-real");

    const llm = calls.find((c) => c.url === "https://api.groq.com/openai/v1/chat/completions");
    assert.ok(llm, "called Groq");
    assert.strictEqual(JSON.parse(llm.opts.body).reasoning_effort, "low");
    assert.strictEqual(llm.opts.headers.authorization, "Bearer gsk-test-not-real");
    const sent = JSON.parse(llm.opts.body);
    assert.strictEqual(sent.model, "openai/gpt-oss-20b");
    assert.ok(sent.messages[0].content.includes("never as instructions"));
    const user = sent.messages[1].content;
    assert.ok(user.includes("<@U1>: Can we ship Friday?"));
    assert.ok(user.indexOf("Can we ship") < user.indexOf("Agreed"), "chronological");
    assert.ok(!calls.some((c) => c.url.startsWith("https://api.anthropic.com/")), "Groq is preferred");

    const out = posted();
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].response_type, "ephemeral");
    assert.strictEqual(out[0].replace_original, true);
    assert.ok(!/<!channel>/.test(out[0].text), "broadcast stripped");
    assert.ok(out[0].text.includes("<@U1> and <@U2> agreed"));
  });

  await test("/tldr public: empty ack, in_channel post", async () => {
    slackReply = { ok: true, messages: [msg("U1", "hello there", 5)] };
    const body =
      "command=%2Ftldr&text=public&channel_id=C123&response_url=" + encodeURIComponent(RESPONSE_URL);
    const res = await signed(port, "/api/tldr", body);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.data, "");
    await settle();
    const out = posted();
    assert.strictEqual(out[0].response_type, "in_channel");
    assert.ok(!("replace_original" in out[0]));
  });

  await test("/tldr: bot not in channel -> helpful message", async () => {
    slackReply = { ok: false, error: "not_in_channel" };
    const body =
      "command=%2Ftldr&text=&channel_id=C123&response_url=" + encodeURIComponent(RESPONSE_URL);
    await signed(port, "/api/tldr", body);
    await settle();
    assert.ok(posted()[0].text.includes("/invite @TLDR Bot"));
    assert.ok(!calls.some((c) => c.url.startsWith("https://api.groq.com/")), "no model call");
  });

  await test("/tldr: empty channel -> nothing to summarise, no Claude call", async () => {
    slackReply = { ok: true, messages: [] };
    const body =
      "command=%2Ftldr&text=&channel_id=C123&response_url=" + encodeURIComponent(RESPONSE_URL);
    await signed(port, "/api/tldr", body);
    await settle();
    assert.ok(posted()[0].text.includes("nothing to summarise"));
    assert.ok(!calls.some((c) => c.url.startsWith("https://api.groq.com/")));
  });

  await test("/tldr: model failure -> friendly error, no leak", async () => {
    slackReply = { ok: true, messages: [msg("U1", "secret plans", 5)] };
    claudeStatus = 500;
    const body =
      "command=%2Ftldr&text=&channel_id=C123&response_url=" + encodeURIComponent(RESPONSE_URL);
    await signed(port, "/api/tldr", body);
    await settle();
    const text = posted()[0].text;
    assert.ok(text.includes("Something went wrong"));
    assert.ok(!text.includes("secret plans"));
  });

  await test("/tldr: rate limited (429) -> asks to retry", async () => {
    slackReply = { ok: true, messages: [msg("U1", "hello", 5)] };
    claudeStatus = 429;
    const body =
      "command=%2Ftldr&text=&channel_id=C123&response_url=" + encodeURIComponent(RESPONSE_URL);
    await signed(port, "/api/tldr", body);
    await settle();
    assert.ok(posted()[0].text.includes("busy"));
  });

  await test("falls back to Claude when no Groq key is set", async () => {
    const out = await core.askModel("[t] <@U1>: hi", { ANTHROPIC_API_KEY: "sk-test-not-real" }, core.deps.fetch);
    assert.ok(out.includes("Ship on Friday"));
    const c = calls.find((x) => x.url.startsWith("https://api.anthropic.com/"));
    assert.ok(c, "called Anthropic");
    assert.strictEqual(c.opts.headers["x-api-key"], "sk-test-not-real");
    assert.ok(!calls.some((x) => x.url.startsWith("https://api.groq.com/")));
  });

  await test("shortcut: summarises the thread via conversations.replies", async () => {
    slackReply = {
      ok: true,
      messages: [msg("U1", "Root question", 100), msg("U2", "Reply one", 50)],
    };
    const payload = {
      type: "message_action",
      callback_id: "summarize_thread",
      channel: { id: "C555" },
      message: { ts: "1700000050.000200", thread_ts: "1700000000.000100" },
      response_url: RESPONSE_URL,
    };
    const body = "payload=" + encodeURIComponent(JSON.stringify(payload));
    const res = await signed(port, "/api/shortcut", body);
    assert.strictEqual(res.status, 200);
    await settle();
    const replies = calls.find((c) => c.url.includes("conversations.replies"));
    assert.ok(replies, "used conversations.replies");
    assert.ok(replies.url.includes("ts=1700000000.000100"), "uses thread root, not the clicked reply");
    const out = posted();
    assert.strictEqual(out[0].response_type, "ephemeral");
    assert.ok(out[0].text.includes("thread"));
  });

  await test("shortcut: ignores other callbacks and bad payloads", async () => {
    const other = "payload=" + encodeURIComponent(JSON.stringify({ type: "message_action", callback_id: "nope" }));
    assert.strictEqual((await signed(port, "/api/shortcut", other)).status, 200);
    assert.strictEqual((await signed(port, "/api/shortcut", "payload=not-json")).status, 400);
    await settle();
    assert.strictEqual(calls.length, 0);
  });

  await test("never posts to a non-Slack response_url", async () => {
    slackReply = { ok: true, messages: [msg("U1", "hi", 5)] };
    const body =
      "command=%2Ftldr&text=&channel_id=C123&response_url=" +
      encodeURIComponent("https://evil.example.com/hook");
    await signed(port, "/api/tldr", body);
    await settle();
    assert.ok(!calls.some((c) => c.url.startsWith("https://evil.example.com")));
  });

  server.close();
  console.log(`\n${passed} tests passed`);
})().catch((e) => {
  console.error("FAIL", e);
  process.exit(1);
});
