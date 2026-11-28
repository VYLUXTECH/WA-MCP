---
name: automation-broadcasts
description: Automate WhatsApp — schedule messages and recurring broadcasts to many chats, post statuses (stories), vote on polls, share live location, run multi-number profiles (personal + business in one server), and wire incoming messages to a webhook. Use when the user asks to schedule or broadcast messages, post a status, vote on a poll, share live location, add another WhatsApp number, or integrate WhatsApp with other tools.
---

# Automation & broadcasts

## Scheduled messages (one chat)

`wa_schedule_send { to, text, at: "2026-12-01T09:00:00+03:00", repeat: "daily" }`
or `delay_minutes`. Runs inside the server (checked every 20s) — survives restarts.
`wa_list_scheduled` · `wa_cancel_scheduled`.

## Broadcasts (many chats)

`wa_broadcast_schedule { text, targets: [...max 60], repeat: "daily"|"weekly"|"none", at }`
— paced 1.5s per target (anti-ban). `wa_broadcast_list` · `wa_broadcast_cancel`.
Only broadcast to people who expect to hear from the account.

## Status / stories

`wa_post_status { text }` or with `file`/`url` (+ `caption`) — image or video status.
Text statuses accept `font` (0–7) and `color`.

## Polls

`wa_poll_list` → find polls in the store; `wa_poll_vote { chat, message_id, options }`
— real E2EE vote (multi-select respected, options validated).

## Live location

`wa_live_location { chat, action: "start", latitude, longitude }` → returns a
message_id; push `action: "update"` every ~30s; `action: "stop"` ends sharing.

## Multi-number (v3)

```
wa_profile_add    { name: "sales", phone: "2567..." }   → pairing code on that phone
wa_profile_switch { name: "sales" }                      → all tools now act on "sales"
wa_profile_list                                          → registry + status
```

Every profile has its own pacing budget, stats and store; all run in parallel.

## Webhooks (build on top)

`wa_webhook { url, confirm: true }` — every incoming message is POSTed as JSON
`{event, profile, chat, from, text, media_type, id}` to your URL. Point it at
n8n, Zapier, or your own endpoint.
