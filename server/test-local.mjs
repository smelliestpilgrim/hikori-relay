// Local test for the Hikori Relay Worker — no Cloudflare account,
// no deploy. Mocks the AI binding (Whisper) and D1, then drives
// every route the same way the watch / Side Service / poller will.
// Run:  node test-local.mjs
import worker, { zeppOpusToOggOpus, normaliseAudioForWhisper } from './worker.js'

const TOKEN = 'test-token-40-chars-0123456789abcdef'

// --- Mock D1 -------------------------------------------------------
function makeMockDB() {
  const asks = []
  const replies = []
  const saved = []
  const deviceTokens = []
  const usage = []
  const seenScoped = []
  let seq = 1
  const db = {
    _asks: asks, _replies: replies, _saved: saved, _deviceTokens: deviceTokens, _usage: usage, _seenScoped: seenScoped,
    prepare(sql) {
      const s = sql.replace(/\s+/g, ' ').trim()
      return {
        bind(...args) {
          return {
            async run() {
              if (s.startsWith('CREATE TABLE') || s.startsWith('ALTER TABLE')) return { meta: {} }
              if (s.startsWith('INSERT INTO trial_usage')) {
                // Atomic reservation: one conditional statement — it
                // only increments while count < limit (args[1]), and
                // D1 reports the outcome in meta.changes (1 = slot
                // taken, 0 = already at the limit). The old mock
                // incremented unconditionally and reported nothing,
                // so a 6th ask looked like it succeeded.
                const limit = args[1]
                const row = usage.find((u) => u.device_id === args[0])
                if (row && row.count >= limit) return { meta: { changes: 0 } }
                if (row) row.count += 1
                else usage.push({ device_id: args[0], count: 1 })
                return { meta: { changes: 1 } }
              }
              if (s.startsWith('UPDATE trial_usage SET count = count - 1')) {
                const row = usage.find((u) => u.device_id === args[0])
                if (row && row.count > 0) { row.count -= 1; return { meta: { changes: 1 } } }
                return { meta: { changes: 0 } }
              }
              if (s.startsWith('INSERT INTO trial_seen_scoped')) {
                // INSERT ... ON CONFLICT(device_id, ask_id) DO NOTHING:
                // a duplicate claim changes nothing (changes 0).
                const exists = seenScoped.some((x) => x.device_id === args[0] && x.ask_id === args[1])
                if (exists) return { meta: { changes: 0 } }
                seenScoped.push({ device_id: args[0], ask_id: args[1], created_at: args[2], completed_at: null })
                return { meta: { changes: 1 } }
              }
              if (s.startsWith('UPDATE trial_seen_scoped SET completed_at')) {
                const row = seenScoped.find((x) => x.device_id === args[1] && x.ask_id === args[2])
                if (row) { row.completed_at = args[0]; return { meta: { changes: 1 } } }
                return { meta: { changes: 0 } }
              }
              if (s.startsWith('DELETE FROM trial_seen_scoped')) {
                for (let i = seenScoped.length - 1; i >= 0; i--) {
                  if (seenScoped[i].device_id === args[0] && seenScoped[i].ask_id === args[1]) seenScoped.splice(i, 1)
                }
                return { meta: { changes: 1 } }
              }
              if (s.startsWith('INSERT INTO device_tokens')) {
                deviceTokens.push({ token: args[0], device_id: args[1], created_at: args[2] })
                return { meta: {} }
              }
              if (s.startsWith('INSERT INTO transcribe_usage')) {
                const row = usage.find((u) => u.token === args[0] && u.day === args[1])
                if (row) row.count += 1
                else usage.push({ token: args[0], day: args[1], count: 1 })
                return { meta: {} }
              }
              if (s.startsWith('INSERT INTO asks') && s.includes('device_id')) {
                asks.push({ id: seq++, ask_id: args[0], transcript: args[1], lat: args[2], lon: args[3], seconds: args[4], tz: args[5], status: args[6], provider: args[7], device_id: args[8], created_at: args[9] })
                return { meta: { last_row_id: seq - 1 } }
              }
              if (s.startsWith('INSERT INTO asks')) {
                asks.push({ id: seq++, ask_id: args[0], transcript: args[1], lat: args[2], lon: args[3], seconds: args[4], tz: args[5], status: args[6], created_at: args[7] })
                return { meta: { last_row_id: seq - 1 } }
              }
              if (s.startsWith('INSERT INTO replies')) {
                const i = replies.findIndex((r) => r.ask_id === args[0])
                if (i >= 0) replies[i] = { ...replies[i], reply: args[1], created_at: args[2] }
                else replies.push({ id: seq++, ask_id: args[0], reply: args[1], created_at: args[2] })
                return { meta: {} }
              }
              if (s.startsWith('INSERT INTO saved')) {
                saved.push({ id: seq++, ask_id: args[0], transcript: args[1], reply: args[2], note: args[3], created_at: args[4] })
                return { meta: { last_row_id: seq - 1 } }
              }
              if (s.startsWith("UPDATE asks SET status")) {
                // Respect the bound status value: the old mock
                // hardcoded 'answered', so the 'queued' update after
                // a failed direct call (and the stale-'answering'
                // re-queue) never took effect — 4 checks failed.
                // Forms in worker.js:
                //   SET status = 'answered' WHERE ask_id = ?
                //   SET status = 'queued' WHERE ask_id = ? AND status = 'answering'
                //   SET status = 'queued' WHERE status = 'answering' AND created_at < ?
                const m = s.match(/SET status = '(\w+)'/)
                const status = m ? m[1] : 'answered'
                if (s.includes('AND created_at < ?')) {
                  let n = 0
                  for (const a of asks) {
                    if (a.status === 'answering' && a.created_at < args[0]) { a.status = status; n++ }
                  }
                  return { meta: { changes: n } }
                }
                const a = asks.find((x) => x.ask_id === args[0])
                if (a && (!s.includes("AND status = 'answering'") || a.status === 'answering')) {
                  a.status = status
                  return { meta: { changes: 1 } }
                }
                return { meta: { changes: 0 } }
              }
              if (s.startsWith('UPDATE asks SET provider')) {
                const a = asks.find((x) => x.ask_id === args[3])
                if (a) { a.provider = args[0]; a.direct_error = args[1]; a.direct_model = args[2] }
                return { meta: {} }
              }
              if (s.startsWith('DELETE FROM asks')) {
                for (let i = asks.length - 1; i >= 0; i--) if (asks[i].created_at < args[0]) asks.splice(i, 1)
                return { meta: {} }
              }
              if (s.startsWith('DELETE FROM replies')) {
                for (let i = replies.length - 1; i >= 0; i--) if (replies[i].created_at < args[0]) replies.splice(i, 1)
                return { meta: {} }
              }
              throw new Error('mock run: unhandled SQL: ' + s)
            },
            async all() {
              if (s.includes('FROM asks WHERE status')) {
                const rows = asks.filter((a) => a.status === args[0]).sort((x, y) => x.created_at - y.created_at).slice(0, args[1])
                return { results: rows }
              }
              throw new Error('mock all: unhandled SQL: ' + s)
            },
            async first() {
              if (s.includes('FROM device_tokens WHERE device_id')) {
                return deviceTokens.find((d) => d.device_id === args[0]) || null
              }
              if (s.includes('FROM device_tokens WHERE token')) {
                if (args.length === 1) return deviceTokens.find((d) => d.token === args[0]) || null
                return deviceTokens.find((d) => d.token === args[0] && d.device_id === args[1]) || null
              }
              if (s.includes('FROM trial_seen_scoped WHERE device_id')) {
                return seenScoped.find((x) => x.device_id === args[0] && x.ask_id === args[1]) || null
              }
              if (s.includes('FROM trial_usage WHERE device_id')) {
                return usage.find((u) => u.device_id === args[0]) || null
              }
              if (s.includes('FROM transcribe_usage WHERE token')) {
                return usage.find((u) => u.token === args[0] && u.day === args[1]) || null
              }
              if (s.includes('FROM asks WHERE ask_id')) {
                return asks.find((a) => a.ask_id === args[0]) || null
              }
              if (s.includes('FROM replies WHERE ask_id')) {
                return replies.find((r) => r.ask_id === args[0]) || null
              }
              throw new Error('mock first: unhandled SQL: ' + s)
            },
          }
        },
        // D1 statements can run without bind() when there are no
        // placeholders (CREATE TABLE IF NOT EXISTS); the mock must
        // support that too, not only the bind() path.
        async run() {
          if (s.startsWith('CREATE TABLE') || s.startsWith('ALTER TABLE')) return { meta: {} }
          throw new Error('mock run: unhandled SQL: ' + s)
        },
        async all() { throw new Error('mock all: unhandled SQL: ' + s) },
        async first() { throw new Error('mock first: unhandled SQL: ' + s) },
      }
    },
  }
  return db
}

// --- Mock Workers AI (Whisper) --------------------------------------
// Records the last audio it was given, so tests can check the Relay
// handed Whisper standard Ogg Opus, not raw ZeppOS framing.
const mockAI = {
  lastAudio: null,
  async run(model, input) {
    if (model !== '@cf/openai/whisper-large-v3-turbo') throw new Error('unexpected model ' + model)
    // 0.2.10: the large model takes audio as a base64 string.
    if (!input || typeof input.audio !== 'string' || input.audio.length === 0) {
      throw new Error('mock Whisper got no audio base64')
    }
    mockAI.lastAudio = Uint8Array.from(Buffer.from(input.audio, 'base64'))
    return { text: 'Hello Hikori, is there a good wild camp near here?' }
  },
}

// --- Synthetic ZeppOS-framed Opus ------------------------------------
// Real ZeppOS framing: per frame, 4-byte big-endian payload length,
// 4 bytes of flags, then the Opus payload. Payloads here are fake
// bytes (Whisper is mocked); the framing and the Ogg wrap are real.
function zeppFramed(...payloads) {
  const parts = []
  for (const p of payloads) {
    const h = new Uint8Array(8)
    const dv = new DataView(h.buffer)
    dv.setUint32(0, p.length, false) // big-endian length
    parts.push(h, p)
  }
  let total = 0
  for (const p of parts) total += p.length
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) { out.set(p, off); off += p.length }
  return out
}

// Independent Ogg check: walk the pages, verify capture pattern,
// segment tables, CRC (same poly, re-implemented here), OpusHead,
// OpusTags, EOS on the last page, and that the audio packets
// round-trip to the original frame payloads.
function oggCrcCheck(data) {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let v = i << 24
    for (let j = 0; j < 8; j++) v = (v & 0x80000000) ? (((v << 1) ^ 0x04c11db7) >>> 0) : ((v << 1) >>> 0)
    table[i] = v >>> 0
  }
  const crcOf = (d) => {
    let c = 0
    for (let i = 0; i < d.length; i++) c = (((c << 8) ^ table[((c >> 24) & 0xff) ^ d[i]]) >>> 0)
    return c >>> 0
  }
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength)
  let off = 0
  let pages = 0
  let headOk = false
  let tagsOk = false
  let lastEos = false
  const audioPackets = []
  while (off + 27 <= data.length) {
    if (!(data[off] === 0x4f && data[off + 1] === 0x67 && data[off + 2] === 0x67 && data[off + 3] === 0x53)) return { ok: false, why: 'bad OggS at ' + off }
    const headerType = data[off + 5]
    const segCount = data[off + 26]
    let payloadLen = 0
    const segs = []
    for (let i = 0; i < segCount; i++) { segs.push(data[off + 27 + i]); payloadLen += data[off + 27 + i] }
    const pageLen = 27 + segCount + payloadLen
    if (off + pageLen > data.length) return { ok: false, why: 'truncated page' }
    const storedCrc = dv.getUint32(off + 22, true)
    const zeroed = data.slice(off, off + pageLen)
    zeroed[22] = zeroed[23] = zeroed[24] = zeroed[25] = 0
    if (crcOf(zeroed) !== storedCrc) return { ok: false, why: 'CRC mismatch on page ' + pages }
    // Split payload into packets via the lacing table.
    const payload = data.slice(off + 27 + segCount, off + pageLen)
    {
      let curLen = 0
      let at = 0
      for (const s of segs) {
        curLen += s
        if (s < 255) {
          const pkt = payload.slice(at, at + curLen)
          if (pages === 0 && pkt.length >= 8 && String.fromCharCode(...pkt.slice(0, 8)) === 'OpusHead') headOk = true
          if (pages === 1 && pkt.length >= 8 && String.fromCharCode(...pkt.slice(0, 8)) === 'OpusTags') tagsOk = true
          if (pages >= 2) audioPackets.push(pkt)
          at += curLen
          curLen = 0
        }
      }
    }
    lastEos = (headerType & 0x04) !== 0
    pages++
    off += pageLen
  }
  if (off !== data.length) return { ok: false, why: 'trailing bytes after last page' }
  return { ok: headOk && tagsOk && lastEos && pages >= 3, why: `head=${headOk} tags=${tagsOk} eos=${lastEos} pages=${pages}`, audioPackets }
}

const env = { RELAY_TOKEN: TOKEN, AI: mockAI, DB: makeMockDB() }
const H = { Authorization: 'Bearer ' + TOKEN }
let pass = 0
let fail = 0
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('PASS', name) }
  else { fail++; console.log('FAIL', name, extra) }
}
async function call(method, path, opts = {}) {
  const res = await worker.fetch(new Request('http://relay.test' + path, { method, ...opts }), env)
  let body = null
  try { body = await res.json() } catch (e) { body = null }
  return { status: res.status, body }
}

// 1. No token -> 401
let r = await call('GET', '/v1/health')
check('health without token is 401', r.status === 401)
// 2. Health with token -> 200
r = await call('GET', '/v1/health', { headers: H })
check('health with token is 200 + ok', r.status === 200 && r.body && r.body.ok === true, JSON.stringify(r.body))
// 3. Ask without audio -> 400
{
  const f = new FormData()
  f.append('askId', 'ask-test-1')
  r = await call('POST', '/v1/ask', { headers: H, body: f })
  check('ask without audio is 400', r.status === 400, JSON.stringify(r.body))
}
// 4. Ask with audio -> 200 queued, mock transcript.
// The audio is ZeppOS-framed Opus (what the watch actually sends);
// the Relay must wrap it into standard Ogg Opus before Whisper.
{
  const f = new FormData()
  f.append('askId', 'ask-test-1')
  f.append('seconds', '12')
  f.append('lat', '56.82')
  f.append('lon', '-5.10')
  f.append('tz', 'Europe/London')
  const zepp = zeppFramed(
    new Uint8Array([0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17]),
    new Uint8Array([0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28]),
    new Uint8Array([0x30, 0x31, 0x32, 0x33]),
  )
  f.append('audio', new Blob([zepp], { type: 'audio/ogg' }), 'ask.opus')
  r = await call('POST', '/v1/ask', { headers: H, body: f })
  check('ask with audio is 200 queued', r.status === 200 && r.body.status === 'queued', JSON.stringify(r.body))
  check('mock Whisper transcript stored', r.body.transcript === 'Hello Hikori, is there a good wild camp near here?', JSON.stringify(r.body))
  check('Whisper got standard Ogg Opus (starts OggS)', !!mockAI.lastAudio && mockAI.lastAudio[0] === 0x4f && mockAI.lastAudio[1] === 0x67 && mockAI.lastAudio[2] === 0x67 && mockAI.lastAudio[3] === 0x53, mockAI.lastAudio ? mockAI.lastAudio.slice(0, 8).join(',') : 'no audio')
}
// 5. List queued -> 1 ask
r = await call('GET', '/v1/ask?status=queued', { headers: H })
check('list queued returns 1 ask', r.status === 200 && r.body.asks && r.body.asks.length === 1, JSON.stringify(r.body))
// 6. Reply before answering -> queued, null
r = await call('GET', '/v1/reply?askId=ask-test-1', { headers: H })
check('reply before answer is queued/null', r.status === 200 && r.body.status === 'queued' && r.body.reply === null, JSON.stringify(r.body))
// 7. Reply too long -> 400
r = await call('POST', '/v1/reply', { headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ askId: 'ask-test-1', reply: 'x'.repeat(1200) }) })
check('reply over 1000 chars is 400', r.status === 400, JSON.stringify(r.body))
// 8. Reply unknown ask -> 404
r = await call('POST', '/v1/reply', { headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ askId: 'ask-nope', reply: 'hi' }) })
check('reply to unknown ask is 404', r.status === 404, JSON.stringify(r.body))
// 9. Good reply -> 200, then GET reply -> answered
r = await call('POST', '/v1/reply', { headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ askId: 'ask-test-1', reply: 'Yes — the flat grass just past the burn, before the trees. Quiet, dry, out of the wind.' }) })
check('good reply is 200 answered', r.status === 200 && r.body.status === 'answered', JSON.stringify(r.body))
r = await call('GET', '/v1/reply?askId=ask-test-1', { headers: H })
check('get reply returns the answer', r.status === 200 && r.body.status === 'answered' && typeof r.body.reply === 'string' && r.body.reply.startsWith('Yes'), JSON.stringify(r.body))
// 10. Save -> 200
r = await call('POST', '/v1/save', { headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ askId: 'ask-test-1', note: 'camp tip' }) })
check('save is 200 with savedId', r.status === 200 && r.body.ok === true && r.body.savedId, JSON.stringify(r.body))
// 13. JSON ask (what the Side Service sends) -> 200 queued
{
  const zepp = zeppFramed(new Uint8Array([0x40, 0x41, 0x42, 0x43, 0x44, 0x45]))
  const audioB64 = Buffer.from(zepp).toString('base64')
  r = await call('POST', '/v1/ask', { headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ askId: 'ask-test-2', audioBase64: audioB64, seconds: 8, lat: 56.8, lon: -5.1, tz: '' }) })
  check('JSON ask with audioBase64 is 200 queued', r.status === 200 && r.body.status === 'queued', JSON.stringify(r.body))
  check('JSON ask Whisper got Ogg Opus too', !!mockAI.lastAudio && mockAI.lastAudio[0] === 0x4f && mockAI.lastAudio[3] === 0x53, mockAI.lastAudio ? mockAI.lastAudio.slice(0, 4).join(',') : 'no audio')
}
// 14. JSON ask with bad base64 -> 400
r = await call('POST', '/v1/reply', { headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ askId: 'ask-test-2', reply: 'x'.repeat(0) }) })
check('empty reply is 400', r.status === 400, JSON.stringify(r.body))
// 15. Retention: an ask 25h old is deleted by cleanup on health
env.DB._asks.push({ id: 999, ask_id: 'ask-old', transcript: 'old', lat: null, lon: null, seconds: 5, tz: '', status: 'queued', created_at: Date.now() - 25 * 60 * 60 * 1000 })
r = await call('GET', '/v1/health', { headers: H })
check('25h-old ask cleaned up', !env.DB._asks.some((a) => a.ask_id === 'ask-old'), JSON.stringify(env.DB._asks.map((a) => a.ask_id)))
// 16. Wrong token -> 401
r = await call('GET', '/v1/health', { headers: { Authorization: 'Bearer wrong-token' } })
check('wrong token is 401', r.status === 401)
// 17. Unknown route -> 404
r = await call('GET', '/v1/nope', { headers: H })
check('unknown route is 404', r.status === 404)

// 18. Converter unit: ZeppOS framing -> valid Ogg Opus, frames round-trip
{
  const p1 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  const p2 = new Uint8Array(300).fill(0xab) // >255 bytes: tests lacing
  const p3 = new Uint8Array([0xff, 0xfe])
  const zepp = zeppFramed(p1, p2, p3)
  const ogg = zeppOpusToOggOpus(zepp)
  const v = ogg ? oggCrcCheck(ogg) : { ok: false, why: 'null' }
  check('Zepp->Ogg is valid Ogg (pages, CRC, OpusHead/Tags, EOS)', v.ok, v.why || '')
  const same = v.audioPackets && v.audioPackets.length === 3
    && v.audioPackets[0].length === p1.length && v.audioPackets[0].every((b, i) => b === p1[i])
    && v.audioPackets[1].length === p2.length && v.audioPackets[1].every((b, i) => b === p2[i])
    && v.audioPackets[2].length === p3.length && v.audioPackets[2].every((b, i) => b === p3[i])
  check('Ogg audio packets round-trip to original frames', !!same, v.audioPackets ? v.audioPackets.map((p) => p.length).join(',') : 'none')
}
// 19. Garbage bytes (neither Ogg nor Zepp framing) -> 400, clear error
{
  const f = new FormData()
  f.append('askId', 'ask-garbage')
  f.append('seconds', '3')
  f.append('audio', new Blob([new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])], { type: 'audio/ogg' }), 'ask.opus')
  r = await call('POST', '/v1/ask', { headers: H, body: f })
  check('garbage audio is 400 with clear error', r.status === 400 && r.body && /not a recognisable Opus/i.test(r.body.error || ''), JSON.stringify(r.body))
}
// 20. Already-Ogg input passes through byte-identical to Whisper
{
  const ogg = zeppOpusToOggOpus(zeppFramed(new Uint8Array([0x50, 0x51, 0x52])))
  const f = new FormData()
  f.append('askId', 'ask-ogg')
  f.append('seconds', '2')
  f.append('audio', new Blob([ogg], { type: 'audio/ogg' }), 'ask.opus')
  r = await call('POST', '/v1/ask', { headers: H, body: f })
  const identical = !!mockAI.lastAudio && mockAI.lastAudio.length === ogg.length && mockAI.lastAudio.every((b, i) => b === ogg[i])
  check('already-Ogg ask is 200 and passes through unchanged', r.status === 200 && identical, JSON.stringify(r.body))
}
// 21. normaliseAudioForWhisper: empty / truncated framing -> null
check('empty audio normalises to null', normaliseAudioForWhisper(new Uint8Array([])) === null)
check('truncated Zepp frame normalises to null', normaliseAudioForWhisper(new Uint8Array([0, 0, 0, 100, 0, 0, 0, 0, 1, 2])) === null)

// 22. Idempotent retry: the same askId twice (Side Service retries
// once when the first response is lost). The second must return 200
// 'queued' with the stored transcript — not a 500 UNIQUE violation —
// and Whisper must NOT be called again for the same audio.
{
  const f = new FormData()
  f.append('askId', 'ask-retry')
  f.append('seconds', '3')
  f.append('audio', new Blob([zeppFramed(new Uint8Array([0x40, 0x41, 0x42]))], { type: 'audio/ogg' }), 'ask.opus')
  r = await call('POST', '/v1/ask', { headers: H, body: f })
  const firstOk = r.status === 200 && r.body.status === 'queued'
  const whisperCallsAfterFirst = mockAI.calls || 0
  // (mockAI does not count calls; use lastAudio identity instead)
  const firstAudio = mockAI.lastAudio
  r = await call('POST', '/v1/ask', { headers: H, body: f })
  const secondOk = r.status === 200 && (r.body.status === 'queued' || r.body.status === 'answered') && r.body.transcript === 'Hello Hikori, is there a good wild camp near here?'
  const noSecondTranscribe = mockAI.lastAudio === firstAudio
  check('retry of same askId is 200 queued (idempotent)', firstOk && secondOk, JSON.stringify(r.body))
  check('retry does not re-transcribe', noSecondTranscribe)
}

// 23-27. Direct Muse answering (0.2.0; Muse-only since 0.3.0).
// The worker calls the global fetch for the Muse call; stub it
// with canned responses.
const providerCalls = []
function stubFetch(handler) {
  globalThis.fetch = async (url, opts) => {
    providerCalls.push({ url, opts })
    return handler(url, opts)
  }
}
const fakeJson = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
async function jsonAsk(askId, extra) {
  const zepp = zeppFramed(new Uint8Array([0x40, 0x41, 0x42, 0x43]))
  const audioB64 = Buffer.from(zepp).toString('base64')
  return call('POST', '/v1/ask', { headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ askId, audioBase64: audioB64, seconds: 5, ...extra }) })
}

// 23. Muse with a key -> answered directly, default model used.
{
  providerCalls.length = 0
  stubFetch(async () => fakeJson(200, { choices: [{ message: { content: 'The flat grass past the burn is good tonight. Quiet and dry.' } }] }))
  r = await jsonAsk('ask-direct-muse', { llmApiKey: 'test-muse-key', llmModel: '' })
  check('muse ask with key is 200 answered', r.status === 200 && r.body.status === 'answered' && r.body.reply === 'The flat grass past the burn is good tonight. Quiet and dry.', JSON.stringify(r.body))
  const c = providerCalls[0]
  check('muse call posts to api.meta.ai /chat/completions with Bearer key', !!c && c.url === 'https://api.meta.ai/v1/chat/completions' && c.opts.headers.Authorization === 'Bearer test-muse-key', c ? c.url : 'no call')
  const ob = c ? JSON.parse(c.opts.body) : {}
  check('muse call sends system + user messages', ob.model === 'muse-spark-1.3' && ob.messages[0].role === 'system' && ob.messages[0].content.includes('Hikori') && ob.messages[1].role === 'user' && ob.messages[1].content === 'Hello Hikori, is there a good wild camp near here?', JSON.stringify(ob).slice(0, 200))
  check('muse call caps at 4000 tokens with low reasoning effort', ob.max_tokens === 4000 && ob.reasoning_effort === 'low', JSON.stringify(ob).slice(0, 200))
  r = await call('GET', '/v1/reply?askId=ask-direct-muse', { headers: H })
  check('direct reply is stored and readable', r.status === 200 && r.body.status === 'answered' && r.body.reply === 'The flat grass past the burn is good tonight. Quiet and dry.', JSON.stringify(r.body))
  r = await call('GET', '/v1/ask?status=queued', { headers: H })
  check('directly answered ask leaves the queued list (poller skips it)', r.status === 200 && !r.body.asks.some((a) => a.ask_id === 'ask-direct-muse'), JSON.stringify(r.body.asks.map((a) => a.ask_id)))
  check('provider key is never stored in D1', !JSON.stringify(env.DB._asks).includes('test-muse-key') && !JSON.stringify(env.DB._replies).includes('test-muse-key'))
}
// 24. Bad Muse key -> ask stays queued, poller can still answer it.
{
  providerCalls.length = 0
  stubFetch(async () => fakeJson(401, { error: { message: 'Incorrect API key' } }))
  r = await jsonAsk('ask-direct-badkey', { llmApiKey: 'bad-key', llmModel: '' })
  check('bad Muse key leaves ask queued (never lost)', r.status === 200 && r.body.status === 'queued', JSON.stringify(r.body))
  r = await call('GET', '/v1/reply?askId=ask-direct-badkey', { headers: H })
  check('bad-key ask has no reply yet', r.status === 200 && r.body.status === 'queued' && r.body.reply === null, JSON.stringify(r.body))
  r = await call('GET', '/v1/ask?status=queued', { headers: H })
  check('bad-key ask stays in queued list for the poller', r.status === 200 && r.body.asks.some((a) => a.ask_id === 'ask-direct-badkey'), JSON.stringify(r.body.asks.map((a) => a.ask_id)))
}
// 25. Muse with no key -> queued, no provider call (poller path unchanged).
{
  providerCalls.length = 0
  r = await jsonAsk('ask-direct-nokey', { llmApiKey: '', llmModel: '' })
  check('muse with no key stays queued (poller path unchanged)', r.status === 200 && r.body.status === 'queued', JSON.stringify(r.body))
  check('no provider call made without a key', providerCalls.length === 0, String(providerCalls.length))
}
// 26. Markdown and citation markers are stripped from the stored reply.
{
  providerCalls.length = 0
  stubFetch(async () => fakeJson(200, { choices: [{ message: { content: 'The camp is **by the river** [1] near the old bridge.' } }] }))
  r = await jsonAsk('ask-direct-clean', { llmApiKey: 'test-muse-key', llmModel: '' })
  check('muse ask is 200 answered', r.status === 200 && r.body.status === 'answered', JSON.stringify(r.body))
  check('markdown and citations stripped from stored reply', r.body.reply === 'The camp is by the river near the old bridge.', JSON.stringify(r.body))
}

// 27. Direct diagnostic (0.2.1, format 0.2.7): a bad-key ask reports
// why it fell back, in the response and in the stored ask row. The
// error is the short display string ('Muse: key rejected (401)'),
// not the raw HTTP error. The key is never stored.
{
  providerCalls.length = 0
  stubFetch(async () => fakeJson(401, { error: { message: 'Incorrect API key' } }))
  r = await jsonAsk('ask-direct-diag-badkey', { llmApiKey: 'bad-key', llmModel: '' })
  check('bad-key ask response carries direct error', r.status === 200 && r.body.status === 'queued' && r.body.direct && r.body.direct.attempted === true && r.body.direct.provider === 'muse' && r.body.direct.error === 'Muse: key rejected (401)' && r.body.direct.model === 'muse-spark-1.3', JSON.stringify(r.body))
  const row = env.DB._asks.find((a) => a.ask_id === 'ask-direct-diag-badkey')
  check('bad-key ask row records provider + direct error + model', !!row && row.provider === 'muse' && row.direct_error === 'Muse: key rejected (401)' && row.direct_model === 'muse-spark-1.3', JSON.stringify(row))
  check('diagnostic never stores the key', !JSON.stringify(env.DB._asks).includes('bad-key'))
}
// 28. No-key ask: direct not attempted, nothing to show as an error.
{
  providerCalls.length = 0
  r = await jsonAsk('ask-direct-diag-nokey', { llmApiKey: '', llmModel: '' })
  check('no-key ask response says direct not attempted', r.status === 200 && r.body.status === 'queued' && r.body.direct && r.body.direct.attempted === false && r.body.direct.error === null && r.body.direct.model === 'muse-spark-1.3', JSON.stringify(r.body))
  const row = env.DB._asks.find((a) => a.ask_id === 'ask-direct-diag-nokey')
  check('no-key ask row records provider + empty error + model', !!row && row.provider === 'muse' && row.direct_error === '' && row.direct_model === 'muse-spark-1.3', JSON.stringify(row))
}

// 29. Non-Muse model (0.3.0): a Gemini model name is ignored and
// Muse's default is used instead. The ask is answered, and the
// ignored name is reported.
{
  providerCalls.length = 0
  stubFetch(async () => fakeJson(200, { choices: [{ message: { content: 'Past the burn, before the trees. Dry tonight.' } }] }))
  r = await jsonAsk('ask-direct-crossmodel', { llmApiKey: 'test-muse-key', llmModel: 'gemini-3.5-flash-lite' })
  check('non-Muse model ask is answered', r.status === 200 && r.body.status === 'answered', JSON.stringify(r.body))
  const c = providerCalls[0]
  const ob = c ? JSON.parse(c.opts.body) : {}
  check('non-Muse model call uses Muse default, not the Gemini name', !!c && ob.model === 'muse-spark-1.3', JSON.stringify(ob))
  check('non-Muse model response reports the ignored name', r.body.direct && r.body.direct.model === 'muse-spark-1.3' && r.body.direct.modelIgnored === 'gemini-3.5-flash-lite', JSON.stringify(r.body.direct))
  const row = env.DB._asks.find((a) => a.ask_id === 'ask-direct-crossmodel')
  check('non-Muse model row records the default as called', !!row && row.direct_model === 'muse-spark-1.3' && row.direct_error === '', JSON.stringify(row))
}

// 30. POST /v1/test-direct (0.2.7; Muse-only since 0.3.0): tests
// the direct call without storing an ask. Bad key -> clear error;
// good key -> success; no key -> plain message; no token -> 401.
{
  providerCalls.length = 0
  stubFetch(async () => fakeJson(401, { error: { message: 'Incorrect API key' } }))
  r = await call('POST', '/v1/test-direct', { headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ llmApiKey: 'bad-key', llmModel: '' }) })
  check('test-direct bad key returns the display error', r.status === 200 && r.body.ok === false && r.body.error === 'Muse: key rejected (401)' && r.body.model === 'muse-spark-1.3', JSON.stringify(r.body))
  check('test-direct creates no ask', !env.DB._asks.some((a) => a.transcript === 'Reply with the single word Hello.'), JSON.stringify(env.DB._asks.map((a) => a.ask_id)))
  stubFetch(async () => fakeJson(200, { choices: [{ message: { content: 'Hello.' } }] }))
  r = await call('POST', '/v1/test-direct', { headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ llmApiKey: 'test-muse-key', llmModel: '' }) })
  check('test-direct good key returns ok + model + reply', r.status === 200 && r.body.ok === true && r.body.model === 'muse-spark-1.3' && r.body.reply === 'Hello.', JSON.stringify(r.body))
  r = await call('POST', '/v1/test-direct', { headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ llmApiKey: '', llmModel: '' }) })
  check('test-direct no key says so plainly', r.status === 200 && r.body.ok === false && /No Muse API key entered/.test(r.body.error || ''), JSON.stringify(r.body))
  r = await call('POST', '/v1/test-direct', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ llmApiKey: 'x', llmModel: '' }) })
  check('test-direct without token is 401', r.status === 401, JSON.stringify(r.body))
}

// 31. GET /v1/reply carries the direct diagnostic (0.2.7): after a
// bad-key ask is answered by the poller, the watch can read why the
// direct call failed.
{
  providerCalls.length = 0
  stubFetch(async () => fakeJson(401, { error: { message: 'Incorrect API key' } }))
  r = await jsonAsk('ask-direct-reply-diag', { llmApiKey: 'bad-key', llmModel: '' })
  check('diag ask is queued after bad key', r.status === 200 && r.body.status === 'queued', JSON.stringify(r.body))
  r = await call('POST', '/v1/reply', { headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ askId: 'ask-direct-reply-diag', reply: 'The poller answered this one.' }) })
  check('poller reply is 200 answered', r.status === 200 && r.body.status === 'answered', JSON.stringify(r.body))
  r = await call('GET', '/v1/reply?askId=ask-direct-reply-diag', { headers: H })
  check('get reply carries direct error for the watch', r.status === 200 && r.body.status === 'answered' && r.body.direct && r.body.direct.provider === 'muse' && r.body.direct.error === 'Muse: key rejected (401)' && r.body.direct.model === 'muse-spark-1.3', JSON.stringify(r.body))
}

// 32-34. Device transcription (0.3.0): mint a token with no master
// token, transcribe with it, and enforce the daily limit.
const dayToday = new Date().toISOString().slice(0, 10)
async function mintDeviceToken(deviceId) {
  const res = await call('POST', '/v1/device-token', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceId }) })
  return res
}
async function transcribeWith(token, deviceId, audioB64) {
  return call('POST', '/v1/transcribe', { headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceId, audioBase64: audioB64, seconds: 5 }) })
}
{
  // 32. Minting needs no master token; same device gets the same token back.
  r = await mintDeviceToken('watch-test-1')
  check('device-token mints without master token', r.status === 200 && r.body.ok === true && typeof r.body.token === 'string' && r.body.token.length >= 32, JSON.stringify(r.body))
  const tok1 = r.body.token
  r = await mintDeviceToken('watch-test-1')
  check('same device gets the same token back', r.status === 200 && r.body.token === tok1, JSON.stringify(r.body))
  r = await mintDeviceToken('bad id with spaces!')
  check('bad deviceId is 400', r.status === 400, JSON.stringify(r.body))
  // 33. Transcribe with the device token: no master token needed.
  const zepp = zeppFramed(new Uint8Array([0x40, 0x41, 0x42, 0x43]))
  const audioB64 = Buffer.from(zepp).toString('base64')
  r = await transcribeWith(tok1, 'watch-test-1', audioB64)
  check('transcribe with device token returns the transcript', r.status === 200 && r.body.ok === true && r.body.transcript === 'Hello Hikori, is there a good wild camp near here?', JSON.stringify(r.body))
  check('transcribe counts one use for the day', env.DB._usage.some((u) => u.token === tok1 && u.day === dayToday && u.count === 1), JSON.stringify(env.DB._usage))
  r = await transcribeWith('no-such-token', 'watch-test-1', audioB64)
  check('transcribe with unknown device token is 401', r.status === 401, JSON.stringify(r.body))
  r = await transcribeWith(tok1, 'some-other-device', audioB64)
  check('transcribe with token bound to another device is 401', r.status === 401, JSON.stringify(r.body))
  // 34. Daily limit: a device that already used 100 today gets 429.
  r = await mintDeviceToken('watch-test-limit')
  const tok2 = r.body.token
  env.DB._usage.push({ token: tok2, day: dayToday, count: 100 })
  r = await transcribeWith(tok2, 'watch-test-limit', audioB64)
  check('100th-plus transcription in a day is 429', r.status === 429 && /Daily transcription limit/.test(r.body.error || ''), JSON.stringify(r.body))
}

// 35-38. Free trial (0.3.1): 5 asks per device, answered by
// the poller, read back with the device token.
async function trialAsk(token, deviceId, askId) {
  const zepp = zeppFramed(new Uint8Array([0x40, 0x41, 0x42, 0x43]))
  const audioB64 = Buffer.from(zepp).toString('base64')
  return call('POST', '/v1/trial-ask', { headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceId, askId, audioBase64: audioB64, seconds: 5 }) })
}
{
  // 35. Trial ask without a device token is 401.
  r = await trialAsk('', 'watch-trial-1', 'ask-trial-1')
  check('trial ask without device token is 401', r.status === 401, JSON.stringify(r.body))
  // 36. First trial ask: queued, 4 left, stored as a trial ask the poller can see.
  r = await mintDeviceToken('watch-trial-1')
  const ttok = r.body.token
  r = await trialAsk(ttok, 'watch-trial-1', 'ask-trial-1')
  check('first trial ask is 200 queued with 4 remaining', r.status === 200 && r.body.status === 'queued' && r.body.trialRemaining === 4, JSON.stringify(r.body))
  const trow = env.DB._asks.find((a) => a.ask_id === 'ask-trial-1')
  check('trial ask stored with provider trial + device', !!trow && trow.provider === 'trial' && trow.device_id === 'watch-trial-1', JSON.stringify(trow))
  r = await call('GET', '/v1/ask?status=queued', { headers: H })
  check('trial ask is visible in the queued list for the poller', r.status === 200 && r.body.asks.some((a) => a.ask_id === 'ask-trial-1'), JSON.stringify(r.body.asks.map((a) => a.ask_id)))
  // Reply via the poller path (master token), then read it back with the device token.
  r = await call('POST', '/v1/reply', { headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ askId: 'ask-trial-1', reply: 'Trial answer — past the burn, before the trees.' }) })
  check('poller reply to trial ask is 200', r.status === 200 && r.body.status === 'answered', JSON.stringify(r.body))
  r = await call('GET', '/v1/reply?askId=ask-trial-1', { headers: { Authorization: 'Bearer ' + ttok } })
  check('device token reads its own trial reply', r.status === 200 && r.body.status === 'answered' && r.body.reply === 'Trial answer — past the burn, before the trees.', JSON.stringify(r.body))
  // 37. Another device's token cannot read it; neither can a device token read a non-trial ask.
  r = await mintDeviceToken('watch-trial-2')
  const ttok2 = r.body.token
  r = await call('GET', '/v1/reply?askId=ask-trial-1', { headers: { Authorization: 'Bearer ' + ttok2 } })
  check('other device token cannot read the trial reply', r.status === 404, JSON.stringify(r.body))
  r = await call('GET', '/v1/reply?askId=ask-test-1', { headers: { Authorization: 'Bearer ' + ttok } })
  check('device token cannot read a non-trial ask', r.status === 404, JSON.stringify(r.body))
  r = await call('GET', '/v1/reply?askId=ask-trial-1')
  check('reply with no token at all is 401', r.status === 401, JSON.stringify(r.body))
  // 38. Sixth trial ask is 429 with 0 remaining (seeded at 5 used).
  env.DB._usage.push({ device_id: 'watch-trial-limit', count: 5 })
  r = await mintDeviceToken('watch-trial-limit')
  const ttok3 = r.body.token
  r = await trialAsk(ttok3, 'watch-trial-limit', 'ask-trial-limit')
  check('6th trial ask is 429 with 0 remaining', r.status === 429 && r.body.trialRemaining === 0 && /Free trial used up/.test(r.body.error || ''), JSON.stringify(r.body))
  check('used-up trial ask is not stored', !env.DB._asks.some((a) => a.ask_id === 'ask-trial-limit'), JSON.stringify(env.DB._asks.map((a) => a.ask_id)))
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
