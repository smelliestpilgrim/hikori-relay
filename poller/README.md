# Hikori Relay poller — instructions for the main agent

`poller.py` does NOT answer anything. It fetches queued asks from the
Relay so you (Hikori, the main agent) can read them and answer in your
own words, then posts the answer back.

## Setup (once the Relay is deployed)

```bash
export HIKORI_RELAY_TOKEN='<the 40-char token from `wrangler secret put RELAY_TOKEN`>'
export HIKORI_RELAY_URL='https://hikori-relay.<subdomain>.workers.dev'
```

The token lives in a secret store only you can read — never print
it, never put it in chat, never commit it.

## Commands

```bash
# See what is waiting (oldest first)
python3 poller.py --relay "$HIKORI_RELAY_URL" list

# Watch for new asks, printing each one as it arrives (for Walking Mode)
python3 poller.py --relay "$HIKORI_RELAY_URL" watch --interval 60

# Answer one ask
python3 poller.py --relay "$HIKORI_RELAY_URL" answer --ask-id ask-xxx --reply "short plain text"

# Check whether an ask has been answered
python3 poller.py --relay "$HIKORI_RELAY_URL" reply --ask-id ask-xxx
```

## How to run it (main agent)

- In Walking Mode, poll `GET /v1/ask?status=queued` every 60 seconds
  (`watch` does this; or run `list` on a 60-second cron — do NOT set
  up a live cron until the Relay URL is known and deployed).
- For each queued ask, read the transcript, answer as Hikori in her
  voice, from Hikori context. Short plain text: max ~320 chars
  (short) / ~800 (standard). No markdown.
- Never guess a place, name or beer brand. If the transcript is
  unclear, say so and ask one short clarifying question.
- Post with `answer`. The watch picks the reply up within ~90 seconds.

## What this does not do

- It does not transcribe (the Relay does that with Whisper).
- It does not talk to the watch (the Side Service does that).
- Do NOT set up a live cron from here — the main agent sets that up
  in the morning once the Relay URL exists.
