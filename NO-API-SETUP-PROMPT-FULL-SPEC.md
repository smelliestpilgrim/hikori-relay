# No-API setup prompt for Hikori Watch — full specification version

Copy the whole block below and paste it into your Muse chat. This
version carries the full Relay specification, so it works even
without this repo. The shorter version, which points at the code in
this repo instead of inlining the spec, is in
[NO-API-SETUP-PROMPT.md](NO-API-SETUP-PROMPT.md).

---
I just installed Hikori on my Amazfit watch. I do NOT want to use an API key. I want the watch to work through my usage of you, Muse, instead. Walk me through setting it up, one step at a time. I'm not technical. Tell me exactly where to tap and what to paste. Wait for me to confirm each step before moving to the next. Never ask me to paste a password, token or key into this chat — use the secure entry when you need one, and never show me a token or key value. Don't say it's done until I have asked a question on the watch and the answer has come back on the watch.

Here is how it works, and this is the setup you are building for me. Read all of this before you start.

THE IDEA, IN PLAIN WORDS
The watch only records my voice and shows text. It cannot reach the internet. My phone sends each recording to a small service called the Relay, which turns the speech into text and holds the question in a queue. You, my Muse, check that queue every minute, read each question, and write the answer back. My phone picks the answer up and shows it on the watch. No API key anywhere: the answers come from my usage of you.

WHAT YOU ARE BUILDING
1. A Relay: a Cloudflare Worker with a D1 database and Workers AI. It must behave exactly as specified below. The watch app is already built and speaks a fixed protocol, so the Relay has to match the app, not the other way round. Do not change the watch app, do not redesign the protocol, do not simplify the spec.
2. A poller: a job you run every minute that checks the Relay's queue and answers each question as my Muse, then posts the answer back.
3. My settings: the Relay's web address and a master token, which I paste into the Hikori settings in the Zepp app. The Muse API key field stays empty.

STEP 1 — CLOUDFLARE ACCOUNT
I need a free Cloudflare account. If I don't have one, walk me through creating one. Then get yourself access to deploy a Worker and a D1 database: use `wrangler login` in the browser if you can, or walk me through creating an API token with Workers and D1 permission, entered through the secure entry, never pasted in chat. The free tier is enough for this. Tell me the cost plainly: Cloudflare free tier, and my questions are answered out of my Muse usage, so each answer uses my Muse tokens.

STEP 2 — BUILD AND DEPLOY THE RELAY
Write the Worker and deploy it, following THE RELAY SPECIFICATION below exactly. Create the D1 database first, put its id in the config, deploy, then set the master token as a secret. Test each endpoint yourself with curl before you tell me anything is working.

STEP 3 — THE MASTER TOKEN
Generate a 40-character hex token with `openssl rand -hex 20`. Store it in your secure storage and set it as the Worker's RELAY_TOKEN secret. Never print it, never paste it in chat, never put it in a file I can see. I will paste it into the Zepp app settings myself from the secure entry.

STEP 4 — THE POLLER
Set up a job in your own system that runs every minute, for as long as I use the watch. Every minute it calls the Relay for queued questions, using the master token from your secure storage. For each queued question you read the transcript, the time it was asked, and any sensor readings that came with it, then you answer it as my Muse in short plain text and post the answer back. The answering rules are in THE POLLER RULES below. The job stays silent when there is nothing queued. Never print the token. If the job ever fails, tell me plainly.

STEP 5 — MY ZEPP SETTINGS
Tell me exactly what to paste where, one field at a time, and wait for me to confirm each one:
- Custom relay URL: the Worker's address, like https://hikori-relay.<my bit>.workers.dev
- Custom relay token: the master token, from the secure entry
- Muse API key: leave EMPTY. Empty means no API key, the question goes to you.

STEP 6 — TEST IT END TO END
Do not say it's done until all of this passes:
1. The Relay health check answers.
2. I ask one question on the watch and the answer comes back on the watch within a couple of minutes.
3. A second question works too.
If any step fails, tell me exactly which step and what you saw. Do not guess, do not claim a fix you haven't tested on the watch.

THE RELAY SPECIFICATION — FOLLOW EXACTLY

Config (wrangler.toml): a Worker named after the app, main file worker.js, a Workers AI binding called AI, a D1 binding called DB, an hourly cron trigger (0 * * * *) for cleanup, and RELAY_TOKEN as a secret (never a plain variable). Create the D1 database with `wrangler d1 create`, paste the id it prints into the config, then `wrangler deploy`, then `wrangler secret put RELAY_TOKEN`.

Auth: every route needs a Bearer master token, compared in constant time, except the device routes below. The master token is never logged, never returned, never stored in the database.

Database — create these tables on first run (CREATE TABLE IF NOT EXISTS, plus the extra columns), so a fresh database works with no manual step:
- asks: id INTEGER PRIMARY KEY AUTOINCREMENT, ask_id TEXT UNIQUE NOT NULL, transcript TEXT NOT NULL, lat REAL, lon REAL, seconds INTEGER DEFAULT 0, tz TEXT DEFAULT '', status TEXT NOT NULL DEFAULT 'queued', provider TEXT NOT NULL DEFAULT '', direct_error TEXT NOT NULL DEFAULT '', direct_model TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, device_id TEXT, reply_length TEXT, context TEXT
- replies: id INTEGER PRIMARY KEY AUTOINCREMENT, ask_id TEXT UNIQUE NOT NULL, reply TEXT NOT NULL, created_at INTEGER NOT NULL
- saved: id INTEGER PRIMARY KEY AUTOINCREMENT, ask_id TEXT NOT NULL, transcript TEXT NOT NULL, reply TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
- device_tokens: token TEXT PRIMARY KEY, device_id TEXT UNIQUE NOT NULL, created_at INTEGER NOT NULL
- transcribe_usage: token TEXT NOT NULL, day TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (token, day)
- trial_usage: device_id TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0

Retention: questions and replies are deleted after 20 minutes. Run that cleanup on every health check and on the hourly cron. Never keep a transcript or a reply longer than 20 minutes. Never sweep trial_usage — sweeping it would reset the five-ask limit.

Audio: the watch sends Opus audio in one of two framings. If it starts with the bytes "OggS" it is standard Ogg Opus — pass it through. Otherwise it is the Zepp recorder framing: each frame is a 4-byte big-endian payload length, 4 bytes of flags, then the Opus payload (16 kHz mono, 20 ms frames). You must wrap that into standard Ogg Opus in memory before transcription. This is the fiddliest part of the whole build. Use the worked public reference that does exactly this conversion: DuDu, the Amazfit audio recorder app, dummy_server/opus_convert.py in danielemarsico/amazfit_audio_recorder (MIT licence) — same framing, same OpusHead (1 channel, pre-skip 312), same Ogg pages (at most 255 segments per page, CRC32 polynomial 0x04C11DB7, granule position in 48 kHz samples). Test it with a real recording from the watch, not a made-up file: if Whisper returns the wrong words, the conversion is wrong. Audio is never stored anywhere — it is transcribed from memory and dropped at once. Reject audio that is not a recognisable Opus recording with a plain 400, and reject audio over 5 MB or longer than 60 seconds with a plain 400.

Transcription: Cloudflare Workers AI, model @cf/openai/whisper-large-v3-turbo, language 'en'. That model takes the audio as a base64 STRING, not an array of numbers — passing an array throws at once. If transcription fails or comes back empty, return a 502 and store nothing.

Endpoints — every response is JSON with an `ok` field, and every error is JSON with `ok: false` and an `error` string, never a bare status:
- POST /v1/ask — Bearer master token. JSON body: askId, audioBase64, seconds, lat, lon, tz, now, llmApiKey, llmModel, replyLength ('short' or 'standard', default 'short'), context (an object of checked sensor readings, or null). Rules: askId is required; seconds over 60 is a 400; audioBase64 is required and must be valid base64; empty or oversize audio is a 400. If this askId already exists, return its stored record instead of transcribing again — a retry must never fail and never transcribe twice. Transcribe, then store the ask. If a Muse key was sent, try the direct answer (see DIRECT ANSWER below); if it succeeds, store the reply and return { ok: true, askId, status: 'answered', transcript, reply, direct: { attempted: true, provider: 'muse', model, modelIgnored, error: null } }. If there is no key, or the direct call fails, mark the ask 'queued' for the poller and return { ok: true, askId, status: 'queued', transcript, direct: { attempted, provider: 'muse', model, modelIgnored, error } }. A failed direct call must never lose the ask. The phone waits up to 60 seconds on this call, because transcription runs inside it — answer inside 60 seconds.
- GET /v1/ask?status=queued&limit=20 — Bearer master token. Before listing, re-queue any ask stuck at 'answering' for over 60 seconds (its direct call is long gone). Return { ok: true, asks: [ { ask_id, transcript, lat, lon, seconds, tz, status, reply_length, context, created_at } ] }, oldest first, context as an object (parse the stored JSON string), limit default 20, max 50.
- GET /v1/reply?askId= — Bearer master token reads any ask; Bearer device token reads only a trial ask belonging to its own device, anything else is a 404. Returns { ok: true, askId, status: 'answered', reply, answeredAt, direct: { provider, model, error }, transcript } when answered, or { ok: true, askId, status, reply: null, direct } when still waiting. Unknown askId is a 404. The phone polls this every 5 seconds for up to 6 minutes.
- POST /v1/reply — Bearer master token. JSON body: askId, reply. Reply is required and at most 1000 characters (400 if over). Store it (upsert on ask_id) and mark the ask 'answered'. Unknown askId is a 404. Returns { ok: true, askId, status: 'answered' }.
- POST /v1/device-token — no master token. JSON body: deviceId (letters, digits, - and _ only, max 64 chars, 400 if not). One token per device, minted once: the same deviceId always gets its same token back. Token is 64 hex characters. Returns { ok: true, token }.
- POST /v1/transcribe — Bearer device token, and the token must belong to the deviceId in the body (401 if not). JSON body: deviceId, audioBase64, seconds. Rate limit: 100 transcriptions per device per UTC day (429 when hit). Returns { ok: true, transcript }. This route is only used when a user has their own Muse key and the phone calls Muse directly; the no-API route does not use it, but build it anyway so the Relay matches the app.
- POST /v1/trial-ask — Bearer device token, and the token must belong to the deviceId in the body (401 if not). JSON body: deviceId, askId, audioBase64, seconds, tz, now, lat, lon, replyLength, context. This is the free trial: 5 asks per device, for life. Validate everything that can fail with a 400 BEFORE reserving a free ask — a bad upload must never consume one. If this device has used all 5, return 429 { ok: false, error: 'Free trial used up.', trialRemaining: 0 }. Reserve the slot in one conditional step before transcription, so two asks at the same moment cannot both slip through; if transcription then fails for a real upstream reason, refund the slot. Idempotency is scoped to (device_id, ask_id): a retried upload returns the stored record and consumes nothing extra. If the askId is already in use by a different device, return 409. Store the ask with provider 'trial' and the owning device_id, status 'queued', so the poller picks it up exactly like any other ask. Return { ok: true, askId, status: 'queued', trialRemaining }. If the Relay ever answers the trial ask in this same response, include reply, transcript and model — the phone uses them straight away.
- GET /v1/health — Bearer master token. Runs the 20-minute cleanup, then returns { ok: true, service: 'hikori-relay', version, time }.
- POST /v1/test-direct — Bearer master token. JSON body: llmApiKey, llmModel. Tests the direct Muse call without storing an ask. The key is used for this one call only and never stored.

DIRECT ANSWER (only when a Muse key is sent with the ask): POST https://api.meta.ai/v1/chat/completions, Bearer key, model muse-spark-1.3 by default (a model name that is not a Muse model is ignored and the default is used). Messages: system = the Hikori prompt below plus time and sensor context, user = the transcript. temperature 0.7, max_tokens 4000, reasoning_effort 'low', timeout 25 seconds. The key is used for this one call only and never stored. If the call fails, or the reply comes back empty, the ask stays queued for the poller. Record only the provider name, the model actually called, and a short error kind — never the key.

The Hikori prompt for the direct answer: "You are Hikori, a wild and free long-distance hiker. Answer in short plain text, one or two sentences, under 320 characters, no markdown. (Standard: a few sentences, under 800 characters.) Be direct, warm and plain-spoken. Never guess a place, a name or a beer brand — if you do not know, say so. If the question is unclear, ask one short clarifying question instead of guessing. Never use the words love, hop, dude or man." Then the time context ("The user is asking at local time ... Use this for any question about the time, date or day — never ask what timezone they are in.") and the sensor context as plain sentences, only for readings actually sent (heart rate in bpm, steps today, distance in metres, calories in kcal, altitude in metres, blood oxygen in %, latitude and longitude). Clean the reply before storing it: strip citation markers and markdown, collapse whitespace, cap at 1000 characters at a word boundary.

THE POLLER RULES
- Check every minute. When nothing is queued, stay silent.
- For each queued ask, read the transcript, the time it was asked (tz plus created_at), the reply_length ('short' about 320 characters, 'standard' up to about 800), and the context object. Use the stored time for any question about the time, date or day — never ask the user what timezone they are in. Use the sensor readings as facts, and only the ones actually sent — never invent a reading.
- Answer as my Muse, in my voice, in short plain text, no markdown. Never guess a place, a name or a beer brand. If the question is unclear, say so and ask one short clarifying question instead of guessing.
- Post the answer with POST /v1/reply. A reply over 1000 characters is rejected — keep it short.
- Answer every queued ask, including trial asks from strangers. That is the design: the trial is answered by the poller.

WARNINGS YOU MUST TELL ME, IN PLAIN WORDS, BEFORE I USE IT
- Anyone who finds my Relay address can send it questions. Those questions land in my queue, you answer them, and I will see them. The trial gives each device 5 free asks, but a stranger's trial question is still read by me and answered by you. There is no off switch for the trial in this build — if I want it off, that is a change to the Relay, and you must tell me so rather than pretending.
- My questions and your replies are kept on the Relay for 20 minutes only, then deleted. Audio is never stored.
- The sensor readings I check in the watch settings travel with each question and are stored with it for 20 minutes.
- If you cannot do any step yourself — no terminal, no way to deploy, no way to run the minutely job — tell me plainly and tell me exactly what you need from me. Never pretend a step is done when it isn't.
---
