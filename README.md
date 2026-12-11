# Hikori Relay

The mailbox for the Hikori watch app: a Cloudflare Worker that turns your
watch's voice questions into text and holds them in a queue, so your own
Muse can answer them — no API key needed.

## How it works, in plain words

The watch only records your voice and shows text. It cannot reach the
internet. Your phone sends each recording to this Relay, which turns the
speech into text with Whisper and holds the question in a queue. Your Muse
checks that queue every minute, reads each question, and writes the answer
back. Your phone picks the answer up and shows it on the watch.

No API key anywhere: the answers come from your usage of Muse.

## No API key? Start here

If you installed the Hikori watch app and do not want to use an API key,
copy the setup prompt and paste it into your Muse chat:

**[NO-API-SETUP-PROMPT.md](NO-API-SETUP-PROMPT.md)**

It walks your Muse through the whole setup, one step at a time. Your Muse
does the building; you only confirm each step and paste two values into
the Zepp app settings. A longer self-contained version, which carries the
full Relay specification and works even without this repo, is in
[NO-API-SETUP-PROMPT-FULL-SPEC.md](NO-API-SETUP-PROMPT-FULL-SPEC.md).

## What is in this repo

- `server/` — the Relay: `worker.js` (Cloudflare Worker), `schema.sql`
  (D1 schema), `wrangler.toml` (deploy config), `test-local.mjs`
  (offline checks, no account needed), `test-transcription.sh`
  (live transcription check).
- `poller/` — the poller scripts your Muse runs every minute:
  `poller.py` (list queued asks, post answers) and `check-asks.py`
  (the minutely check — prints queued asks, stays silent otherwise).
- `NO-API-SETUP-PROMPT.md` — the short prompt: paste it into your Muse
  chat and your Muse sets all of this up for you.

## Deploy it yourself

```bash
cd server

wrangler login
# Sign in to Cloudflare in the browser. A free account is enough.

wrangler d1 create hikori-relay-db
# Copy the database_id it prints into wrangler.toml
# (replace REPLACE-ME-after-wrangler-d1-create).

wrangler d1 execute hikori-relay-db --file=./schema.sql --remote

openssl rand -hex 20
# ^ 40 characters. Then:
wrangler secret put RELAY_TOKEN
# Paste the 40-character token when prompted. Never put it in chat,
# never commit it, never put it in a file anyone else can see.

wrangler deploy
# Note the URL it prints, e.g. https://hikori-relay.<you>.workers.dev
# That URL + the token go into:
#   - Zepp app -> Hikori -> Settings (Relay URL, Relay token)
#   - poller: HIKORI_RELAY_URL / HIKORI_RELAY_TOKEN
```

Test it:

```bash
export R='https://hikori-relay.<you>.workers.dev'
export T='<token>'
curl -s -H "Authorization: Bearer $T" $R/v1/health
# {"ok":true,"service":"hikori-relay","version":"1.0.0",...}

node test-local.mjs
# Offline checks: auth, ask, reply, retention, the ZeppOS Opus
# conversion, idempotent retry. Whisper, D1 and Muse are mocked.
```

## The poller

Your Muse runs a job every minute that checks for queued questions and
answers them. The scripts are in `poller/` — see `poller/README.md`.
The poller answers in short plain text (Short: about 320 characters,
Standard: up to about 800, no markdown), never guesses a place, a name
or a beer brand, and uses the time and sensor readings that travelled
with the question. It answers every queued ask, including trial asks.

## Zepp settings (Hikori settings in the Zepp app)

- **Custom relay URL:** your Worker's address,
  e.g. `https://hikori-relay.<you>.workers.dev`
- **Custom relay token:** the master token (40 characters)
- **Muse API key:** leave **empty**. Empty means no API key — the
  question goes to your Muse through the queue.

## Routes

- `GET /v1/health` — `{ok, service, version, time}` (runs cleanup)
- `POST /v1/ask` — Bearer master token. JSON
  `{askId, audioBase64, seconds, lat, lon, tz, now, llmApiKey,
  llmModel, replyLength, context}` or multipart (`audio` file +
  fields). Returns `{askId, status:'queued', transcript}` — or
  `{askId, status:'answered', transcript, reply}` when the ask
  carried a Muse API key and the Relay answered it directly. A
  failed direct call leaves the ask queued for the poller.
- `GET /v1/ask?status=queued` — queued asks, oldest first (poller).
- `GET /v1/reply?askId=...` — `{status, reply|null, transcript}`.
- `POST /v1/reply` — `{askId, reply}` (max 1000 chars, hard cap).
- `POST /v1/device-token` — `{deviceId}` → `{token}` (one token per
  device, minted once).
- `POST /v1/transcribe` — Bearer device token.
  `{deviceId, audioBase64, seconds}` → `{transcript}`. 100 per
  device per UTC day.
- `POST /v1/trial-ask` — Bearer device token. The free trial: 5 asks
  per device, for life. Returns `{askId, status:'queued',
  trialRemaining}`; 429 when used up.
- `POST /v1/test-direct` — test the direct Muse call without
  storing an ask.

Every response is JSON with an `ok` field. Every route except the
device routes needs the Bearer master token.

## Audio format — read this before touching the Whisper call

The Zepp recorder does **not** write a standard `.opus` file. It
writes its own framing: per frame, a 4-byte big-endian payload length,
4 bytes of flags, then the Opus payload (16 kHz mono, 20 ms frames).
No decoder reads that as-is. `worker.js`
(`normaliseAudioForWhisper`, `zeppOpusToOggOpus`) wraps it into
standard Ogg Opus in memory before Whisper, mirroring DuDu's
`opus_convert.py` (same framing, same OpusHead, same Ogg CRC).
Input already starting `OggS` passes through untouched; anything
else gets a clear 400 instead of a silent Whisper failure.

Transcription is Cloudflare Workers AI,
`@cf/openai/whisper-large-v3-turbo`, language `en`. That model takes
the audio as a base64 **string**, not an array of numbers.

## Retention, trial, and privacy — read this before you use it

- Questions and replies are kept on the Relay for **20 minutes**
  only, then deleted. Audio is never stored — it is transcribed
  from memory and dropped at once.
- The sensor readings you check in the watch settings travel with
  each question and are stored with it for 20 minutes.
- The free trial gives each device **5 asks, for life**. Anyone who
  finds your Relay address can send it questions. Those questions
  land in your queue, your Muse answers them, and you will see them.
  There is no off switch for the trial in this build.
- The direct Muse answer (only when a Muse key is sent with the
  ask) calls `https://api.meta.ai/v1/chat/completions`, model
  `muse-spark-1.3`, `max_tokens` 4000, `reasoning_effort` low. The
  key is used for that one call only and never stored.

## Cost

Cloudflare free tier, and your questions are answered out of your
Muse usage — each answer uses your Muse tokens. A trial answer costs
roughly $0.001–$0.002.

## Joining Muse

If you are new to Muse: join at [muse.ai/join](https://muse.ai/join)
and redeem the referral code **TAYWIM** in the Muse app under
Settings → Redeem referral code, within 48 hours of joining. Both
sides get 1 billion Muse tokens. Hikori is made by an independent
developer and is not affiliated with or endorsed by Meta. 18+.

## Licence

MIT — see [LICENSE](LICENSE).
