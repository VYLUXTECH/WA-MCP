---
name: send-messages
description: Send WhatsApp messages of any kind — text, images, videos, voice notes, documents, stickers, locations, contacts and polls — to a number, group or channel. Supports media from local files or URLs (e.g. an AI-generated image on a CDN). Use when the user asks to send, forward, react to, edit or delete a WhatsApp message, or to check whether a number is on WhatsApp first.
---

# Sending WhatsApp messages

All actions go through the WA-MCP tools (MCP server `whatsapp`, or HTTP if running the
container). Messages are auto-paced (1.2s gap, daily cap) — never bypass pacing.

## Before sending to a new number

Verify the number exists with `wa_contacts_check` first — it prevents failed sends.
Numbers are international format WITHOUT `+` (e.g. `256700000000`).

## Text

`wa_send_text` with `to` and `text`. For a group, `to` is the group JID (find it via
`wa_list_groups`). For your own "saved messages" chat, use your own number.

## Media

| Tool | Notes |
|---|---|
| `wa_send_image` | `file_path` OR `url` + optional `caption` |
| `wa_send_video` | same, `video_note: true` for round video notes |
| `wa_send_audio` | `ptt: true` (default) = voice note with waveform |
| `wa_send_document` | any file, with filename |
| `wa_send_sticker` | PNG/JPG/WebP → auto sticker |
| `wa_send_location` | lat/long pin |
| `wa_send_contact` | vCard |
| `wa_send_poll` | 2–12 options, optional multi-select |

URL media is the killer combo: generate an image (any image API), pass its URL
directly — "generate a logo and WhatsApp it to me" works end-to-end.

## After sending

- `wa_edit_message` / `wa_delete_message` — need the `message_id` from the send result
- `wa_pin_message` — pin it in the chat
- `wa_react` — emoji reaction (emoji unicode, not a tool name)

## Forwarding & reading

- `wa_read_messages` — recent messages of a chat (on-disk store; messages arrive
  while the session is connected)
- `wa_search_messages` — keyword search across ALL chats
- `wa_forward_message` — native forward (no re-upload)

## Guardrails

- Never mass-message people who didn't ask to hear from the account
- One send per tool call; the server paces automatically
- If a send fails with a cap error, report it — do not retry in a loop
