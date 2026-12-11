#!/usr/bin/env python3
"""Hikori Relay poller — the helper the main agent runs in Walking Mode.

It does NOT answer anything itself. It fetches queued asks from the
Relay so the main agent (Hikori) can read them and answer in her own
words, then posts the answer back.

Usage (token from env HIKORI_RELAY_TOKEN, or --token; never print it):
  python3 poller.py --relay https://hikori-relay.<you>.workers.dev list
  python3 poller.py --relay <url> answer --ask-id ask-xxx --reply "short plain text"
  python3 poller.py --relay <url> watch --interval 60     # prints new queued asks as they arrive
  python3 poller.py --relay <url> reply --ask-id ask-xxx  # check if an ask has been answered

Answer rules for the main agent (from DESIGN.md / DESIGN-v3):
  - Short plain text, max ~320 chars (short) / ~800 (standard). No markdown.
  - Answer as Hikori, in her voice. Never guess a place, name or beer brand.
  - If the transcript is unclear, say so and ask one short clarifying question.
"""
import argparse
import json
import os
import sys
import time
import urllib.request
import urllib.error
import urllib.parse


def req(relay, token, method, path, body=None):
    url = relay.rstrip('/') + path
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(url, data=data, method=method)
    # Cloudflare blocks Python urllib's default User-Agent (error 1010).
    # Send a browser-like UA so the Relay answers the poller.
    r.add_header('User-Agent', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36')
    r.add_header('Authorization', 'Bearer ' + token)
    if data is not None:
        r.add_header('Content-Type', 'application/json')
    try:
        with urllib.request.urlopen(r, timeout=20) as resp:
            return resp.status, json.loads(resp.read().decode())
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode())
        except Exception:
            return e.code, {'ok': False, 'error': 'HTTP ' + str(e.code)}
    except Exception as e:
        return 0, {'ok': False, 'error': str(e)}


def main():
    p = argparse.ArgumentParser(description='Hikori Relay poller (fetch asks, post answers)')
    p.add_argument('--relay', required=True, help='Relay base URL, e.g. https://hikori-relay.<you>.workers.dev')
    p.add_argument('--token', default=os.environ.get('HIKORI_RELAY_TOKEN'), help='Bearer token (or env HIKORI_RELAY_TOKEN)')
    sub = p.add_subparsers(dest='cmd', required=True)
    sub.add_parser('list', help='List queued asks')
    a = sub.add_parser('answer', help='Post a reply to an ask')
    a.add_argument('--ask-id', required=True)
    a.add_argument('--reply', required=True, help='Short plain text, max ~320 chars (short) / ~800 (standard)')
    w = sub.add_parser('watch', help='Print new queued asks as they arrive')
    w.add_argument('--interval', type=int, default=60, help='Poll interval in seconds (default 60)')
    c = sub.add_parser('reply', help='Check the reply state of one ask')
    c.add_argument('--ask-id', required=True)
    args = p.parse_args()
    if not args.token:
        print('ERROR: no token — set HIKORI_RELAY_TOKEN or pass --token', file=sys.stderr)
        return 2
    if args.cmd == 'list':
        status, body = req(args.relay, args.token, 'GET', '/v1/ask?status=queued')
        print(json.dumps(body, indent=2))
        return 0 if status == 200 else 1
    if args.cmd == 'answer':
        if len(args.reply) > 1000:
            print('ERROR: reply over 1000 chars — the Relay will reject it', file=sys.stderr)
            return 2
        status, body = req(args.relay, args.token, 'POST', '/v1/reply',
                           {'askId': args.ask_id, 'reply': args.reply})
        print(json.dumps(body, indent=2))
        return 0 if status == 200 else 1
    if args.cmd == 'reply':
        status, body = req(args.relay, args.token, 'GET', '/v1/reply?askId=' + urllib.parse.quote(args.ask_id, safe=''))
        print(json.dumps(body, indent=2))
        return 0 if status == 200 else 1
    if args.cmd == 'watch':
        seen = set()
        print('Watching ' + args.relay + ' every ' + str(args.interval) + 's. Ctrl-C to stop.', flush=True)
        while True:
            status, body = req(args.relay, args.token, 'GET', '/v1/ask?status=queued')
            if status == 200:
                for ask in body.get('asks', []):
                    if ask['ask_id'] not in seen:
                        seen.add(ask['ask_id'])
                        print(json.dumps(ask), flush=True)
            else:
                print('poll error ' + str(status) + ' ' + json.dumps(body), flush=True)
            time.sleep(args.interval)
    return 0


if __name__ == '__main__':
    sys.exit(main())
