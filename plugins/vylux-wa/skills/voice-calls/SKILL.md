---
name: voice-calls
description: Handle real WhatsApp voice calls — see incoming calls, accept, reject or end them, set the auto-handling policy, and pair the calls device. Requires the zapo-js calls layer (WA_ENABLE_CALLS=true). Use when the user asks about WhatsApp calls, to answer or decline a call, or to stop call spam.
---

# Real voice calls

The calls layer runs on **zapo-js** (a second linked device dedicated to calls —
Baileys can see calls but can't answer them). Enable once with `WA_ENABLE_CALLS=true`,
then pair via `wa_calls_pair { phone }` → enter the code on the phone.

## Daily use

- `wa_calls` — connection state, policy, totals, last 10 calls
- `wa_call_action { call_id: "latest", action: "reject" }` — the common move
- `wa_call_action` also does `accept` and `end`

## Policy

`wa_call_policy { policy: "reject" | "ignore" | "accept" }` — incoming calls are
auto-handled per policy. `reject` (default) declines politely; `accept` answers
with live audio via WebRTC.

## Anti-call-spam pattern

VYLUX TECH runs policy `reject` + an auto-reply text to the caller:
"I don't take calls — send me a text and I'll help right away." Set the same up
by reacting to call events via the webhook (`wa_webhook`).
