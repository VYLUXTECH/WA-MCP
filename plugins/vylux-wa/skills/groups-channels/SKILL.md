---
name: groups-channels
description: Manage WhatsApp groups and Channels (newsletters) — create, rename, set descriptions and admin-only modes, add/remove/promote members, handle join requests, get invite links, set disappearing messages, create and post to Channels with pictures. Use when the user asks to create or manage a WhatsApp group or Channel, post an update to followers, or handle group members.
---

# Groups & Channels

## Groups

- `wa_list_groups` — all groups with JIDs + member counts (JIDs look like
  `120363...@g.us` — use them as `to` everywhere)
- `wa_group_create` — create a group; the response shows who actually joined
- `wa_group_rename` / `wa_group_set_description` / `wa_group_settings`
  (`announce` = only admins post, `locked` = only admins edit info)
- `wa_group_participants` — add / remove / promote / demote (admin required)
- `wa_group_requests` — approve/reject join requests
- `wa_group_invite_link` — get the join link
- `wa_group_ephemeral` — disappearing messages: off / 24h / 7d / 90d
- `wa_group_join` — join via chat.whatsapp.com link
- `wa_group_leave`, `wa_group_metadata`

## Channels (newsletters)

- `wa_create_channel` → then `wa_set_channel_picture`
- `wa_post_channel` — text or image update to all followers
- `wa_channel_info` — resolve an invite link (name + follower count)
- `wa_channel_subscribers` — count (WhatsApp never exposes identities)
- `wa_channel_fetch_messages` — recent posts (for moderation/automation)
- `wa_channel_subscription` — follow/unfollow/mute other channels
- `wa_channel_delete` — PERMANENT, owner only. Always confirm with the user first.

## Etiquette

Channels are one-to-many broadcasts — followers can't reply. Groups are
conversations. Don't post channel content into groups or vice versa without asking.
