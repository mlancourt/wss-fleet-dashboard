#!/usr/bin/env python3
"""make-commission-fixture.py — the engine's own answers for tools/selftest-commission.mjs (E-05, 2026-11-30).

Builds a fixed list of invented strings from the parts of the commission contract (with and without the keyword,
line breaks, "comm.", decimals, several sentences), runs each through the ENGINE's wss_service.strip_commission and
says_commission, and writes tools/fixtures/commission-cases.json. The JS port must match every row.

Regenerate (the Architect, after any change to the engine's rule) — point it at a COPY of _templates, never the
live folder (importing writes nothing with PYTHONDONTWRITEBYTECODE=1, but the copy keeps the vault out of it):
    PYTHONDONTWRITEBYTECODE=1 ~/.venvs/wss/bin/python3 tools/make-commission-fixture.py <path-to-_templates-copy>
No randomness: the same engine gives the same file. ALL DATA IS INVENTED (the repo is public)."""
import json, os, sys

sys.path.insert(0, sys.argv[1])
import wss_service as svc  # noqa: E402

KEYWORD = [   # sentences that say commission (no terminal punctuation)
    "Commission $270", "commission 3% of it", "Comm. $120 to Kevin", "ask Kevin about commission",
    "commission at 3 pct", "Kevin's comms run $40", "COMMISSIONS paid out", "commission on unit 2.0 is $40",
    "$568 comm.", "Commission is three percent", "Deal $9,000 — commission 3% of it", "my comm on this is $225",
    "USD 400 commission", "commission ≈ 1,150", "Commission is Kevin's (SALE-NEW)", "comms",
]
PLAIN = [     # sentences that don't
    "Price $9,000", "Commissioning visit $250", "Commercial rate $650/week", "Committed $12,629",
    "Community event at the plant", "Week rental ($650/week)", "Total includes 5.5% tax", "Unit 2.0 runs fine",
    "Picking up at the shop", "Call Tue", "Rider at 10% off list", "Quote Q2001 sent to Acme Foods",
]
ENDS = [".", ";", "!", "?", ""]
JOINS = [" ", "\n", "  ", "\n\n", "\t"]

cases = []
for i, a in enumerate(KEYWORD + PLAIN):                         # one sentence, every ending
    for e in ENDS:
        cases.append(a + e)
frags = KEYWORD + PLAIN
for i in range(len(frags)):                                    # two sentences, the endings and joins cycled
    for j in (1, 5, 11, 17):
        a, b = frags[i], frags[(i + j) % len(frags)]
        e, k = ENDS[(i + j) % 4], JOINS[(i * 3 + j) % len(JOINS)]
        cases.append(a + e + k + b + ENDS[(i + 2 * j) % len(ENDS)])
for i in range(0, len(frags), 2):                              # three sentences, one of them the keyword
    a, b, c = PLAIN[i % len(PLAIN)], KEYWORD[i % len(KEYWORD)], PLAIN[(i + 5) % len(PLAIN)]
    cases.append(f"{a}. {b}. {c}.")
    cases.append(f"{a}.\n{b}\n{c}")
cases += [                                                     # the edges
    "", " ", "commission", "Commission.", "  Commission $5.", "Commission $5.  ", "commission.Next part",
    "Ask about commission. Deliver Tue.", "Ask about comm. Deliver Tue.", "Ask about comms. Deliver Tue.",
    "commission\n$270", "Price $9,000.\nCommission $270.\nCall Tue.", "Really?! Commission $5. Ok",
    "Commission $5. Commission $6.", "comm.comm. $5", "Line one $9,000\ncommission $270", "x.y commission",
    "écomm $5", "comm ٥%", "commiſſion $5. Fine.", " Commission $5. Fine.", "﻿Commission $5. Fine.",
    "Price $9,000. Commission $270.", "Price $9,000.\x1cCommission $270.", "Price $9,000.\u0085Commission $270.",
]
seen, rows = set(), []
for t in cases:
    if t in seen:
        continue
    seen.add(t)
    rows.append([t, svc.says_commission(t), svc.strip_commission(t)])

out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures", "commission-cases.json")
os.makedirs(os.path.dirname(out), exist_ok=True)
with open(out, "w", encoding="utf-8") as f:
    json.dump({"source": "wss_service.strip_commission / says_commission (the engine) — tools/make-commission-fixture.py",
               "rule": "a sentence that says commission does not ship (Matt 2026-11-30, E-05)",
               "cases": rows}, f, ensure_ascii=False, indent=1)
    f.write("\n")
print(f"{len(rows)} cases → {out} ({sum(1 for r in rows if r[1])} say commission)")
