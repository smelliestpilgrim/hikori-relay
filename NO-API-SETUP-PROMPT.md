# No-API setup prompt for Hikori Watch

Copy the whole block below and paste it into your Muse chat. Your Muse
does the building; you only confirm each step and paste two values into
the Zepp app settings.

---

I just installed Hikori on my Amazfit watch. I do NOT want to use an API key. I want the watch to work through my usage of you, Muse, instead. Walk me through setting it up, one step at a time. I'm not technical. Tell me exactly where to tap and what to paste. Wait for me to confirm each step before moving to the next. Never ask me to paste a password, token or key into this chat — use the secure entry when you need one, and never show me a token or key value. Don't say it's done until I have asked a question on the watch and the answer has come back on the watch.

Here is how it works, and this is the setup you are building for me. Read all of this before you start.

THE IDEA, IN PLAIN WORDS
The watch only records my voice and shows text. It cannot reach the internet. My phone sends each recording to a small service called the Relay, which turns the speech into text and holds the question in a queue. You, my Muse, check that queue every minute, read each question, and write the answer back. My phone picks the answer up and shows it on the watch. No API key anywhere: the answers come from my usage of you.

WHAT YOU ARE BUILDING
1. A Relay: a Cloudflare Worker with a D1 database and Workers AI. The code is in this repo — https://github.com/smelliestpilgrim/hikori-relay — fetch it and follow server/README.md to deploy it. Do not rewrite the Relay from scratch; the code is already written and tested. The watch app is already built and speaks a fixed protocol, so the Relay has to match the app, not the other way round. Do not change the watch app, do not redesign the protocol.
2. A poller: a job you run every minute that checks the Relay's queue and answers each question as my Muse, then posts the answer back. The scripts are in poller/ in the same repo — follow poller/README.md.
3. My settings: the Relay's web address and a master token, which I paste into the Hikori settings in the Zepp app. The Muse API key field stays empty.

STEP 1 — CLOUDFLARE ACCOUNT
I need a free Cloudflare account. If I don't have one, walk me through creating one. Then get yourself access to deploy a Worker and a D1 database: use `wrangler login` in the browser if you can, or walk me through creating an API token with Workers and D1 permission, entered through the secure entry, never pasted in chat. The free tier is enough for this. Tell me the cost plainly: Cloudflare free tier, and my questions are answered out of my Muse usage, so each answer uses my Muse tokens.

STEP 2 — BUILD AND DEPLOY THE RELAY
Fetch the repo and deploy the Relay from server/, following server/README.md exactly. Create the D1 database first, put its id in the config, deploy, then set the master token as a secret. Test each endpoint yourself with curl before you tell me anything is working. Run the live transcription test (server/test-transcription.sh) after any Relay change, before you tell me it is fixed.

STEP 3 — THE MASTER TOKEN
Generate a 40-character hex token with `openssl rand -hex 20`. Store it in your secure storage and set it as the Worker's RELAY_TOKEN secret. Never print it, never paste it in chat, never put it in a file I can see. I will paste it into the Zepp app settings myself from the secure entry.

STEP 4 — THE POLLER
Set up a job in your own system that runs every minute, for as long as I use the watch. Every minute it calls the Relay for queued questions, using the master token from your secure storage. For each queued question you read the transcript, the time it was asked, and any sensor readings that came with it, then you answer it as my Muse in short plain text and post the answer back. The answering rules are in poller/README.md. The job stays silent when there is nothing queued. Never print the token. If the job ever fails, tell me plainly.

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

WARNINGS YOU MUST TELL ME, IN PLAIN WORDS, BEFORE I USE IT
- Anyone who finds my Relay address can send it questions. Those questions land in my queue, you answer them, and I will see them. The trial gives each device 5 free asks, but a stranger's trial question is still read by me and answered by you. There is no off switch for the trial in this build — if I want it off, that is a change to the Relay, and you must tell me so rather than pretending.
- My questions and your replies are kept on the Relay for 20 minutes only, then deleted. Audio is never stored.
- The sensor readings I check in the watch settings travel with each question and are stored with it for 20 minutes.
- If you cannot do any step yourself — no terminal, no way to deploy, no way to run the minutely job — tell me plainly and tell me exactly what you need from me. Never pretend a step is done when it isn't.

---

A longer self-contained version of this prompt, which carries the full
Relay specification and works even without this repo, is in
[NO-API-SETUP-PROMPT-FULL-SPEC.md](NO-API-SETUP-PROMPT-FULL-SPEC.md).
