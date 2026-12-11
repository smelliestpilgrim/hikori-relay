#!/usr/bin/env python3
"""Cron check for the Hikori Relay: print queued asks, else stay silent.

Reads the Relay URL and token from the environment
(HIKORI_RELAY_URL, HIKORI_RELAY_TOKEN) — never prints the token —
lists queued asks via poller.py, and prints the asks JSON only when
at least one ask is queued. When nothing is queued it prints nothing
and exits 0, so the cron stays silent.

Run by a minutely scheduled job (your Muse sets it up). The job's
output is what your Muse reads and answers from.
"""
import json
import os
import subprocess
import sys

RELAY = os.environ.get("HIKORI_RELAY_URL", "")
TOKEN = os.environ.get("HIKORI_RELAY_TOKEN", "")
POLLER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "poller.py")


def main():
    if not RELAY or not TOKEN:
        print(json.dumps({"poller_error": True, "error": "HIKORI_RELAY_URL / HIKORI_RELAY_TOKEN not set"}))
        return 0
    env = dict(os.environ)
    env["HIKORI_RELAY_TOKEN"] = TOKEN
    proc = subprocess.run(
        [sys.executable, POLLER, "--relay", RELAY, "list"],
        capture_output=True, text=True, env=env, timeout=60,
    )
    if proc.returncode != 0:
        # Relay unreachable or auth failed — report so it gets fixed.
        print(json.dumps({"poller_error": True, "rc": proc.returncode, "stderr": proc.stderr.strip()[-500:]}))
        return 0
    try:
        body = json.loads(proc.stdout)
    except Exception:
        print(json.dumps({"poller_error": True, "raw": proc.stdout.strip()[-500:]}))
        return 0
    asks = body.get("asks") or []
    if asks:
        print(json.dumps({"queued_asks": asks}, indent=2))
    return 0


if __name__ == "__main__":
    main()
