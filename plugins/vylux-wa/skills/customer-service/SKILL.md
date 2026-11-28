---
name: customer-service
description: Run WhatsApp customer service on autopilot — keyword rules (FAQ bot), AI-powered replies via any OpenAI-compatible endpoint, business hours, per-sender cooldowns, VIP alerts to the owner, and human handoff when the owner takes over. Use when the user asks to set up auto-replies, an FAQ bot, customer support on WhatsApp, VIP notifications, or to pause/resume automation.
---

# WhatsApp customer service autopilot

Three layers, checked in order for every incoming DM (never groups, never status):

1. **Rules** (`wa_rule_add`) — keyword → fixed reply. Zero AI cost. FAQ workhorse.
2. **AI reply** — if enabled (`WA_AI_URL`), the message goes to your OpenAI-compatible
   endpoint with per-chat context and a human "typing…" indicator first.
3. **Static business reply** — inside/outside business hours text.

## Setting up a FAQ bot (no AI key needed)

```
wa_rule_add { name: "pricing",  keywords: ["price", "how much", "cost"],
              reply: "Starter sites from $300 — full quote after a quick call!" }
wa_rule_add { name: "hours",    keywords: ["open", "hours"],
              reply: "We're available 8am–8pm EAT. Meetings by appointment." }
```

- `match_all: true` = ALL keywords must appear; default is ANY
- `notify_owner: true` = also ping the owner with the message
- List everything: `wa_rule_list` · delete: `wa_rule_delete`

## AI mode

Set env `WA_AI_URL` (+ `WA_AI_KEY`, `WA_AI_MODEL`) on the server, then:
`wa_autoreply { enabled: true }`. The AI gets the last few messages per chat as
context. Works with any OpenAI-compatible endpoint.

## Owner experience

- `wa_vip_add { number }` — VIP messages always alert the owner
- First-time contacts alert the owner automatically
- Owner number comes from `WA_OWNER_NUMBER`

## Human handoff (important!)

When the owner replies manually in a chat, automation for that chat pauses
automatically (default 2 hours) — no double-replying over the owner's shoulder.
Manual control: `wa_handoff { chat, action: "pause" | "resume" }`.

## Business hours & cooldown

`wa_autoreply` also configures `start_hour`/`end_hour` (EAT by default),
inside/outside texts, and the per-sender cooldown (`cooldown_h`, default 6h).
