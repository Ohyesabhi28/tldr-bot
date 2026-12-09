# TLDR Bot

A Slack app that summarises a conversation with an LLM (Groq by default, Claude optional): the decisions made, the open questions, and who owns what.

- `/tldr` summarises the last 50 messages in the channel. `/tldr 30` picks a count (5 to 100). `/tldr public` posts the result for everyone instead of just you.
- **Summarize thread** (message shortcut, in a message's `...` menu) summarises a whole thread and shows it only to you.

## Permissions

| Scope | Why |
| --- | --- |
| `commands` | Run `/tldr` and the message shortcut. |
| `channels:history` | Read the messages to summarise. This is the one permission the feature cannot work without. |

Nothing else is requested. In particular:

- No `chat:write`: replies go back through the command's `response_url`.
- No `users:read`: people stay as `<@U123>` tags, which Slack renders as names.
- No `groups:history`: private channels are not supported on purpose.

The bot has to be invited to a channel (`/invite @TLDR Bot`) before it can read it.

## How it works

1. Slack sends a signed request. `lib/slack.js` verifies it (HMAC-SHA256 over `v0:{timestamp}:{raw body}`, constant-time compare, 5 minute window) and rejects anything else with a 401.
2. The endpoint acknowledges within Slack's 3 second limit, then keeps working in the background (`waitUntil`).
3. It reads the messages with `conversations.history` or `conversations.replies`, builds a transcript, and asks the model for a summary. The messages are marked as data, not instructions.
4. The output is cleaned (`@channel`, `@here` and other broadcasts removed, length capped) before it is posted back to the `response_url`.

Message text is sent to the model provider (Groq by default, or Anthropic if only `ANTHROPIC_API_KEY` is set) to produce the summary. Only the transcript of the requested messages is sent. This app stores nothing, and errors are logged by code only, never by content. The provider's own retention policy applies to what it receives, so use test messages unless you have checked it.

## Setup

1. Create the app at https://api.slack.com/apps with **From an app manifest**, paste `manifest.json`, and pick your workspace.
2. Deploy:

   ```powershell
   npm install
   vercel deploy
   vercel deploy --prod
   ```

3. Add the secrets (paste each at the hidden prompt, never into a file or chat):

   ```powershell
   vercel env add SLACK_SIGNING_SECRET production
   vercel env add SLACK_BOT_TOKEN production
   vercel env add GROQ_API_KEY production
   ```

   The signing secret is under Basic Information. The bot token (`xoxb-...`) appears under Install App after you install. The Groq key comes from https://console.groq.com/keys. To use Claude instead, set `ANTHROPIC_API_KEY` and leave `GROQ_API_KEY` out. Run `vercel deploy --prod` again after adding them.
4. In the Slack app, replace the placeholder URLs with your production URL: **Slash Commands** → `/tldr` → `https://<project>.vercel.app/api/tldr`, and **Interactivity & Shortcuts** → `https://<project>.vercel.app/api/shortcut`.
5. Install the app, invite it to a channel, and run `/tldr`.

## Tests

```powershell
npm test
```

The tests run offline with Slack and Anthropic replaced by a fake. They cover signature checks, argument parsing, the transcript, broadcast stripping, the thread shortcut, and the error paths (bot not in channel, empty channel, model failure, rate limiting, the Claude fallback, a non-Slack `response_url`).

## Configuration

| Variable | Purpose |
| --- | --- |
| `SLACK_SIGNING_SECRET` | Verifies requests really come from Slack. |
| `SLACK_BOT_TOKEN` | Lets the bot read channel history. |
| `GROQ_API_KEY` | Calls Groq. Used first when set. |
| `GROQ_MODEL` | Optional. Defaults to `openai/gpt-oss-20b`. If Groq answers 404, your account may not have that model; pick one from the Groq console's model list. |
| `ANTHROPIC_API_KEY` | Fallback: calls Claude when no Groq key is set. |
| `ANTHROPIC_MODEL` | Optional. Defaults to `claude-haiku-5-5`. |
