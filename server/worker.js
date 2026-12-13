// Hikori Relay — Cloudflare Worker.
// The mailbox for the Hikori watch app: the watch records audio,
// the phone posts it here, Whisper transcribes it on the Relay,
// the transcript is held in a queue for up to 20 minutes, and the
// user's own Muse (the poller) answers it. No audio is ever stored.
// Transcripts and replies are kept 20 minutes, then deleted.
// The free trial gives each device 5 asks, for life.
//
// Auth: Bearer master token (secret RELAY_TOKEN) on every route
// except the device routes, which use per-device tokens.
// Even /v1/health requires the token.
//
// Bindings (wrangler.toml): AI (Workers AI), DB (D1),
// secret RELAY_TOKEN (wrangler secret put RELAY_TOKEN).
//
// Audio format: the Zepp recorder does NOT write a standard .opus
// file. It writes its own framing — each frame is a 4-byte
// big-endian payload length, 4 bytes of flags, then the Opus
// payload (16 kHz mono, 20 ms frames). Whisper cannot read that
// framing, so the Relay wraps it into standard Ogg Opus in memory
// before calling Whisper (see zeppOpusToOggOpus). Input that
// already starts with "OggS" is a standard Ogg Opus file and passes
// through untouched. This mirrors DuDu, the working store recorder
// app on the same Zepp API, whose opus_convert.py does the same
// conversion (danielemarsico/amazfit_audio_recorder,
// dummy_server/opus_convert.py, MIT).
//
// Transcription: Cloudflare Workers AI,
// @cf/openai/whisper-large-v3-turbo, language 'en'. That model
// takes the audio as a base64 STRING, not an array of numbers —
// passing an array throws at once.
//
// Direct answering: when an ask carries a Muse API key, the Relay
// calls Muse (api.meta.ai/v1, model muse-spark-1.3) directly and
// answers in seconds. The key is used for that one call only and
// never stored. With no key, or when the direct call fails, the ask
// stays queued for the poller — a wrong key never loses an ask.
// Muse Spark is a reasoning model: it spends hidden reasoning
// tokens before the visible answer, so max_tokens is 4000 (a small
// ceiling starves the reasoning and the reply comes back empty)
// with reasoning_effort 'low'. Reply length is shaped by the
// system-prompt instruction, never by shrinking max_tokens.

const MAX_AUDIO_BYTES = 5 * 1024 * 1024 // 45 s of Opus is far below this
const MAX_REPLY_CHARS = 1000 // hard cap; short ~320 / standard ~800
const TRANSCRIPT_TTL_MS = 20 * 60 * 1000
const REPLY_TTL_MS = 20 * 60 * 1000
const DIRECT_CALL_TIMEOUT_MS = 25000 // provider call budget inside POST /v1/ask (Side Service waits 60 s)

// --- Direct LLM answering (0.2.0, 9 Dec 2026; Muse-only since
// 0.3.0, 11 Dec 2026) --------------------------------------------
// One provider: Muse (Meta Model API, OpenAI-compatible
// /chat/completions, Bearer key). Model defaults are current as of Dec 2026.
const MUSE_BASE = 'https://api.meta.ai/v1'
const MUSE_DEFAULT_MODEL = 'muse-spark-1.3'
const DEVICE_TRANSCRIBE_PER_DAY = 100 // per device per UTC day
const TRIAL_FREE_ASKS = 5 // free asks per device, for life

// A model name that is not a Muse model is ignored and the
// default is used instead — a stale name from another provider must
// never be sent to Muse (an earlier diagnosis showed the shared
// Model field carried one provider's model name to another, which
// rejected it). museModelOwner returns 'muse' for Muse
// model names, or null for anything else.
function museModelOwner(model) {
  const m = (model || '').trim().toLowerCase()
  if (!m) return null
  if (m === 'muse-spark-1.3' || m.startsWith('muse-')) return 'muse'
  return null
}

// Short, human-readable direct-call error for the watch, the
// settings Test connection, and D1. 'no-key' means direct was never
// attempted and the poller is the intended path — so it formats to
// '' (nothing to show). A real failure becomes 'Muse: <reason>',
// e.g. 'Muse: key rejected (401)'. Long raw reasons are capped so
// the watch label fits.
function formatDirectError(reason) {
  if (!reason || reason === 'no-key') return ''
  const name = 'Muse'
  if (reason === 'empty-reply') return name + ': empty reply'
  const m = String(reason).match(/HTTP (\d{3})/)
  if (m) {
    const code = m[1]
    const what = code === '401' ? 'key rejected'
      : code === '400' ? 'key or model rejected'
      : code === '404' ? 'model not found'
      : code === '429' ? 'rate limited'
      : code === '503' ? 'unavailable'
      : 'failed'
    return name + ': ' + what + ' (' + code + ')'
  }
  if (/timeout|timed out|aborted/i.test(String(reason))) return name + ': timed out'
  const raw = String(reason).trim()
  const short = raw.length > 40 ? raw.slice(0, 40).trim() + '…' : raw
  return name + ': ' + short
}

// The Hikori voice, in one prompt. It travels with every direct
// ask, whichever provider answers. Short plain text, no guessing
// names or places — the poller's rules, compressed.
// 0.3.3 (reply length): the length instruction is the only part
// that changes. Short is one or two sentences, under 320
// characters; Standard is a few sentences, under 800. Default
// Short. max_tokens stays 4000 for both (0.2.8 lesson).
function resolveReplyLength(v) {
  return String(v || '').trim() === 'standard' ? 'standard' : 'short'
}

function hikoriSystemPrompt(replyLength) {
  const lengthLine = resolveReplyLength(replyLength) === 'standard'
    ? 'Answer in short plain text, a few sentences at most, under 800 characters, no markdown. '
    : 'Answer in short plain text, one or two sentences, under 320 characters, no markdown. '
  return "You are Hikori, a wild and free long-distance hiker. " +
    lengthLine +
    'Be direct, warm and plain-spoken. Never guess a place, a name or a beer brand — if you do not know, say so. ' +
    'If the question is unclear, ask one short clarifying question instead of guessing. ' +
    'Never use the words love, hop, dude or man.'
}

// Plain-text the reply for the watch: strip citation markers
// ([1], [2]), markdown links and formatting, collapse
// whitespace, hard-cap at MAX_REPLY_CHARS at a word boundary.
function cleanReply(text) {
  let s = String(text || '')
  s = s.replace(/\[\d+\]/g, '')
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  s = s.replace(/[*_`#]+/g, '')
  s = s.replace(/\s+/g, ' ').trim()
  s = s.replace(/\s+([.,!?;:])/g, '$1') // no space before punctuation (citation removal can leave one)
  if (s.length > MAX_REPLY_CHARS) {
    s = s.slice(0, MAX_REPLY_CHARS)
    const cut = s.lastIndexOf(' ')
    if (cut > MAX_REPLY_CHARS - 100) s = s.slice(0, cut)
    s = s.trim()
  }
  return s
}

// 0.4.0 (ask context): the watch sends only checked sensor
// readings. Accept only the known numeric keys, drop everything
// else — a client must never be able to inject prompt text.
// Returns the sanitised object, or null when nothing usable
// was sent.
const CONTEXT_KEYS = ['heart_rate', 'steps', 'distance', 'calories', 'altitude', 'spo2']
function sanitizeContext(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const out = {}
  for (const k of CONTEXT_KEYS) {
    const v = raw[k]
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = Math.round(v)
  }
  return Object.keys(out).length ? out : null
}

// Same sentences as the Side Service's formatAskContext
// (phase0/app-side/index.js) — keep the two in step. Only keys
// actually present are stated; absent means not checked or no
// reading — never invented.
function formatAskContext(ctx, lat, lon) {
  const lines = []
  if (typeof lat === 'number' && Number.isFinite(lat) && typeof lon === 'number' && Number.isFinite(lon)) lines.push('The user is at latitude ' + lat + ', longitude ' + lon + '.')
  if (!ctx || typeof ctx !== 'object') return lines.join('\n')
  if (typeof ctx.heart_rate === 'number') lines.push('Their heart rate is ' + ctx.heart_rate + ' bpm (most recent reading).')
  if (typeof ctx.steps === 'number') lines.push('They have walked ' + ctx.steps + ' steps today.')
  if (typeof ctx.distance === 'number') lines.push('They have walked ' + ctx.distance + ' metres today.')
  if (typeof ctx.calories === 'number') lines.push('They have burned ' + ctx.calories + ' kcal today.')
  if (typeof ctx.altitude === 'number') lines.push('They are at ' + ctx.altitude + ' metres altitude.')
  if (typeof ctx.spo2 === 'number') lines.push('Their blood oxygen is ' + ctx.spo2 + '% (most recent reading).')
  return lines.join('\n')
}

async function callMuse(apiKey, model, transcript, context, replyLength) {
  const body = {
    model,
    messages: [
      { role: 'system', content: hikoriSystemPrompt(replyLength) + (context ? '\n' + context : '') },
      { role: 'user', content: transcript },
    ],
    temperature: 0.7,
    // 0.2.8: was max_tokens 300. Muse Spark is a reasoning model —
    // it spends the budget on hidden reasoning first, so 300 is
    // spent before any visible answer exists and the reply comes
    // back empty. 4000 leaves room to think AND answer; only
    // tokens actually generated are billed.
    max_tokens: 4000,
    // Keep the thinking short for a watch reply.
    reasoning_effort: 'low',
  }
  const res = await fetch(MUSE_BASE + '/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(DIRECT_CALL_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error('LLM provider HTTP ' + res.status)
  const data = await res.json()
  const text = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content
  return String(text || '').trim()
}

// Try to answer this ask directly with Muse.
// Returns { ok: true, reply, model, modelIgnored } on success, or
// { ok: false, reason, model, modelIgnored } when no direct answer
// should be attempted or the attempt failed (caller leaves the ask
// queued for the poller). reason is one of: 'no-key',
// 'empty-reply', or the error kind ('LLM provider HTTP 401', ...).
// model is the model name actually called (or that would have been
// called), so a 404 can be traced to the exact model string.
// modelIgnored is a non-Muse model name that was replaced by the
// default (code 26), or '' when nothing was ignored.
// Never throws, and never logs or returns the key — only the model
// and error kind.
async function tryDirectAnswer(apiKey, model, transcript, context, replyLength) {
  // Resolve the model: empty = Muse default. A model name that is
  // not a Muse model is ignored and the default is used instead —
  // a stale name from another provider must never be sent to Muse.
  let useModel = (model || '').trim() || MUSE_DEFAULT_MODEL
  let modelIgnored = ''
  if (useModel !== MUSE_DEFAULT_MODEL && !museModelOwner(useModel)) {
    modelIgnored = useModel
    useModel = MUSE_DEFAULT_MODEL
  }
  if (!apiKey) return { ok: false, reason: 'no-key', model: useModel, modelIgnored }
  try {
    const raw = await callMuse(apiKey, useModel, transcript, context, replyLength)
    const reply = cleanReply(raw)
    if (!reply) {
      console.log('direct answer empty')
      return { ok: false, reason: 'empty-reply', model: useModel, modelIgnored }
    }
    return { ok: true, reply, model: useModel, modelIgnored }
  } catch (e) {
    const msg = String(e && e.message ? e.message : e)
    console.log('direct answer failed', msg)
    return { ok: false, reason: msg, model: useModel, modelIgnored }
  }
}

// Store a direct reply with the same SQL as POST /v1/reply:
// upsert the reply row and mark the ask answered, so the watch
// poll and the poller's queued list both see it as done.
async function storeDirectReply(env, askId, reply) {
  const now = Date.now()
  await env.DB.prepare(
    'INSERT INTO replies (ask_id, reply, created_at) VALUES (?, ?, ?) ON CONFLICT(ask_id) DO UPDATE SET reply = excluded.reply, created_at = excluded.created_at',
  ).bind(askId, reply, now).run()
  await env.DB.prepare("UPDATE asks SET status = 'answered' WHERE ask_id = ?").bind(askId).run()
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

// Constant-time string compare (no crypto.subtle dependency).
function tokensEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const ea = new TextEncoder().encode(a)
  const eb = new TextEncoder().encode(b)
  let diff = ea.length ^ eb.length
  const n = Math.max(ea.length, eb.length)
  for (let i = 0; i < n; i++) diff |= (ea[i] || 0) ^ (eb[i] || 0)
  return diff === 0
}

function authed(request, env) {
  const h = request.headers.get('Authorization') || ''
  if (!h.startsWith('Bearer ')) return false
  return tokensEqual(h.slice(7), env.RELAY_TOKEN || '')
}

// --- ZeppOS Opus -> standard Ogg Opus -------------------------------
// Pure JS, no dependencies (Workers have no Buffer/ffmpeg).
// Mirrors DuDu's opus_convert.py (MIT): same framing, same OpusHead
// (1 ch, pre-skip 312, 16 kHz), same 20 ms / 320-sample frames,
// same Ogg CRC32 (poly 0x04C11DB7). Exported for test-local.mjs.

export function isOggOpus(u8) {
  return u8.length >= 4 && u8[0] === 0x4f && u8[1] === 0x67 && u8[2] === 0x67 && u8[3] === 0x53 // 'OggS'
}

export function parseZeppOpus(u8) {
  const frames = []
  let offset = 0
  while (offset + 8 <= u8.length) {
    const len = (u8[offset] << 24) | (u8[offset + 1] << 16) | (u8[offset + 2] << 8) | u8[offset + 3]
    offset += 8 // skip length (4) + flags (4)
    if (len <= 0 || offset + len > u8.length) break
    frames.push(u8.slice(offset, offset + len))
    offset += len
  }
  return frames
}

let _oggCrcTable = null
function oggCrcTable() {
  if (_oggCrcTable) return _oggCrcTable
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let val = i << 24
    for (let j = 0; j < 8; j++) {
      val = (val & 0x80000000) ? (((val << 1) ^ 0x04c11db7) >>> 0) : ((val << 1) >>> 0)
    }
    table[i] = val >>> 0
  }
  _oggCrcTable = table
  return table
}

function oggCrc(data) {
  const table = oggCrcTable()
  let crc = 0
  for (let i = 0; i < data.length; i++) {
    crc = (((crc << 8) ^ table[((crc >> 24) & 0xff) ^ data[i]]) >>> 0)
  }
  return crc >>> 0
}

function lacingForPackets(sizes) {
  const seg = []
  for (let size of sizes) {
    while (size >= 255) { seg.push(255); size -= 255 }
    seg.push(size)
  }
  return seg
}

function oggPage(headerType, granule, serial, seq, packets) {
  // packets: array of Uint8Array; one Ogg page holding them all.
  const segTable = lacingForPackets(packets.map((p) => p.length))
  let payloadLen = 0
  for (const p of packets) payloadLen += p.length
  const header = new Uint8Array(27)
  const dv = new DataView(header.buffer)
  header.set([0x4f, 0x67, 0x67, 0x53], 0) // 'OggS'
  header[4] = 0 // version
  header[5] = headerType
  dv.setBigUint64(6, BigInt(granule), true)
  dv.setUint32(14, serial, true)
  dv.setUint32(18, seq, true)
  dv.setUint32(22, 0, true) // CRC placeholder
  header[26] = segTable.length
  const pageNoCrc = new Uint8Array(27 + segTable.length + payloadLen)
  pageNoCrc.set(header, 0)
  pageNoCrc.set(segTable, 27)
  let off = 27 + segTable.length
  for (const p of packets) { pageNoCrc.set(p, off); off += p.length }
  dv.setUint32(22, oggCrc(pageNoCrc), true)
  const page = new Uint8Array(27 + segTable.length + payloadLen)
  page.set(header, 0)
  page.set(segTable, 27)
  off = 27 + segTable.length
  for (const p of packets) { page.set(p, off); off += p.length }
  return page
}

function opusHeadPacket() {
  const b = new Uint8Array(19)
  const dv = new DataView(b.buffer)
  b.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 0) // 'OpusHead'
  b[8] = 1 // version
  b[9] = 1 // channels
  dv.setUint16(10, 312, true) // pre-skip
  dv.setUint32(12, 16000, true) // input sample rate
  dv.setInt16(16, 0, true) // output gain
  b[18] = 0 // channel mapping family
  return b
}

function opusTagsPacket() {
  const vendor = new TextEncoder().encode('Hikori Relay')
  const b = new Uint8Array(8 + 4 + vendor.length + 4)
  const dv = new DataView(b.buffer)
  b.set([0x4f, 0x70, 0x75, 0x73, 0x54, 0x61, 0x67, 0x73], 0) // 'OpusTags'
  dv.setUint32(8, vendor.length, true)
  b.set(vendor, 12)
  dv.setUint32(12 + vendor.length, 0, true) // comment count
  return b
}

export function zeppOpusToOggOpus(u8) {
  const frames = parseZeppOpus(u8)
  if (frames.length === 0) return null
  const serial = 0x48696b6f // 'Hiko'
  const pages = []
  let seq = 0
  pages.push(oggPage(0x02, 0, serial, seq++, [opusHeadPacket()])) // BOS
  pages.push(oggPage(0x00, 0, serial, seq++, [opusTagsPacket()]))
  // Audio pages: pack frames until ~3000 bytes, then flush.
  // Granule positions are in 48 kHz samples (RFC 7845) even
  // though the audio itself is 16 kHz: one 20 ms frame is 960
  // samples at 48 kHz, and the 312-sample pre-skip is 936 at
  // 48 kHz. Counting in 16 kHz units (320/frame) understates
  // the duration by 3x, so players/Whisper truncate the tail
  // of every question. The OpusHead fields are untouched:
  // pre-skip 312 and input rate 16000 there describe the
  // encoder, not the granule clock.
  // Pages hold at most 255 lacing segments (one byte counts
  // them): more than that wraps the count and corrupts the
  // page CRC, losing frames. A frame over 255 bytes takes
  // several segments (see segsFor), so the cap is counted in
  // segments, not frames.
  const SAMPLES_PER_FRAME = 960 // 20 ms at 48 kHz
  const PRE_SKIP = 936 // 312 samples at 16 kHz, in 48 kHz units
  const segsFor = (len) => Math.floor(len / 255) + 1
  let granule = PRE_SKIP
  let pageFrames = []
  let pageBytes = 0
  let pageSegs = 0
  const flush = (isLast) => {
    if (pageFrames.length === 0) return
    pages.push(oggPage(isLast ? 0x04 : 0x00, granule, serial, seq++, pageFrames))
    pageFrames = []
    pageBytes = 0
    pageSegs = 0
  }
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i]
    if (pageFrames.length > 0 && (pageSegs + segsFor(frame.length) > 255 || pageBytes + frame.length > 3000)) flush(false)
    pageFrames.push(frame)
    pageBytes += frame.length
    pageSegs += segsFor(frame.length)
    granule += SAMPLES_PER_FRAME
    if (i === frames.length - 1) flush(true)
  }
  let total = 0
  for (const p of pages) total += p.length
  const out = new Uint8Array(total)
  let off = 0
  for (const p of pages) { out.set(p, off); off += p.length }
  return out
}

// Uint8Array -> base64 string, chunked so btoa never sees a huge
// argument. Used for the large-Whisper call (0.2.10), which takes
// audio as a base64 string.
function uint8ToBase64(u8) {
  let binary = ''
  const CHUNK = 8192
  for (let i = 0; i < u8.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK))
  }
  return btoa(binary)
}

// Normalise any uploaded audio to something Whisper can read:
// standard Ogg Opus passes through; ZeppOS framing is wrapped;
// anything else is rejected with a clear error instead of a
// silent Whisper failure. Returns a Uint8Array, or null.
export function normaliseAudioForWhisper(u8) {
  if (isOggOpus(u8)) return u8
  const ogg = zeppOpusToOggOpus(u8)
  return ogg // null when the bytes are neither format
}

// Opportunistic retention cleanup. Runs on every request; also
// wired to the scheduled handler for the hourly cron trigger.
async function cleanup(env) {
  try {
    const now = Date.now()
    await env.DB.prepare('DELETE FROM asks WHERE created_at < ?')
      .bind(now - TRANSCRIPT_TTL_MS).run()
    await env.DB.prepare('DELETE FROM replies WHERE created_at < ?')
      .bind(now - REPLY_TTL_MS).run()
  } catch (e) {
    console.log('cleanup failed', e)
  }
}

async function handleHealth(env) {
  await cleanup(env)
  return json({ ok: true, service: 'hikori-relay', version: '1.0.0', time: new Date().toISOString() })
}

// Whisper transcription, shared by POST /v1/ask (master-token path) and
// POST /v1/transcribe (device path, 0.3.0). Audio is never written
// anywhere — it is transcribed from this in-memory buffer only.
// The watch sends ZeppOS-framed Opus; wrap it into standard Ogg
// Opus first (or pass real Ogg through). Anything else is not a
// recording we can transcribe — say so plainly, with a 400,
// instead of letting Whisper fail silently.
// Returns { ok: true, transcript } or { ok: false, status, error }.
async function transcribeAudio(env, buf) {
  const whisperAudio = normaliseAudioForWhisper(new Uint8Array(buf))
  if (!whisperAudio) {
    return { ok: false, status: 400, error: 'Audio is not a recognisable Opus recording (expected Ogg Opus or ZeppOS recorder framing).' }
  }
  try {
    if (!env.AI || typeof env.AI.run !== 'function') {
      return { ok: false, status: 503, error: 'Transcription (Workers AI) is not bound on this deployment.' }
    }
    // 0.2.10: large-v3-turbo takes audio as a base64 STRING, not
    // an array of numbers (the small model took an array). Passing
    // an array throws at once — that was the 07:10 live 502.
    const audioB64 = uint8ToBase64(whisperAudio)
    const out = await env.AI.run('@cf/openai/whisper-large-v3-turbo', {
      audio: audioB64,
      language: 'en',
    })
    const transcript = String((out && (out.text || (out.result && out.result.text))) || '').trim()
    if (!transcript) return { ok: false, status: 502, error: 'Transcription came back empty.' }
    return { ok: true, transcript }
  } catch (e) {
    console.log('whisper failed', e)
    return { ok: false, status: 502, error: 'Transcription failed.' }
  }
}

async function handleAsk(request, env) {
  const contentType = request.headers.get('Content-Type') || ''
  let askId = ''
  let seconds = 0
  let lat = null
  let lon = null
  let tz = ''
  let nowStr = ''
  let audioBuf = null
  // Direct-answer key from the phone settings page. The key is used
  // for one Muse call below and never stored — D1 keeps only
  // askId/transcript. (0.3.0: Muse-only — no provider is sent or
  // read any more.)
  let llmApiKey = ''
  let llmModel = ''
  // 0.3.3 (reply length): 'short' (about 320 chars) or 'standard'
  // (up to about 800). Default Short. Stored on the ask row so the
  // poller can honour it too — the direct answer is not the only
  // path that needs to know.
  let replyLength = 'short'
  // 0.4.0 (ask context): the checked sensor readings, sanitised.
  let askContext = null

  if (contentType.includes('application/json')) {
    // JSON ask: { askId, audioBase64, seconds, lat, lon, tz,
    // llmApiKey, llmModel, replyLength, context }.
    // This is what the Side Service sends — it cannot build a
    // multipart body with binary, but it can send a JSON string.
    let body
    try {
      body = await request.json()
    } catch (e) {
      return json({ ok: false, error: 'Expected a JSON body.' }, 400)
    }
    askId = String(body.askId || '').trim()
    seconds = parseInt(String(body.seconds || '0'), 10)
    lat = body.lat != null ? parseFloat(String(body.lat)) : null
    lon = body.lon != null ? parseFloat(String(body.lon)) : null
    tz = String(body.tz || '')
    nowStr = String(body.now || '')
    llmApiKey = String(body.llmApiKey || '').trim()
    llmModel = String(body.llmModel || '').trim()
    replyLength = resolveReplyLength(body.replyLength)
    askContext = sanitizeContext(body.context)
    const b64 = String(body.audioBase64 || '')
    if (!b64) return json({ ok: false, error: 'audioBase64 is required.' }, 400)
    try {
      audioBuf = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer
    } catch (e) {
      return json({ ok: false, error: 'audioBase64 is not valid base64.' }, 400)
    }
  } else {
    // Multipart ask: audio file + fields (curl / direct clients).
    let form
    try {
      form = await request.formData()
    } catch (e) {
      return json({ ok: false, error: 'Expected multipart/form-data with an audio file, or a JSON body with audioBase64.' }, 400)
    }
    askId = String(form.get('askId') || '').trim()
    const audio = form.get('audio')
    if (!audio || typeof audio.arrayBuffer !== 'function') {
      return json({ ok: false, error: 'audio file is required.' }, 400)
    }
    seconds = parseInt(String(form.get('seconds') || '0'), 10)
    lat = form.get('lat') ? parseFloat(String(form.get('lat'))) : null
    lon = form.get('lon') ? parseFloat(String(form.get('lon'))) : null
    tz = String(form.get('tz') || '')
    nowStr = String(form.get('now') || '')
    llmApiKey = String(form.get('llmApiKey') || '').trim()
    llmModel = String(form.get('llmModel') || '').trim()
    replyLength = resolveReplyLength(form.get('replyLength'))
    try { askContext = sanitizeContext(JSON.parse(String(form.get('context') || 'null'))) } catch (e) { askContext = null }
    audioBuf = await audio.arrayBuffer()
  }

  if (!askId) return json({ ok: false, error: 'askId is required.' }, 400)
  if (seconds > 60) return json({ ok: false, error: 'Ask too long (max 60 s).' }, 400)
  const buf = audioBuf
  if (!buf || buf.byteLength === 0) return json({ ok: false, error: 'Empty audio file.' }, 400)
  if (buf.byteLength > MAX_AUDIO_BYTES) {
    return json({ ok: false, error: 'Audio file too large.' }, 400)
  }

  // Idempotency (proper audit, 8 Dec 2026): asks.ask_id is UNIQUE,
  // so a retried upload (the Side Service retries once when the
  // first response is lost) would violate the constraint and return
  // 500 — even though the ask was already queued and the poller
  // would answer it. The Side Service would then mark it FAILED
  // and never poll, so the answer never reached the watch. If this
  // askId already exists, return its stored record instead of
  // transcribing again.
  const existing = await env.DB.prepare(
    'SELECT ask_id, transcript, status FROM asks WHERE ask_id = ?',
  ).bind(askId).first()
  if (existing) {
    return json({ ok: true, askId, status: existing.status, transcript: existing.transcript })
  }

  const transcribed = await transcribeAudio(env, buf)
  if (!transcribed.ok) return json({ ok: false, error: transcribed.error }, transcribed.status)
  const transcript = transcribed.transcript

  const now = Date.now()
  // 0.3.3: make sure the reply_length column exists before the
  // INSERT below (same lazy-ALTER pattern as device_id — the
  // column is added in ensureDeviceTables, which the master-token
  // ask route did not call until now).
  await ensureDeviceTables(env)
  // Keyed-ask race (audit fix): the ask used to be inserted as
  // 'queued' BEFORE the direct call (up to 25 s), so the poller
  // could pick it up from GET /v1/ask and answer it while the
  // direct call was still running — two answers, two Muse
  // calls. It is inserted as 'answering' instead, which the
  // poller never lists, and only marked 'queued' if the direct
  // call fails (below). A worker that dies mid-call leaves it
  // 'answering'; handleListAsks re-queues those after 60 s.
  // A simultaneous upload of the same askId loses the UNIQUE
  // race below and gets the stored row back, not a 500.
  try {
    await env.DB.prepare(
      'INSERT INTO asks (ask_id, transcript, lat, lon, seconds, tz, status, reply_length, context, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(askId, transcript, lat, lon, Number.isFinite(seconds) ? seconds : 0, tz, 'answering', replyLength, askContext ? JSON.stringify(askContext) : null, now).run()
  } catch (e) {
    const winner = await env.DB.prepare(
      'SELECT ask_id, transcript, status FROM asks WHERE ask_id = ?',
    ).bind(askId).first()
    if (winner) {
      return json({ ok: true, askId, status: winner.status, transcript: winner.transcript })
    }
    throw e
  }

  // Direct answer (0.2.0): if the ask carries a Muse key, answer
  // it now instead of leaving it for the poller. On any failure the
  // ask stays queued, so the poller answers it — a wrong key never
  // loses an ask. The ask is already stored as queued above, so
  // even a crash mid-call leaves it for the poller.
  // 0.2.11: time context — the phone sends its local time (now)
  // and UTC offset (tz). Without it the model asked the user what
  // timezone he was in. The poller path uses the stored tz +
  // created_at instead (see its instructions).
  // 0.4.0: the checked sensor readings join the time context as
  // plain sentences, so the direct answer has the same facts as
  // the poller.
  const timeContext = (nowStr || tz)
    ? 'The user is asking at local time ' + (nowStr || 'unknown') + ' (' + (tz || 'unknown timezone') + '). Use this for any question about the time, date or day — never ask what timezone they are in.'
    : ''
  const context = [timeContext, formatAskContext(askContext, lat, lon)].filter(Boolean).join('\n')
  const direct = await tryDirectAnswer(llmApiKey, llmModel, transcript, context, replyLength)
  // Diagnostic (0.2.1, format 0.2.7): record what the watch sent
  // and why the direct call did or did not fire, so a failing
  // direct path can be read from D1 instead of guessed at. Only the
  // provider name and the error kind are stored — never the key.
  // The error is the short display string ('Muse: key rejected
  // (401)'), or '' when direct was never attempted ('no-key' /
  // 'unknown-provider' mean the poller is the intended path, not a
  // failure). Best-effort: a failure here must never break the ask.
  const directError = direct.ok ? '' : (formatDirectError(direct.reason) || '')
  const directAttempted = !!llmApiKey
  const directModel = direct.model || ''
  const modelIgnored = direct.modelIgnored || ''
  try {
    await env.DB.prepare(
      'UPDATE asks SET provider = ?, direct_error = ?, direct_model = ? WHERE ask_id = ?',
    ).bind('muse', directError, directModel, askId).run()
  } catch (e) {
    console.log('direct diagnostic write failed', String(e && e.message ? e.message : e))
  }
  if (direct.ok) {
    await storeDirectReply(env, askId, direct.reply)
    return json({ ok: true, askId, status: 'answered', transcript, reply: direct.reply, direct: { attempted: true, provider: 'muse', model: directModel, modelIgnored: modelIgnored || null, error: null } })
  }

  // Direct call failed (or no key): hand the ask to the poller.
  // Only now does it become 'queued' — see the insert above.
  await env.DB.prepare(
    "UPDATE asks SET status = 'queued' WHERE ask_id = ? AND status = 'answering'",
  ).bind(askId).run()

  // The audio buffer goes out of scope here. It was never stored.
  return json({ ok: true, askId, status: 'queued', transcript, direct: { attempted: directAttempted, provider: 'muse', model: directModel, modelIgnored: modelIgnored || null, error: directError || null } })
}

async function handleListAsks(request, env) {
  const url = new URL(request.url)
  const status = url.searchParams.get('status') || 'queued'
  const limit = Math.min(parseInt(url.searchParams.get('limit') || '20', 10) || 20, 50)
  // Re-queue asks whose worker died mid-direct-call (see
  // handleAsk): 'answering' for over 60 s means the direct call
  // (25 s budget) is long gone, so the poller may have it.
  // Best-effort — a failure here must never break the list.
  try {
    await env.DB.prepare(
      "UPDATE asks SET status = 'queued' WHERE status = 'answering' AND created_at < ?",
    ).bind(Date.now() - 60000).run()
  } catch (e) { /* listing continues without the re-queue */ }
  const rows = await env.DB.prepare(
    'SELECT ask_id, transcript, lat, lon, seconds, tz, status, reply_length, context, created_at FROM asks WHERE status = ? ORDER BY created_at ASC LIMIT ?',
  ).bind(status, limit).all()
  // 0.4.0: the stored context is a JSON string — hand the poller
  // the object, so it can use the readings as facts.
  const asks = (rows.results || []).map((row) => {
    let ctx = null
    try { ctx = row.context ? JSON.parse(row.context) : null } catch (e) { ctx = null }
    return { ...row, context: ctx }
  })
  return json({ ok: true, asks })
}

async function handleGetReply(request, env) {
  const url = new URL(request.url)
  const askId = url.searchParams.get('askId') || ''
  if (!askId) return json({ ok: false, error: 'askId is required.' }, 400)
  // 0.3.1: a device token may read the reply to a trial ask that
  // belongs to its own device — and nothing else. The master token
  // still reads everything. Non-trial asks have no device_id, so
  // no device token can ever read them.
  const master = authed(request, env)
  let ownDeviceId = ''
  if (!master) {
    const token = bearerToken(request)
    if (!token) return json({ ok: false, error: 'Unauthorized — Bearer token required.' }, 401)
    await ensureDeviceTables(env)
    const tok = await env.DB.prepare(
      'SELECT device_id FROM device_tokens WHERE token = ?',
    ).bind(token).first()
    if (!tok) return json({ ok: false, error: 'Unknown device token.' }, 401)
    ownDeviceId = tok.device_id || ''
  }
  const ask = await env.DB.prepare(
    'SELECT ask_id, transcript, status, created_at, provider, direct_error, direct_model, device_id FROM asks WHERE ask_id = ?',
  ).bind(askId).first()
  if (!ask) return json({ ok: false, error: 'Unknown askId.' }, 404)
  if (!master && ask.device_id !== ownDeviceId) return json({ ok: false, error: 'Unknown askId.' }, 404)
  const reply = await env.DB.prepare(
    'SELECT reply, created_at FROM replies WHERE ask_id = ?',
  ).bind(askId).first()
  // Direct diagnostic for the watch (code 26): when the direct
  // call failed and the poller answered, the watch shows the error
  // instead of pretending nothing happened. error is null when
  // direct succeeded or was never attempted.
  const direct = { provider: ask.provider || '', model: ask.direct_model || '', error: ask.direct_error || null }
  if (!reply) return json({ ok: true, askId, status: ask.status || 'queued', reply: null, direct })
  // 0.3.2: return the transcript too, so the phone can pass what
  // was asked to the watch for the History detail page. It was
  // already selected above and just never sent.
  return json({ ok: true, askId, status: 'answered', reply: reply.reply, answeredAt: reply.created_at, direct, transcript: ask.transcript || '' })
}

// Test the direct Muse call without storing an ask (code 26).
// Used by the settings page "Test connection" button: it sends the
// current Muse key/model and reports the real outcome, so a
// rejected key reads as 'Muse: key rejected (401)' instead of
// silence. No ask is created, nothing is queued, the key is used
// for this one call only and never stored.
async function handleTestDirect(request, env) {
  let body
  try {
    body = await request.json()
  } catch (e) {
    return json({ ok: false, error: 'Expected a JSON body.' }, 400)
  }
  const llmApiKey = String(body.llmApiKey || '').trim()
  const llmModel = String(body.llmModel || '').trim()
  const direct = await tryDirectAnswer(llmApiKey, llmModel, 'Reply with the single word Hello.', '')
  if (direct.ok) {
    return json({ ok: true, provider: 'muse', model: direct.model, modelIgnored: direct.modelIgnored || null, reply: direct.reply, error: null })
  }
  let err = formatDirectError(direct.reason)
  if (!err) {
    err = direct.reason === 'no-key'
      ? 'No Muse API key entered.'
      : direct.reason
  }
  return json({ ok: false, provider: 'muse', model: direct.model, modelIgnored: direct.modelIgnored || null, error: err })
}

// --- Device transcription (0.3.0) ----------------------------------
// For people without the master token: no ask stored, no
// poller. The phone mints one token per device (POST
// /v1/device-token), then transcribes with it (POST /v1/transcribe)
// — rate-limited to DEVICE_TRANSCRIBE_PER_DAY transcriptions per
// device per UTC day. The Relay never sees the user's Muse key;
// the phone calls Muse directly with it after transcription.
// Tables are created lazily (CREATE TABLE IF NOT EXISTS) so no
// wrangler migration step is needed to deploy this.
async function ensureDeviceTables(env) {
  // Fresh-D1 fix (11 Dec 2026): the live Relay's asks/replies/
  // saved tables were created once at setup and never appeared in
  // the worker code, so on a truly fresh D1 every ask path died
  // on "no such table: asks" while health and device-token minting
  // still worked. Create them here, with the exact column
  // definitions from server/schema.sql, so the worker is
  // self-contained on a fresh D1 (same as the fork). CREATE TABLE
  // IF NOT EXISTS only — no-op on the existing D1, no data touched.
  // device_id / reply_length / context are NOT in schema.sql's
  // CREATE TABLE; they are added by the lazy ALTERs below, exactly
  // as before.
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS asks (id INTEGER PRIMARY KEY AUTOINCREMENT, ask_id TEXT UNIQUE NOT NULL, transcript TEXT NOT NULL, lat REAL, lon REAL, seconds INTEGER DEFAULT 0, tz TEXT DEFAULT \'\', status TEXT NOT NULL DEFAULT \'queued\', provider TEXT NOT NULL DEFAULT \'\', direct_error TEXT NOT NULL DEFAULT \'\', direct_model TEXT NOT NULL DEFAULT \'\', created_at INTEGER NOT NULL)',
  ).run()
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS replies (id INTEGER PRIMARY KEY AUTOINCREMENT, ask_id TEXT UNIQUE NOT NULL, reply TEXT NOT NULL, created_at INTEGER NOT NULL)',
  ).run()
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS saved (id INTEGER PRIMARY KEY AUTOINCREMENT, ask_id TEXT NOT NULL, transcript TEXT NOT NULL, reply TEXT NOT NULL DEFAULT \'\', note TEXT NOT NULL DEFAULT \'\', created_at INTEGER NOT NULL)',
  ).run()
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS device_tokens (token TEXT PRIMARY KEY, device_id TEXT UNIQUE NOT NULL, created_at INTEGER NOT NULL)',
  ).run()
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS transcribe_usage (token TEXT NOT NULL, day TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (token, day))',
  ).run()
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS trial_usage (device_id TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0)',
  ).run()
  // Trial asks are stored in the asks table with the owning
  // device_id, so GET /v1/reply can check ownership. The column
  // is added lazily; the ALTER throws once it exists, so it is
  // caught and ignored.
  try {
    await env.DB.prepare('ALTER TABLE asks ADD COLUMN device_id TEXT').run()
  } catch (e) { /* already exists */ }
  // 0.3.3 (reply length): same lazy pattern — 'short' or
  // 'standard', so the direct answer and the poller both honour
  // the length the phone asked for.
  try {
    await env.DB.prepare('ALTER TABLE asks ADD COLUMN reply_length TEXT').run()
  } catch (e) { /* already exists */ }
  // 0.4.0 (ask context): same lazy pattern — the checked sensor
  // readings as a JSON string, so the direct answer and the
  // poller both see them.
  try {
    await env.DB.prepare('ALTER TABLE asks ADD COLUMN context TEXT').run()
  } catch (e) { /* already exists */ }
}

function bearerToken(request) {
  const h = request.headers.get('Authorization') || ''
  const m = h.match(/^Bearer\s+(.+)$/i)
  return m ? m[1].trim() : ''
}

async function handleDeviceToken(request, env) {
  let body
  try {
    body = await request.json()
  } catch (e) {
    return json({ ok: false, error: 'Expected a JSON body.' }, 400)
  }
  const deviceId = String(body.deviceId || '').trim()
  if (!deviceId || deviceId.length > 64 || !/^[A-Za-z0-9_-]+$/.test(deviceId)) {
    return json({ ok: false, error: 'deviceId is required (letters, digits, - and _ only, max 64 chars).' }, 400)
  }
  await ensureDeviceTables(env)
  // One token per device, minted once: the same deviceId always gets
  // its same token back, so a phone that reinstalls the app does not
  // mint a new token every time. (A caller can mint tokens for many
  // deviceIds — each one is still capped at 100 transcriptions a
  // day, so abuse scales only with minting effort, not for free.)
  const existing = await env.DB.prepare(
    'SELECT token FROM device_tokens WHERE device_id = ?',
  ).bind(deviceId).first()
  if (existing && existing.token) return json({ ok: true, token: existing.token })
  const token = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '')
  await env.DB.prepare(
    'INSERT INTO device_tokens (token, device_id, created_at) VALUES (?, ?, ?)',
  ).bind(token, deviceId, Date.now()).run()
  return json({ ok: true, token })
}

async function handleTranscribe(request, env) {
  let body
  try {
    body = await request.json()
  } catch (e) {
    return json({ ok: false, error: 'Expected a JSON body.' }, 400)
  }
  const deviceId = String(body.deviceId || '').trim()
  const token = bearerToken(request)
  if (!token || !deviceId) return json({ ok: false, error: 'Device token required.' }, 401)
  await ensureDeviceTables(env)
  const row = await env.DB.prepare(
    'SELECT token FROM device_tokens WHERE token = ? AND device_id = ?',
  ).bind(token, deviceId).first()
  if (!row) return json({ ok: false, error: 'Unknown device token.' }, 401)
  // Rate limit: 100 transcriptions per device per UTC day.
  const day = new Date().toISOString().slice(0, 10)
  const usage = await env.DB.prepare(
    'SELECT count FROM transcribe_usage WHERE token = ? AND day = ?',
  ).bind(token, day).first()
  const used = usage ? Number(usage.count) || 0 : 0
  if (used >= DEVICE_TRANSCRIBE_PER_DAY) {
    return json({ ok: false, error: 'Daily transcription limit reached (100 a day). Try again tomorrow.' }, 429)
  }
  const b64 = String(body.audioBase64 || '')
  if (!b64) return json({ ok: false, error: 'audioBase64 is required.' }, 400)
  let audioBuf
  try {
    audioBuf = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer
  } catch (e) {
    return json({ ok: false, error: 'audioBase64 is not valid base64.' }, 400)
  }
  if (!audioBuf || audioBuf.byteLength === 0) return json({ ok: false, error: 'Empty audio file.' }, 400)
  if (audioBuf.byteLength > MAX_AUDIO_BYTES) {
    return json({ ok: false, error: 'Audio file too large.' }, 400)
  }
  const transcribed = await transcribeAudio(env, audioBuf)
  if (!transcribed.ok) return json({ ok: false, error: transcribed.error }, transcribed.status)
  await env.DB.prepare(
    'INSERT INTO transcribe_usage (token, day, count) VALUES (?, ?, 1) ON CONFLICT(token, day) DO UPDATE SET count = count + 1',
  ).bind(token, day).run()
  return json({ ok: true, transcript: transcribed.transcript })
}

// --- Atomic trial accounting (audit fix, Dec 2026) -----------------
// The 5-per-device trial limit used to be check-then-act: SELECT
// the count, call Whisper/Muse, then increment. Two concurrent
// asks from one device both read the same count and both got
// through. reserveTrialAsk below is one conditional statement —
// it only increments while count < 5, so D1 applies it
// atomically and a racing request sees changes == 0 instead of
// a stale count. Reserve BEFORE any upstream call (Whisper/Muse)
// and refund only on a verified upstream failure (transcription
// error, Muse error, missing key). Validation failures (400s)
// happen before the reservation and never consume anything.
async function readTrialCount(env, deviceId) {
  const row = await env.DB.prepare(
    'SELECT count FROM trial_usage WHERE device_id = ?',
  ).bind(deviceId).first()
  return row ? Number(row.count) || 0 : 0
}

async function reserveTrialAsk(env, deviceId, usedBefore) {
  const res = await env.DB.prepare(
    'INSERT INTO trial_usage (device_id, count) VALUES (?, 1) ON CONFLICT(device_id) DO UPDATE SET count = count + 1 WHERE trial_usage.count < ?',
  ).bind(deviceId, TRIAL_FREE_ASKS).run()
  // D1 reports rows changed in meta.changes: 1 when the slot was
  // taken, 0 when the device is already at the limit.
  if (res.meta && typeof res.meta.changes === 'number') return res.meta.changes > 0
  // Fallback when the driver does not report changes (some test
  // doubles): the count only grows when this statement took the
  // slot, so compare against the pre-reservation count the caller
  // already read. Exact whenever requests are serialised, which
  // is the world a test double lives in; on real D1 the branch
  // above always answers.
  const after = await readTrialCount(env, deviceId)
  return after > usedBefore
}

async function refundTrialAsk(env, deviceId) {
  try {
    await env.DB.prepare(
      'UPDATE trial_usage SET count = count - 1 WHERE device_id = ? AND count > 0',
    ).bind(deviceId).run()
  } catch (e) {
    // Best-effort: the caller is already returning an upstream
    // failure, which must not turn into a second error.
    console.log('trial refund failed', String(e && e.message ? e.message : e))
  }
}

// Free trial (0.3.1): a device with no Muse key can ask up to
// TRIAL_FREE_ASKS times, answered by the poller. The Relay
// enforces the limit — the phone never counts. The ask is stored
// in the asks table with provider 'trial' and the owning
// device_id, so the poller picks it up exactly like any other ask
// and the phone polls GET /v1/reply with its device token.
// Audio is transcribed first and the count is only incremented
// when the ask is stored, so a failed transcription never eats
// a free ask.
async function handleTrialAsk(request, env) {
  let body
  try {
    body = await request.json()
  } catch (e) {
    return json({ ok: false, error: 'Expected a JSON body.' }, 400)
  }
  const deviceId = String(body.deviceId || '').trim()
  const token = bearerToken(request)
  if (!token || !deviceId) return json({ ok: false, error: 'Device token required.' }, 401)
  await ensureDeviceTables(env)
  const row = await env.DB.prepare(
    'SELECT token FROM device_tokens WHERE token = ? AND device_id = ?',
  ).bind(token, deviceId).first()
  if (!row) return json({ ok: false, error: 'Unknown device token.' }, 401)
  // Validate everything that can fail with a 400 BEFORE reserving
  // a free ask: a bad upload must never consume one.
  const askId = String(body.askId || '').trim()
  if (!askId) return json({ ok: false, error: 'askId is required.' }, 400)
  const seconds = parseInt(String(body.seconds || '0'), 10)
  if (seconds > 60) return json({ ok: false, error: 'Ask too long (max 60 s).' }, 400)
  const b64 = String(body.audioBase64 || '')
  if (!b64) return json({ ok: false, error: 'audioBase64 is required.' }, 400)
  let audioBuf
  try {
    audioBuf = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer
  } catch (e) {
    return json({ ok: false, error: 'audioBase64 is not valid base64.' }, 400)
  }
  if (!audioBuf || audioBuf.byteLength === 0) return json({ ok: false, error: 'Empty audio file.' }, 400)
  if (audioBuf.byteLength > MAX_AUDIO_BYTES) {
    return json({ ok: false, error: 'Audio file too large.' }, 400)
  }
  const used = await readTrialCount(env, deviceId)
  if (used >= TRIAL_FREE_ASKS) {
    return json({ ok: false, error: 'Free trial used up.', trialRemaining: 0 }, 429)
  }
  // Idempotency, scoped to (device_id, ask_id): a retried upload
  // (the Side Service retries once when the first response is
  // lost) returns the stored record instead of inserting a
  // duplicate askId or eating a second free ask. The old lookup
  // bound ask_id alone, so another device reusing an askId got
  // the first device's record for free; that device now treats
  // it as a fresh ask (its own quota, its own row) and the
  // asks.ask_id UNIQUE constraint is the backstop (see below).
  const existing = await env.DB.prepare(
    'SELECT ask_id, transcript, status FROM asks WHERE ask_id = ? AND device_id = ?',
  ).bind(askId, deviceId).first()
  if (existing) {
    return json({ ok: true, askId, status: existing.status, trialRemaining: TRIAL_FREE_ASKS - used })
  }
  // Atomic reservation (audit fix): the slot is taken in one
  // conditional statement BEFORE Whisper runs, so concurrent
  // asks from this device cannot all read the same count and
  // all get through. Only a verified upstream failure refunds.
  if (!await reserveTrialAsk(env, deviceId, used)) {
    return json({ ok: false, error: 'Free trial used up.', trialRemaining: 0 }, 429)
  }
  const transcribed = await transcribeAudio(env, audioBuf)
  if (!transcribed.ok) {
    await refundTrialAsk(env, deviceId)
    return json({ ok: false, error: transcribed.error }, transcribed.status)
  }
  const tz = String(body.tz || '')
  // 0.3.3 (reply length): stored on the ask row so the poller
  // honours it, same as the master-token path.
  const replyLength = resolveReplyLength(body.replyLength)
  // 0.4.0 (ask context): stored on the ask row like the
  // master-token path, so the poller sees it too.
  const askContext = sanitizeContext(body.context)
  const now = Date.now()
  try {
    await env.DB.prepare(
      'INSERT INTO asks (ask_id, transcript, lat, lon, seconds, tz, status, provider, device_id, reply_length, context, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(askId, transcribed.transcript, null, null, Number.isFinite(seconds) ? seconds : 0, tz, 'queued', 'trial', deviceId, replyLength, askContext ? JSON.stringify(askContext) : null, now).run()
  } catch (e) {
    // A simultaneous upload with the same askId lost the race to
    // the asks.ask_id UNIQUE constraint. Refund the slot, then
    // answer from the row that won instead of a 500: the same
    // device gets its stored record; another device reusing the
    // askId gets a clean 409 — its ask cannot be stored under an
    // askId the poller already keys on.
    await refundTrialAsk(env, deviceId)
    const winner = await env.DB.prepare(
      'SELECT ask_id, transcript, status, device_id FROM asks WHERE ask_id = ?',
    ).bind(askId).first()
    if (winner && winner.device_id === deviceId) {
      const remaining = TRIAL_FREE_ASKS - await readTrialCount(env, deviceId)
      return json({ ok: true, askId, status: winner.status, trialRemaining: remaining })
    }
    if (winner) {
      return json({ ok: false, error: 'askId is already in use by another device.' }, 409)
    }
    throw e
  }
  const remaining = TRIAL_FREE_ASKS - await readTrialCount(env, deviceId)
  return json({ ok: true, askId, status: 'queued', trialRemaining: remaining })
}

async function handlePostReply(request, env) {
  let body
  try {
    body = await request.json()
  } catch (e) {
    return json({ ok: false, error: 'Expected a JSON body.' }, 400)
  }
  const askId = String(body.askId || '').trim()
  const reply = String(body.reply || '').trim()
  if (!askId) return json({ ok: false, error: 'askId is required.' }, 400)
  if (!reply) return json({ ok: false, error: 'reply is required.' }, 400)
  if (reply.length > MAX_REPLY_CHARS) {
    return json({ ok: false, error: 'Reply too long (max ' + MAX_REPLY_CHARS + ' chars).' }, 400)
  }
  const ask = await env.DB.prepare('SELECT ask_id FROM asks WHERE ask_id = ?').bind(askId).first()
  if (!ask) return json({ ok: false, error: 'Unknown askId.' }, 404)
  const now = Date.now()
  await env.DB.prepare(
    'INSERT INTO replies (ask_id, reply, created_at) VALUES (?, ?, ?) ON CONFLICT(ask_id) DO UPDATE SET reply = excluded.reply, created_at = excluded.created_at',
  ).bind(askId, reply, now).run()
  await env.DB.prepare("UPDATE asks SET status = 'answered' WHERE ask_id = ?").bind(askId).run()
  return json({ ok: true, askId, status: 'answered' })
}

async function handleSave(request, env) {
  let body
  try {
    body = await request.json()
  } catch (e) {
    return json({ ok: false, error: 'Expected a JSON body.' }, 400)
  }
  const askId = String(body.askId || '').trim()
  if (!askId) return json({ ok: false, error: 'askId is required.' }, 400)
  const ask = await env.DB.prepare(
    'SELECT ask_id, transcript FROM asks WHERE ask_id = ?',
  ).bind(askId).first()
  if (!ask) return json({ ok: false, error: 'Unknown askId.' }, 404)
  const reply = await env.DB.prepare(
    'SELECT reply FROM replies WHERE ask_id = ?',
  ).bind(askId).first()
  const now = Date.now()
  const res = await env.DB.prepare(
    'INSERT INTO saved (ask_id, transcript, reply, note, created_at) VALUES (?, ?, ?, ?, ?)',
  ).bind(askId, ask.transcript || '', reply ? reply.reply : '', String(body.note || ''), now).run()
  return json({ ok: true, askId, savedId: res.meta && res.meta.last_row_id ? res.meta.last_row_id : null })
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    const path = url.pathname
    // Device routes (0.3.0) authenticate with a per-device token,
    // not the master token — they are the public front door.
    // GET /v1/reply (0.3.1) is also exempt: handleGetReply does its
    // own auth — master token reads everything, a device token
    // reads only its own trial asks.
    const isDeviceRoute = (request.method === 'POST' && path === '/v1/device-token')
      || (request.method === 'POST' && path === '/v1/transcribe')
      || (request.method === 'POST' && path === '/v1/trial-ask')
      || (request.method === 'GET' && path === '/v1/reply')
    if (!isDeviceRoute && !authed(request, env)) {
      return json({ ok: false, error: 'Unauthorized — Bearer token required.' }, 401)
    }
    try {
      // Schema before any read (audit fix, same as the fork):
      // device tables exist before any handler touches them.
      await ensureDeviceTables(env)
      await cleanup(env)
      // Every handler is awaited: the live worker used to return
      // the bare promise, so a handler that rejected escaped
      // this catch entirely and the edge answered 1101 instead
      // of the JSON 500 below. Awaiting makes the catch real.
      if (request.method === 'POST' && path === '/v1/device-token') return await handleDeviceToken(request, env)
      if (request.method === 'POST' && path === '/v1/transcribe') return await handleTranscribe(request, env)
      if (request.method === 'POST' && path === '/v1/trial-ask') return await handleTrialAsk(request, env)
      if (request.method === 'GET' && path === '/v1/health') return await handleHealth(env)
      if (request.method === 'POST' && path === '/v1/ask') return await handleAsk(request, env)
      if (request.method === 'GET' && path === '/v1/ask') return await handleListAsks(request, env)
      if (request.method === 'GET' && path === '/v1/reply') return await handleGetReply(request, env)
      if (request.method === 'POST' && path === '/v1/reply') return await handlePostReply(request, env)
      if (request.method === 'POST' && path === '/v1/save') return await handleSave(request, env)
      if (request.method === 'POST' && path === '/v1/test-direct') return await handleTestDirect(request, env)
      return json({ ok: false, error: 'Not found: ' + request.method + ' ' + path }, 404)
    } catch (e) {
      console.log('relay error', e)
      return json({ ok: false, error: 'Internal error.' }, 500)
    }
  },

  // Hourly cleanup via [triggers] crons in wrangler.toml.
  async scheduled(event, env) {
    await ensureDeviceTables(env)
    await cleanup(env)
  },
}
