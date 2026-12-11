#!/bin/bash
# Live transcription test — posts a real speech clip to the Relay
# and checks Whisper transcribes it. Run after ANY Relay change,
# BEFORE telling anyone it is fixed.
#
# Usage:
#   HIKORI_RELAY_URL='https://hikori-relay.<you>.workers.dev' \
#   HIKORI_RELAY_TOKEN='<40-char master token>' \
#   ./test-transcription.sh /path/to/a-speech-clip.mp3
#
# The token is read from the environment and never printed.
# The test ask stays queued and the poller will answer it — that is
# expected, not a failure.
set -u
RELAY="${HIKORI_RELAY_URL:-}"
TOKEN="${HIKORI_RELAY_TOKEN:-}"
CLIP="${1:-}"
if [ -z "$RELAY" ] || [ -z "$TOKEN" ] || [ -z "$CLIP" ]; then
  echo "Usage: HIKORI_RELAY_URL=... HIKORI_RELAY_TOKEN=... $0 /path/to/speech.mp3"
  exit 2
fi
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

ffmpeg -y -v error -t 8 -i "$CLIP" -ar 16000 -ac 1 -c:a libopus "$TMP/test-ask.opus" \
  || { echo "FAIL: could not cut test clip"; exit 1; }

ASKID="ask-test-$(date +%s)"
python3 - "$TMP/test-ask.opus" "$ASKID" > "$TMP/body.json" <<'EOF'
import base64, json, sys
b64 = base64.b64encode(open(sys.argv[1], 'rb').read()).decode()
print(json.dumps({"askId": sys.argv[2], "audioBase64": b64, "seconds": 8,
                  "llmApiKey": "", "llmModel": ""}))
EOF

HTTP="$(curl -s -o "$TMP/resp.json" -w '%{http_code}' -X POST "$RELAY/v1/ask" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  --data-binary "@$TMP/body.json")"

python3 - "$TMP/resp.json" "$HTTP" <<'EOF'
import json, sys
try:
    body = json.load(open(sys.argv[1]))
except Exception as e:
    print("FAIL: Relay response was not JSON:", e); sys.exit(1)
http = sys.argv[2]
transcript = str(body.get("transcript") or "")
print("HTTP:", http, "| status:", body.get("status"), "| transcript:", transcript[:120])
if http != "200":
    print("FAIL: Relay did not accept the ask:", body.get("error")); sys.exit(1)
if not transcript.strip():
    print("FAIL: transcript came back empty"); sys.exit(1)
print("PASS: transcription works")
EOF
