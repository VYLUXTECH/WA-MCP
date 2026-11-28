#!/usr/bin/env node
'use strict';
/*
 * WhatsApp MCP server (Baileys session edition)
 * ----------------------------------------------
 * Gives any MCP-capable agent controlled access to a WhatsApp account:
 * status, chats, groups, 1:1/group messaging and CHANNEL (newsletter)
 * posting — using a Baileys session the owner pairs once.
 *
 * Transport: stdio (standard MCP). Logs go to stderr only.
 *
 * Env:
 *   WA_SESSION_DIR    session folder        (default ./session)
 *   WA_PHONE_NUMBER   number for pairing-code login, e.g. 923001234567
 *   WA_AUTOCONNECT    '0' = offline test mode (no WhatsApp connection)
 *   WA_SEND_ALLOWLIST comma list of JIDs/numbers allowed as send targets.
 *                     Empty = allow all (owner's responsibility).
 *   WA_OWNER_NUMBER   owner number; reported in wa_status.
 */
const fs = require('fs');
const path = require('path');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');
const wa = process.env.WA_MERGED === '1' ? require('./wa-merged') : require('./wa');

const AUDIT_FILE = path.join(__dirname, '..', 'audit.log');
function audit(action, detail) {
  try { fs.appendFileSync(AUDIT_FILE, JSON.stringify({ t: new Date().toISOString(), action, detail }) + '\n'); } catch (_) {}
}
const ALLOW = (process.env.WA_SEND_ALLOWLIST || '').split(',').map((s) => s.trim()).filter(Boolean);
function checkTarget(jid) {
  if (ALLOW.length === 0) return;
  const num = String(jid).split('@')[0];
  const ok = ALLOW.some((a) => a === jid || a.replace(/\D/g, '') === num);
  if (!ok) throw new Error('Target ' + jid + ' is not in WA_SEND_ALLOWLIST.');
}
const ok = (obj) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: 'Error: ' + (e && e.message ? e.message : String(e)) }] });

// find a stored message by chat + message id (uses the VYLUX message store)
function findMessage(jid, messageId) {
  const msgs = wa.getStoreMessages(jid, 200);
  return msgs.find(m => m.key && m.key.id === messageId) || null;
}
const normJid = (t) => {
  t = String(t || '').trim();
  if (t.endsWith('@s.whatsapp.net') || t.endsWith('@g.us') || t.endsWith('@newsletter')) return t;
  const digits = t.replace(/\D/g, '');
  return digits + '@s.whatsapp.net';
};

function buildServer() {
const server = new McpServer({ name: 'vylux-wa-mcp', version: '4.0.0' });
// WA_ALLOWED_TOOLS — comma-separated allowlist (e.g. "wa_status,wa_send_text,wa_list_chats").
// Unlisted tools are simply not exposed to the AI client. Empty/unset = all tools.
const ALLOWED = (process.env.WA_ALLOWED_TOOLS || '').split(',').map(t => t.trim()).filter(Boolean);
const _tool = server.tool.bind(server);
if (ALLOWED.length) {
  server.tool = (name, ...rest) => {
    if (!ALLOWED.includes(name)) return server;
    return _tool(name, ...rest);
  };
}

server.tool('wa_status', 'Connection status of the WhatsApp session (connected account, pairing state, chats known).',
  { profile: z.string().optional().describe('Profile name (v3 multi-number). Omit = active profile') },
  async ({ profile }) => ok(Object.assign(wa.getStatus(profile), { owner_number: process.env.WA_OWNER_NUMBER || undefined, profiles: wa.listProfiles().map(p => ({ name: p.profile, status: p.status, active: p.active })) })));

server.tool('wa_profile_picture', 'Get the current WhatsApp profile picture URL for a JID (user, group or channel). Returns null when the target has no picture or it is private.',
  { jid: z.string().describe('Full JID ...@s.whatsapp.net / ...@g.us / ...@newsletter, or a phone number') },
  async ({ jid }) => {
    const s = wa.requireSock();
    const target = normJid(jid);
    let url = null;
    try { url = await s.profilePictureUrl(target, 'image'); } catch (_) { url = null; }
    audit('profile_picture', { jid: target, found: !!url });
    return ok({ jid: target, url: url || null });
  });

server.tool('wa_autoreply', 'View or configure the business auto-responder for incoming DMs (never groups). Reply once per sender per cooldown; different text inside/outside business hours.',
  {
    enabled: z.boolean().optional().describe('Turn the auto-responder on/off'),
    inside: z.string().optional().describe('Reply text during business hours'),
    outside: z.string().optional().describe('Reply text outside business hours'),
    start_hour: z.number().int().min(0).max(23).optional().describe('Business hours start (local hour)'),
    end_hour: z.number().int().min(0).max(24).optional().describe('Business hours end (local hour)'),
    cooldown_h: z.number().min(0.5).max(72).optional().describe('Hours before the same sender gets the auto-reply again'),
  },
  async (patch) => {
    const file = path.join(__dirname, 'autoreply.json');
    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) {}
    for (const k of ['enabled', 'inside', 'outside', 'start_hour', 'end_hour', 'cooldown_h']) {
      if (patch[k] !== undefined) cfg[k] = patch[k];
    }
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
    audit('autoreply', { enabled: cfg.enabled });
    return ok(cfg);
  });

server.tool('wa_update_profile', 'Update the connected number\'s profile: name (max 25), status/about (max 139) and/or profile picture (local file path). Pass only the fields to change.',
  {
    name: z.string().max(25).optional().describe('New profile name'),
    status: z.string().max(139).optional().describe('New About/status text'),
    picture_path: z.string().optional().describe('Absolute path to a local image file for the profile picture'),
    remove_picture: z.boolean().optional().describe('Remove the profile picture instead'),
  },
  async ({ name, status, picture_path, remove_picture }) => {
    const s = wa.requireSock();
    const out = {};
    if (name) { await s.updateProfileName(name); out.name = name; }
    if (status !== undefined && status !== null) { await s.updateProfileStatus(status); out.status = status; }
    if (remove_picture) { await s.removeProfilePicture(s.user.id); out.picture = 'removed'; }
    else if (picture_path) {
      const buf = fs.readFileSync(picture_path);
      await s.updateProfilePicture(s.user.id, buf);
      out.picture = 'updated (' + buf.length + ' bytes)';
    }
    audit('update_profile', out);
    return ok({ updated: out });
  });

// ───────────────────────── VYLUX TECH upgrades (v2.0) ─────────────────────────

server.tool('wa_typing', 'Show a typing indicator ("composing…") or recording indicator in a chat for ~5s. Makes bot replies feel human; also fires automatically before AI auto-replies.',
  { to: z.string().describe('Phone number, group JID or channel JID'),
    mode: z.enum(['composing', 'recording', 'paused']).optional().describe('composing = typing text, recording = recording voice, paused = stop indicators') },
  async ({ to, mode }) => {
    const s = wa.requireSock();
    await s.sendPresenceUpdate(mode || 'composing', normJid(to));
    audit('typing', { to: normJid(to), mode: mode || 'composing' });
    return ok({ sent: true, mode: mode || 'composing' });
  });

server.tool('wa_send_sticker', 'Send a local image file as a WhatsApp sticker (auto-converts to webp 512x512). Works on any chat.',
  { to: z.string().describe('Phone number, group JID or channel JID'),
    file: z.string().optional().describe('Absolute path to a PNG/JPG/WebP image'),
    url: z.string().optional().describe('Image URL to fetch and convert (alternative to file)') },
  async ({ to, file }) => {
    const s = wa.requireSock();
    if (!file && !url) return fail('need file or url');
    const buf = file ? fs.readFileSync(file) : await wa.fetchBufferFromUrl(url);
    const jid = normJid(to);
    const r = await s.sendMessage(jid, { sticker: buf });
    audit('send_sticker', { to: jid, file });
    return ok({ sent: true, to: jid, message_id: r && r.key && r.key.id });
  });

server.tool('wa_download_media', 'Download the media (image/video/audio/document/sticker) from a recent incoming or outgoing message in a chat and save it to a local file.',
  { chat: z.string().describe('Phone number or group JID the message is in'),
    message_id: z.string().describe('Message id (stanzaId) — find it via wa_read_messages'),
    out_path: z.string().optional().describe('Where to save the file (default: ./downloads/<message_id>)') },
  async ({ chat, message_id, out_path }) => {
    const s = wa.requireSock();
    const jid = normJid(chat);
    const store = wa.getChats && wa.getChats(); // touch store to keep it warm
    const msg = findMessage(jid, message_id);
    if (!msg) return fail('message not found in the local store — it must have arrived while this session was connected');
    const { downloadMediaMessage } = require('@whiskeysockets/baileys');
    const buf = await downloadMediaMessage(msg, 'buffer', { logger: { level: 'silent', child: () => ({ level: 'silent' }) }, reuploadRequest: s.updateMediaMessage });
    const dir = path.join(__dirname, '..', 'downloads');
    fs.mkdirSync(dir, { recursive: true });
    const out = out_path || path.join(dir, String(message_id).replace(/[^A-Za-z0-9_-]/g, '_'));
    fs.writeFileSync(out, buf);
    audit('download_media', { chat: jid, message_id, bytes: buf.length });
    return ok({ saved: out, bytes: buf.length });
  });

server.tool('wa_privacy', 'View or change this number\'s privacy settings: last seen, online status, profile photo, about/status, read receipts, who can add you to groups.',
  { setting: z.enum(['lastseen', 'online', 'photo', 'status', 'readreceipts', 'groupadd']).optional().describe('Which setting to change (omit = just view all)'),
    value: z.string().optional().describe('New value: all | contacts | nobody (lastseen/photo/status) · all | match_last_seen (online) · all | none (readreceipts) · all | contacts | contact_blacklist | none (groupadd)') },
  async ({ setting, value }) => {
    const s = wa.requireSock();
    if (!setting) return ok(await s.fetchPrivacySettings(true));
    const v = value;
    const map = {
      lastseen: () => s.updateLastSeenPrivacy(v),
      online: () => s.updateOnlinePrivacy(v),
      photo: () => s.updateProfilePicturePrivacy(v),
      status: () => s.updateStatusPrivacy(v),
      readreceipts: () => s.updateReadReceiptsPrivacy(v),
      groupadd: () => s.updateGroupsAddPrivacy(v),
    };
    if (!map[setting]) return fail('unknown setting: ' + setting);
    await map[setting]();
    audit('privacy', { setting, value: v });
    return ok({ changed: setting, value: v, current: await s.fetchPrivacySettings(true) });
  });

server.tool('wa_health', 'Health snapshot: uptime, send/receive counters, auto-reply stats, pacing state. Handy for monitoring.',
  {}, async () => ok(wa.getStats()));

server.tool('wa_read_messages', 'Read recent messages from the on-disk store for one chat (DM or group). Messages are stored as they arrive while this session is connected — includes sender, text, media flags and message ids.',
  { chat: z.string().describe('Phone number or group JID'),
    limit: z.number().int().min(1).max(200).optional().describe('How many recent messages (default 20)') },
  async ({ chat, limit }) => {
    const jid = normJid(chat);
    const msgs = wa.getStoreMessages(jid, limit || 20);
    const rows = msgs.map(m => {
      const mm = m.message || {};
      const text = mm.conversation || (mm.extendedTextMessage && mm.extendedTextMessage.text) || '';
      const media = Object.keys(mm).find(k => /Message$/.test(k) && k !== 'extendedTextMessage') || null;
      return {
        id: m.key.id, from: m.key.fromMe ? 'me' : (m.key.participant || jid),
        text: text || null, media_type: media, timestamp: m.messageTimestamp,
      };
    });
    return ok({ chat: jid, count: rows.length, messages: rows });
  });

server.tool('wa_forward_message', 'Forward a stored message natively to another chat (no download/re-upload — WhatsApp-native forward).',
  { chat: z.string().describe('Chat the original message is in'),
    message_id: z.string().describe('Message id — find it via wa_read_messages'),
    to: z.string().describe('Destination: phone number, group JID or channel JID') },
  async ({ chat, message_id, to }) => {
    const s = wa.requireSock();
    const msg = findMessage(normJid(chat), message_id);
    if (!msg) return fail('message not found in the store — it must have arrived while this session was connected');
    const dst = normJid(to);
    const r = await s.sendMessage(dst, { forward: msg });
    audit('forward', { from: chat, message_id, to: dst });
    return ok({ forwarded: true, to: dst, message_id: r && r.key && r.key.id });
  });

const zapoCalls = require('./zapo-calls');

server.tool('wa_calls', 'Status of the REAL voice-call layer (zapo-js): connected device, call policy, totals and the 10 most recent calls. Enable with WA_ENABLE_CALLS=true.',
  {}, async () => ok(zapoCalls.status()));

server.tool('wa_calls_pair', 'Pair the CALLS device (zapo-js runs as a second linked device so real voice calls work alongside Baileys messaging). Returns a pairing code to enter on the phone.',
  { phone: z.string().describe('Your WhatsApp number, international format without +') },
  async ({ phone }) => ok(await zapoCalls.pair(phone)));

server.tool('wa_call_action', 'Accept, reject or end a WhatsApp call by id (or "latest"). Incoming-call handling follows WA_CALL_POLICY (reject|ignore|accept).',
  { call_id: z.string().describe('Call id from wa_calls, or "latest"'),
    action: z.enum(['accept', 'reject', 'end']).describe('What to do with the call') },
  async ({ call_id, action }) => ok(await zapoCalls.action(call_id, action)));

server.tool('wa_send_audio', 'Send an audio file as a voice note (push-to-talk, with waveform) or as a regular audio message.',
  { to: z.string().describe('Phone number, group JID or channel JID'),
    file: z.string().optional().describe('Absolute path to an audio file (opus/ogg recommended for voice notes, mp3/m4a for audio)'),
    url: z.string().optional().describe('Audio URL to fetch and send (alternative to file)'),
    ptt: z.boolean().optional().describe('true = send as a voice note (push-to-talk), default true'),
    duration: z.number().int().optional().describe('Duration in seconds (shown in the bubble)') },
  async ({ to, file, ptt, duration }) => {
    const s = wa.requireSock();
    const jid = normJid(to);
    if (!file && !url) return fail('need file or url');
    const buf = file ? fs.readFileSync(file) : await wa.fetchBufferFromUrl(url);
    const payload = { audio: buf, ptt: ptt !== false, mimetype: 'audio/ogg; codecs=opus' };
    if (duration) payload.duration = duration;
    const r = await s.sendMessage(jid, payload);
    audit('send_audio', { to: jid, file, ptt: ptt !== false });
    return ok({ sent: true, to: jid, message_id: r && r.key && r.key.id });
  });

server.tool('wa_send_video', 'Send a video file with an optional caption (can send as a round video note).',
  { to: z.string().describe('Phone number, group JID or channel JID'),
    file: z.string().optional().describe('Absolute path to an mp4 video'),
    url: z.string().optional().describe('Video URL to fetch and send (alternative to file)'),
    caption: z.string().optional().describe('Caption text'),
    video_note: z.boolean().optional().describe('true = send as a round video note (like a voice note but video)') },
  async ({ to, file, caption, video_note }) => {
    const s = wa.requireSock();
    const jid = normJid(to);
    if (!file && !url) return fail('need file or url');
    const buf = file ? fs.readFileSync(file) : await wa.fetchBufferFromUrl(url);
    const payload = { video: buf, caption: caption || undefined, mimetype: 'video/mp4' };
    if (video_note) { payload.ptt = false; payload.round = true; }
    const r = await s.sendMessage(jid, payload);
    audit('send_video', { to: jid, file });
    return ok({ sent: true, to: jid, message_id: r && r.key && r.key.id });
  });

server.tool('wa_search_messages', 'Search every stored message across ALL chats (the on-disk store) by keyword. Returns chat, sender, text and message id — great for "what did John say about X".',
  { query: z.string().describe('Text to search for (case-insensitive)'),
    limit: z.number().int().min(1).max(50).optional().describe('Max results (default 10)') },
  async ({ query, limit }) => {
    const q = query.toLowerCase();
    const dir = path.join(process.env.WA_SESSION_DIR || path.join(__dirname, '..', 'session'), 'store');
    if (!fs.existsSync(dir)) return ok({ results: [], note: 'store empty — messages are stored while the session is connected' });
    const out = [];
    for (const chat of fs.readdirSync(dir)) {
      const cdir = path.join(dir, chat);
      for (const f of fs.readdirSync(cdir).sort().reverse()) {
        try {
          const m = JSON.parse(fs.readFileSync(path.join(cdir, f), 'utf8'));
          const mm = m.message || {};
          const text = mm.conversation || (mm.extendedTextMessage && mm.extendedTextMessage.text) || '';
          if (text && text.toLowerCase().includes(q)) {
            out.push({ chat: chat.replace(/_/g, '@').replace(/@s@whatsapp@net/, '@s.whatsapp.net').replace(/@g@us/, '@g.us'),
              id: m.key.id, from: m.key.fromMe ? 'me' : (m.key.participant || chat), text: text.slice(0, 200) });
            if (out.length >= (limit || 10)) break;
          }
        } catch (_) {}
      }
      if (out.length >= (limit || 10)) break;
    }
    return ok({ query, count: out.length, results: out });
  });

server.tool('wa_contacts_check', 'Check which phone numbers are registered on WhatsApp before messaging them (prevents failed sends).',
  { numbers: z.array(z.string()).describe('Phone numbers in international format, no +') },
  async ({ numbers }) => {
    const s = wa.requireSock();
    const res = await s.onWhatsApp(...numbers.map(n => String(n).replace(/\D/g, '')));
    return ok({ checked: numbers.length, results: res.map(r => ({ number: r.jid && r.jid.split('@')[0], on_whatsapp: r.exists, jid: r.jid })) });
  });

server.tool('wa_blocklist', 'List everyone this number has blocked.',
  {}, async () => {
    const s = wa.requireSock();
    const r = await s.fetchBlocklist();
    return ok({ blocked: (r && r.blocklist) || [] });
  });

server.tool('wa_business_profile', 'Fetch the WhatsApp Business profile of a contact or your own number (description, website, email, address, business hours when set).',
  { jid: z.string().optional().describe('Phone number or JID (omit = your own business profile)') },
  async ({ jid }) => {
    const s = wa.requireSock();
    const target = jid ? normJid(jid) : s.user.id;
    const r = await s.getBusinessProfile(target);
    return ok({ jid: target, profile: r || null, note: r ? null : 'not a business account (or no profile set)' });
  });

server.tool('wa_fetch_status', 'Read a contact\'s About text (the "status" line under their name).',
  { jid: z.string().describe('Phone number or JID') },
  async ({ jid }) => {
    const s = wa.requireSock();
    const r = await s.fetchStatus(normJid(jid));
    const first = r && r[0];
    return ok({ jid: normJid(jid), about: first && first.status || null });
  });

server.tool('wa_dm_ephemeral', 'Turn disappearing messages on/off for a DM: off, 24h, 7 days or 90 days.',
  { chat: z.string().describe('Phone number or JID'),
    duration: z.enum(['off', '24h', '7d', '90d']).describe('Disappearing timer') },
  async ({ chat, duration }) => {
    const s = wa.requireSock();
    const jid = normJid(chat);
    const seconds = { off: 0, '24h': 86400, '7d': 604800, '90d': 7776000 }[duration];
    await s.sendMessage(jid, { ephemeralExpiration: seconds, ephemeral: true });
    audit('dm_ephemeral', { chat: jid, duration });
    return ok({ chat: jid, disappearing: duration, seconds });
  });

server.tool('wa_call_policy', 'Change how incoming WhatsApp calls are handled at runtime: reject (auto-decline), ignore (just log), or accept (answer). Requires the calls layer enabled.',
  { policy: z.enum(['reject', 'ignore', 'accept']).describe('New call policy') },
  async ({ policy }) => {
    const zapoCalls = require('./zapo-calls');
    zapoCalls._state.policy = policy;
    return ok(Object.assign(zapoCalls.status(), { changed: policy }));
  });

server.tool('wa_logout', 'Unlink this session from the WhatsApp account (the linked device is removed on the phone too). Requires confirm: true.',
  { confirm: z.boolean().describe('Must be true to actually log out') },
  async ({ confirm }) => {
    if (!confirm) return fail('refused: pass confirm=true to unlink this session');
    const s = wa.requireSock();
    await s.logout();
    audit('logout', {});
    return ok({ logged_out: true, note: 'session unlinked — pair again with npm run pair or wa_qr' });
  });

server.tool('wa_webhook', 'Register or clear an HTTP webhook URL. Every incoming message is POSTed there as JSON (event, chat, from, text, media_type, id) — build your own bots on top. Requires confirm to set.',
  { url: z.string().optional().describe('The webhook URL (https recommended). Omit to just view the current one'),
    clear: z.boolean().optional().describe('Remove the webhook'),
    confirm: z.boolean().optional().describe('Must be true when setting a URL') },
  async ({ url, clear, confirm }) => {
    const f = path.join(__dirname, 'webhook.json');
    if (clear) { try { fs.unlinkSync(f); } catch (_) {} return ok({ webhook: 'cleared' }); }
    if (!url) {
      try { return ok(JSON.parse(fs.readFileSync(f, 'utf8'))); } catch (_) { return ok({ webhook: null }); }
    }
    if (!/^https?:\/\//.test(url)) return fail('url must start with http:// or https://');
    if (!confirm) return fail('refused: pass confirm=true to set a webhook');
    fs.writeFileSync(f, JSON.stringify({ url, set_at: new Date().toISOString() }, null, 2));
    audit('webhook', { url });
    return ok({ webhook: url, note: 'every incoming message will now be POSTed there as JSON' });
  });

// ───────────────────── v2.2: rules engine, owner notify, handoff ─────────────────────

server.tool('wa_rule_add', 'Add an auto-reply rule: when an incoming DM matches keywords, reply with fixed text (checked before the AI/static reply) and optionally alert the owner. match_all=false = ANY keyword hits.',
  { name: z.string().optional().describe('Short rule name (shown in owner alerts)'),
    keywords: z.array(z.string()).min(1).describe('Keywords to match (lowercase, substring match)'),
    reply: z.string().optional().describe('Text to reply with'),
    match_all: z.boolean().optional().describe('true = ALL keywords must hit; false (default) = any'),
    notify_owner: z.boolean().optional().describe('Also send this message to WA_OWNER_NUMBER') },
  async ({ name, keywords, reply, match_all, notify_owner }) => {
    if (!reply && !notify_owner) return fail('rule needs a reply or notify_owner=true (or both)');
    let c; try { c = JSON.parse(fs.readFileSync(path.join(__dirname, 'rules.json'), 'utf8')); } catch (_) { c = { rules: [], vips: [], handoff_minutes: 120, handoff: {} }; }
    c.rules = c.rules || [];
    const rule = { id: 'r' + Date.now().toString(36), name: name || 'untitled', keywords, reply: reply || null, match_all: !!match_all, notify_owner: !!notify_owner };
    c.rules.push(rule);
    fs.writeFileSync(path.join(__dirname, 'rules.json'), JSON.stringify(c, null, 2));
    audit('rule_add', rule);
    return ok({ added: rule, total: c.rules.length });
  });

server.tool('wa_rule_list', 'List all auto-reply rules, VIP numbers and handoff settings.',
  {}, async () => {
    let c; try { c = JSON.parse(fs.readFileSync(path.join(__dirname, 'rules.json'), 'utf8')); } catch (_) { c = { rules: [], vips: [], handoff_minutes: 120, handoff: {} }; }
    return ok({ rules: c.rules || [], vips: c.vips || [], handoff_minutes: c.handoff_minutes || 120, paused_chats: Object.keys(c.handoff || {}).length });
  });

server.tool('wa_rule_delete', 'Delete an auto-reply rule by id (see wa_rule_list).',
  { rule_id: z.string().describe('Rule id from wa_rule_list') },
  async ({ rule_id }) => {
    let c; try { c = JSON.parse(fs.readFileSync(path.join(__dirname, 'rules.json'), 'utf8')); } catch (_) { return fail('no rules file'); }
    const before = (c.rules || []).length;
    c.rules = (c.rules || []).filter(r => r.id !== rule_id);
    if (c.rules.length === before) return fail('rule not found: ' + rule_id);
    fs.writeFileSync(path.join(__dirname, 'rules.json'), JSON.stringify(c, null, 2));
    audit('rule_delete', { rule_id });
    return ok({ deleted: rule_id, remaining: c.rules.length });
  });

server.tool('wa_vip_add', 'Mark a number as VIP — their messages always trigger an owner notification (WA_OWNER_NUMBER).',
  { number: z.string().describe('Phone number, international format without +'),
    remove: z.boolean().optional().describe('true = remove from VIP list instead') },
  async ({ number, remove }) => {
    let c; try { c = JSON.parse(fs.readFileSync(path.join(__dirname, 'rules.json'), 'utf8')); } catch (_) { c = { rules: [], vips: [], handoff_minutes: 120, handoff: {} }; }
    c.vips = c.vips || [];
    const num = String(number).replace(/\D/g, '');
    if (remove) {
      c.vips = c.vips.filter(v => String(v).replace(/\D/g, '') !== num);
    } else if (!c.vips.includes(num)) c.vips.push(num);
    fs.writeFileSync(path.join(__dirname, 'rules.json'), JSON.stringify(c, null, 2));
    audit('vip', { number: num, remove: !!remove });
    return ok({ vips: c.vips, removed: !!remove });
  });

server.tool('wa_handoff', 'Pause or resume ALL automation (rules, AI/static auto-reply) for one chat — or set how long a manual owner reply pauses a chat. Use when a human takes over the conversation.',
  { chat: z.string().optional().describe('Chat to pause/resume (omit with action=set_minutes)'),
    action: z.enum(['pause', 'resume', 'set_minutes']).describe('pause = stop automation for this chat, resume = re-enable, set_minutes = change the auto-pause duration after a manual owner reply'),
    minutes: z.number().optional().describe('For set_minutes: pause duration (default 120)') },
  async ({ chat, action, minutes }) => {
    let c; try { c = JSON.parse(fs.readFileSync(path.join(__dirname, 'rules.json'), 'utf8')); } catch (_) { c = { rules: [], vips: [], handoff_minutes: 120, handoff: {} }; }
    c.handoff = c.handoff || {};
    if (action === 'set_minutes') {
      c.handoff_minutes = minutes || 120;
    } else {
      if (!chat) return fail('chat is required for pause/resume');
      const jid = normJid(chat);
      if (action === 'pause') c.handoff[jid] = Date.now() + 365 * 24 * 3600 * 1000; // far future
      else delete c.handoff[jid];
    }
    fs.writeFileSync(path.join(__dirname, 'rules.json'), JSON.stringify(c, null, 2));
    audit('handoff', { chat, action, minutes });
    return ok({ action, chat: chat || null, handoff_minutes: c.handoff_minutes, paused_chats: Object.keys(c.handoff).length });
  });

// ───────────────────── v2.3: status posting, poll votes, live location ─────────────────────

server.tool('wa_post_status', 'Post a WhatsApp Status (story) — text, an image or a video. Visible to your status contacts for 24h.',
  { text: z.string().optional().describe('Text status (omit if file/url given)'),
    file: z.string().optional().describe('Absolute path to an image or video'),
    url: z.string().optional().describe('Media URL to fetch and post (alternative to file)'),
    caption: z.string().optional().describe('Caption for image/video statuses'),
    font: z.number().int().optional().describe('Text font style index (0-7) for text statuses'),
    color: z.number().int().optional().describe('Text background color (ABGR int) for text statuses') },
  async ({ text, file, url, caption, font, color }) => {
    const s = wa.requireSock();
    if (!text && !file && !url) return fail('need text, file or url');
    let msg;
    if (text) {
      msg = { text, font: font || 0, backgroundColor: color || 0 };
    } else {
      if (!file && !url) return fail('need file or url for media status');
      const buf = file ? fs.readFileSync(file) : await wa.fetchBufferFromUrl(url);
      const isVideo = /\.mp4$|\.mov$|\.3gp$/i.test(file || url || '');
      msg = isVideo ? { video: buf, caption: caption || undefined } : { image: buf, caption: caption || undefined };
    }
    const r = await s.sendMessage('status@broadcast', msg);
    audit('post_status', { type: text ? 'text' : (msg.video ? 'video' : 'image') });
    return ok({ posted: true, message_id: r && r.key && r.key.id });
  });

server.tool('wa_poll_list', 'Find recent poll messages in the store (across all chats) so you can vote with wa_poll_vote.',
  { limit: z.number().int().min(1).max(30).optional().describe('Max results (default 10)') },
  async ({ limit }) => {
    const dir = path.join(process.env.WA_SESSION_DIR || path.join(__dirname, '..', 'session'), 'store');
    if (!fs.existsSync(dir)) return ok({ polls: [], note: 'store empty' });
    const out = [];
    for (const chat of fs.readdirSync(dir)) {
      for (const f of fs.readdirSync(path.join(dir, chat)).sort().reverse()) {
        try {
          const m = JSON.parse(fs.readFileSync(path.join(dir, chat, f), 'utf8'));
          const mm = m.message || {};
          const poll = mm.pollCreationMessage || mm.pollCreationMessageV2 || mm.pollCreationMessageV3;
          if (poll) out.push({
            chat: chat.replace(/_/g, '@').replace(/@s@whatsapp@net/, '@s.whatsapp.net').replace(/@g@us/, '@g.us'),
            message_id: m.key.id, question: poll.pollName || poll.name || '',
            options: (poll.options || []).map(o => o.optionName || o.name).filter(Boolean),
            selectable: poll.selectableCount ?? 1,
            secret_present: !!(mm.messageContextInfo && mm.messageContextInfo.messageSecret),
          });
          if (out.length >= (limit || 10)) break;
        } catch (_) {}
      }
      if (out.length >= (limit || 10)) break;
    }
    return ok({ polls: out });
  });

server.tool('wa_poll_vote', 'Cast an E2EE vote on a poll (multi-select respected). Finds the poll in the store, validates options, encrypts the vote exactly the way WhatsApp expects.',
  { chat: z.string().describe('Chat the poll is in'),
    message_id: z.string().describe('Poll message id (from wa_poll_list or wa_read_messages)'),
    options: z.array(z.string()).min(1).describe('Option name(s) to select — must match the poll options exactly') },
  async ({ chat, message_id, options }) => {
    const jid = normJid(chat);
    const msg = findMessage(jid, message_id);
    if (!msg) return fail('poll message not found in the store');
    const s = wa.requireSock();
    const mm = msg.message || {};
    const poll = mm.pollCreationMessage || mm.pollCreationMessageV2 || mm.pollCreationMessageV3;
    if (!poll) return fail('that message is not a poll');
    const secret = mm.messageContextInfo && mm.messageContextInfo.messageSecret;
    if (!secret) return fail('poll secret missing — cannot vote E2EE (poll too old or not stored fully)');
    const valid = (poll.options || []).map(o => o.optionName || o.name);
    for (const opt of options) if (!valid.includes(opt)) return fail('unknown option: ' + opt + ' (valid: ' + valid.join(', ') + ')');
    if (options.length > (poll.selectableCount ?? 1)) return fail('this poll allows at most ' + (poll.selectableCount ?? 1) + ' selection(s)');

    const { proto, jidNormalizedUser } = require('@whiskeysockets/baileys');
    const crypto = require('crypto');
    const key = msg.key;
    const me = jidNormalizedUser(s.user.id);
    const pollCreatorJid = key.fromMe ? me : jidNormalizedUser(key.participant || key.remoteJid);
    const pollMsgId = key.id;
    const voterJid = me;
    const sign = Buffer.concat([
      Buffer.from(pollMsgId), Buffer.from(pollCreatorJid), Buffer.from(voterJid),
      Buffer.from('Poll Vote'), new Uint8Array([1]),
    ]);
    const secretBuf = typeof secret === 'string' ? Buffer.from(secret, 'base64') : Buffer.from(secret);
    const key0 = crypto.createHmac('sha256', new Uint8Array(32)).update(secretBuf).digest();
    const encKey = crypto.createHmac('sha256', key0).update(sign).digest();
    const aad = Buffer.from(pollMsgId + '\u0000' + voterJid);
    const voteBytes = proto.Message.PollVoteMessage.encode({
      selectedOptions: options.map(o => crypto.createHash('sha256').update(o).digest()),
    }).finish();
    const encIv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', encKey, encIv);
    cipher.setAAD(aad);
    const encPayload = Buffer.concat([cipher.update(voteBytes), cipher.final(), cipher.getAuthTag()]);
    await s.relayMessage(jid, {
      pollUpdateMessage: {
        pollCreationMessageKey: { remoteJid: key.remoteJid || jid, id: pollMsgId, fromMe: !!key.fromMe, participant: key.participant || undefined },
        vote: { encPayload, encIv },
        senderTimestampMs: Date.now(),
      },
    }, {});
    audit('poll_vote', { chat: jid, poll: pollMsgId, options });
    return ok({ voted: true, chat: jid, poll_message_id: pollMsgId, options });
  });

server.tool('wa_live_location', 'Share live (moving) location in a chat: start a live session, push coordinate updates, or stop it. Updates should be sent every ~30s while active.',
  { chat: z.string().describe('Phone number or group JID'),
    action: z.enum(['start', 'update', 'stop']).describe('start = begin sharing, update = push new coordinates (needs message_id), stop = end sharing (needs message_id)'),
    latitude: z.number().optional().describe('Latitude (start/update)'),
    longitude: z.number().optional().describe('Longitude (start/update)'),
    message_id: z.string().optional().describe('The id returned by start — required for update/stop'),
    caption: z.string().optional().describe('Optional caption on the initial pin') },
  async ({ chat, action, latitude, longitude, message_id, caption }) => {
    const s = wa.requireSock();
    const jid = normJid(chat);
    if (action === 'start') {
      if (latitude === undefined || longitude === undefined) return fail('latitude and longitude required to start');
      const r = await s.sendMessage(jid, { location: { degreesLatitude: latitude, degreesLongitude: longitude, isLive: true, caption: caption || undefined } });
      return ok({ started: true, chat: jid, message_id: r && r.key && r.key.id, note: 'push updates every ~30s with wa_live_location action=update' });
    }
    if (!message_id) return fail('message_id (from start) is required for update/stop');
    if (action === 'update') {
      if (latitude === undefined || longitude === undefined) return fail('latitude and longitude required to update');
      const key = { remoteJid: jid, id: message_id, fromMe: true };
      const r = await s.sendMessage(jid, { location: { degreesLatitude: latitude, degreesLongitude: longitude, isLive: true }, liveLocationKey: key });
      return ok({ updated: true, chat: jid });
    }
    // stop: delete the original live location message
    await s.sendMessage(jid, { delete: { remoteJid: jid, id: message_id, fromMe: true } });
    audit('live_location_stop', { chat: jid });
    return ok({ stopped: true, chat: jid });
  });

// ───────────────────── v3.0: multi-number profiles ─────────────────────

server.tool('wa_profile_list', 'List every connected WhatsApp number (profile) in this server: status, which is active, chats known. All profiles run in parallel.',
  {}, async () => ok({ active: wa.activeProfile(), profiles: wa.listProfiles() }));

server.tool('wa_profile_add', 'Add + pair ANOTHER WhatsApp number as a new profile (its own linked device, pacing budget and store). Returns a pairing code — enter it on that phone.',
  { name: z.string().describe('Short profile name (letters/digits/-/_), e.g. "sales" or "support"'),
    phone: z.string().describe('That number in international format, no +') },
  async ({ name, phone }) => {
    if (!/^[a-z0-9_-]{1,24}$/i.test(name)) return fail('profile name: letters, digits, - and _ only (max 24)');
    if (name === 'default') return fail('use a different name — "default" is the main number');
    const sess = wa.getProfile(name);
    sess.phone = String(phone).replace(/\D/g, '');
    await sess.connect();
    await new Promise(r => setTimeout(r, 3000));
    audit('profile_add', { name, phone: sess.phone });
    return ok({ added: name, phone: sess.phone, status: sess.status, pairing_code: sess.pairingCode || null,
      note: sess.pairingCode ? 'enter ' + sess.pairingCode + ' on that phone within ~60s (Linked devices → Link with phone number)' : 'check wa_profile_list for the code/status' });
  });

server.tool('wa_profile_switch', 'Switch the ACTIVE profile — all other tools (send, read, groups…) then operate on that number. Every profile stays connected in the background.',
  { name: z.string().describe('Profile name from wa_profile_list') },
  async ({ name }) => {
    const prev = wa.activeProfile();
    wa.setActiveProfile(name);
    audit('profile_switch', { from: prev, to: name });
    return ok({ switched: name, previous: prev, status: wa.getStatus(name) });
  });

server.tool('wa_profile_remove', 'Log out and delete a profile (its session files are removed). The default profile cannot be removed. Requires confirm.',
  { name: z.string().describe('Profile name to remove'),
    confirm: z.boolean().describe('Must be true') },
  async ({ name, confirm }) => {
    if (!confirm) return fail('refused: pass confirm=true to remove a profile');
    if (name === 'default') return fail('the default profile cannot be removed');
    wa.removeProfile(name);
    audit('profile_remove', { name });
    return ok({ removed: name, remaining: wa.listProfiles().map(p => p.profile) });
  });

// ───────────────────── v3.0: scheduled broadcasts ─────────────────────

const BCAST_FILE = path.join(__dirname, 'broadcasts.json');
function readBroadcasts() { try { return JSON.parse(fs.readFileSync(BCAST_FILE, 'utf8')); } catch (_) { return { items: [] }; } }
function writeBroadcasts(b) { fs.writeFileSync(BCAST_FILE, JSON.stringify(b, null, 2)); }

server.tool('wa_broadcast_schedule', 'Schedule a recurring broadcast: one message to many chats/groups on a daily or weekly schedule (or once). Paced per anti-ban rules. Runs inside this server.',
  { name: z.string().optional().describe('Broadcast name (for management)'),
    text: z.string().describe('The message to broadcast'),
    targets: z.array(z.string()).min(1).describe('Phone numbers / group JIDs (max 60, paced 1.5s apart)'),
    repeat: z.enum(['none', 'daily', 'weekly']).optional().describe('none = one-off (default), daily, weekly'),
    at: z.string().optional().describe('First send time, ISO (e.g. 2026-12-01T09:00:00+03:00) — required for daily/weekly'),
    delay_minutes: z.number().optional().describe('Or send once after N minutes (alternative to at)'),
    profile: z.string().optional().describe('Which profile/number sends it (default: active)') },
  async ({ name, text, targets, repeat, at, delay_minutes, profile }) => {
    if (repeat && repeat !== 'none' && !at) return fail('daily/weekly broadcasts need at (ISO time)');
    let when;
    if (at) { when = Date.parse(at); if (isNaN(when)) return fail('bad at time: ' + at); }
    else when = Date.now() + (delay_minutes ? delay_minutes * 60000 : 60000);
    const b = readBroadcasts();
    const id = 'b' + Date.now().toString(36);
    b.items.push({ id, name: name || 'broadcast', text, targets: targets.slice(0, 60), repeat: repeat || 'none', at: when, profile: profile || wa.activeProfile(), created: Date.now(), last_sent: null, runs: 0 });
    writeBroadcasts(b);
    audit('broadcast_schedule', { id, targets: targets.length, repeat: repeat || 'none' });
    return ok({ scheduled: true, id, targets: targets.length, repeat: repeat || 'none', next_at: new Date(when).toISOString() });
  });

server.tool('wa_broadcast_list', 'List all scheduled broadcasts.',
  {}, async () => {
    const b = readBroadcasts();
    return ok({ count: b.items.length, broadcasts: b.items.map(x => ({ id: x.id, name: x.name, targets: x.targets.length, repeat: x.repeat, next_at: new Date(x.at).toISOString(), runs: x.runs || 0, profile: x.profile })) });
  });

server.tool('wa_broadcast_cancel', 'Cancel a scheduled broadcast by id.',
  { id: z.string().describe('Broadcast id from wa_broadcast_list') },
  async ({ id }) => {
    const b = readBroadcasts();
    const before = b.items.length;
    b.items = b.items.filter(x => x.id !== id);
    if (b.items.length === before) return fail('broadcast not found: ' + id);
    writeBroadcasts(b);
    audit('broadcast_cancel', { id });
    return ok({ cancelled: id });
  });

// broadcast runner (30s tick)
setInterval(async () => {
  const b = readBroadcasts();
  let changed = false;
  for (const item of b.items) {
    if (Date.now() < item.at) continue;
    try {
      const sess = wa.getProfile(item.profile || 'default');
      const sock = sess.requireSock();
      for (const t of item.targets) {
        try { await sock.sendMessage(normJid(t), { text: item.text }); } catch (e) { console.error('[broadcast] send failed to', t, e.message); }
        await new Promise(r => setTimeout(r, 1500));
      }
      item.runs = (item.runs || 0) + 1;
      item.last_sent = Date.now();
      if (item.repeat === 'daily') item.at += 86400000;
      else if (item.repeat === 'weekly') item.at += 7 * 86400000;
      else item.done = true;
      changed = true;
      audit('broadcast_sent', { id: item.id, targets: item.targets.length });
    } catch (e) { console.error('[broadcast] run failed:', e.message); }
  }
  if (changed) writeBroadcasts({ items: b.items.filter(x => !x.done) });
}, 30000).unref();

// ───────────────────────── end VYLUX upgrades ─────────────────────────

server.tool('wa_qr', 'Current login QR string (only while status is "qr"). Scan it from a terminal with `npm run pair` for a rendered QR.',
  {}, async () => ok(wa.getQr() ? { qr: wa.getQr() } : { qr: null, note: 'No QR pending. Either already connected, pairing-code mode, or offline.' }));

server.tool('wa_list_chats', 'List known chats (DMs, groups, channels) seen by this session, most recent first.',
  { limit: z.number().int().min(1).max(500).optional() }, async ({ limit }) => {
    const list = wa.getChats()
      .sort((a, b) => (b.conversationTimestamp || 0) - (a.conversationTimestamp || 0))
      .slice(0, limit || 100);
    return ok(list);
  });

server.tool('wa_list_groups', 'List groups this account is in (id + subject + participant count).',
  {}, async () => {
    const s = wa.requireSock();
    const groups = await s.groupFetchAllParticipating();
    return ok(Object.values(groups).map((g) => ({ id: g.id, subject: g.subject, participants: (g.participants || []).length })));
  });

server.tool('wa_group_metadata', 'Full metadata for one group JID (subject, owner, participants with admin flags).',
  { group_jid: z.string() }, async ({ group_jid }) => ok(await wa.requireSock().groupMetadata(group_jid)));

server.tool('wa_send_text', 'Send a text message to a user number, group JID, or channel JID.',
  { to: z.string().describe('Phone number (e.g. 923001234567), or full JID ...@g.us / ...@newsletter'),
    text: z.string().min(1).max(4096) },
  async ({ to, text }) => {
    const jid = normJid(to);
    checkTarget(jid);
    const payload = jid.endsWith('@newsletter') ? { text, _skipForwardContext: true } : { text };
    const r = await wa.requireSock().sendMessage(jid, payload);
    audit('send_text', { to: jid, len: text.length });
    return ok({ sent: true, to: jid, message_id: r && r.key && r.key.id });
  });

server.tool('wa_send_document', 'Send a document (local file) to a user number or group JID. Optional file_length (bytes) overrides the size WhatsApp displays for the document — the file itself is sent unchanged (used by the -fakedoc prank).',
  { to: z.string().describe('Phone number (e.g. 923001234567), or full JID ...@g.us'),
    file_path: z.string().optional().describe('Absolute path of the local file to send'),
    url: z.string().optional().describe('File URL to fetch and send (alternative to file_path)'),
    file_name: z.string().optional().describe('Name shown for the document (default: the file base name)'),
    file_length: z.number().optional().describe('Displayed size in bytes (display only; does not change the file)') },
  async ({ to, file_path, file_name, file_length }) => {
    const jid = normJid(to);
    checkTarget(jid);
    const buf = file_path ? fs.readFileSync(file_path) : await wa.fetchBufferFromUrl(url);
    // _skipForwardContext: documents go out clean — no fake-forward
    // ("Forwarded") header.
    // mimetype MUST be set from the extension: without it Baileys defaults
    // documents to application/pdf (an APK sent from here arrived as a PDF —
    // owner's report 2026-11-20, proto-verified).
    const MIME = { apk: 'application/vnd.android.package-archive', pdf: 'application/pdf', zip: 'application/zip', rar: 'application/vnd.rar', '7z': 'application/x-7z-compressed', txt: 'text/plain', mp4: 'video/mp4', mp3: 'audio/mpeg', jpg: 'image/jpeg', png: 'image/png', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
    const shownName = file_name || path.basename(file_path);
    const mimetype = MIME[shownName.split('.').pop().toLowerCase()] || 'application/octet-stream';
    const payload = { document: buf, fileName: shownName, mimetype, _skipForwardContext: true };
    // The displayed size is written exactly as given (owner's order: no clamping).
    let note = null;
    if (file_length) payload.fileLength = file_length;
    const r = await wa.requireSock().sendMessage(jid, payload);
    audit('send_document', { to: jid, file: payload.fileName, real_bytes: buf.length, file_length: file_length || null });
    return ok({ sent: true, to: jid, message_id: r && r.key && r.key.id, real_bytes: buf.length, displayed_bytes: file_length || buf.length, note });
  });

server.tool('wa_send_image', 'Send an image as a photo with an optional caption — from a local file OR a URL (e.g. an AI-generated image on a CDN).',
  { to: z.string().describe('Phone number (e.g. 923001234567), or full JID ...@g.us'),
    file_path: z.string().optional().describe('Absolute path of the local image file to send'),
    url: z.string().optional().describe('Image URL to fetch and send (alternative to file_path)'),
    caption: z.string().optional().describe('Caption shown under the photo') },
  async ({ to, file_path, url, caption }) => {
    const jid = normJid(to);
    checkTarget(jid);
    const buf = file_path ? fs.readFileSync(file_path) : await wa.fetchBufferFromUrl(url);
    const payload = { image: buf, _skipForwardContext: true };
    if (caption) payload.caption = caption;
    const r = await wa.requireSock().sendMessage(jid, payload);
    audit('send_image', { to: jid, file: path.basename(file_path), bytes: buf.length });
    return ok({ sent: true, to: jid, message_id: r && r.key && r.key.id });
  });

server.tool('wa_channel_info', 'Resolve a WhatsApp Channel invite link (whatsapp.com/channel/<code>) to its JID, name and follower count.',
  { link: z.string() }, async ({ link }) => {
    const m = String(link).match(/whatsapp\.com\/channel\/([A-Za-z0-9]+)/);
    if (!m) throw new Error('Not a channel invite link.');
    const s = wa.requireSock();
    const info = await s.newsletterMetadata('invite', m[1]);
    if (!info) throw new Error('Channel not found for that invite link.');
    return ok(info);
  });

server.tool('wa_post_channel', 'Post an update to a WhatsApp Channel. The connected number must be an ADMIN of the channel. Accepts a channel JID or invite link. Optionally attach an image (local file path); the text then becomes the image caption.',
  { channel: z.string().describe('...@newsletter JID or https://whatsapp.com/channel/<code>'),
    text: z.string().min(1).max(4096),
    image_path: z.string().optional().describe('Absolute path to a local image file to attach') },
  async ({ channel, text, image_path }) => {
    const s = wa.requireSock();
    let jid = String(channel).trim();
    if (!jid.endsWith('@newsletter')) {
      const m = jid.match(/whatsapp\.com\/channel\/([A-Za-z0-9]+)/);
      if (!m) throw new Error('Channel must be a ...@newsletter JID or an invite link.');
      const info = await s.newsletterMetadata('invite', m[1]);
      jid = info && (info.id || info.jid);
      if (!jid) throw new Error('Could not resolve channel link to a JID.');
    }
    checkTarget(jid);
    // _skipForwardContext: channel updates must NEVER carry the bot's fake-forward
    // (forwardedNewsletterMessageInfo) branding — his standing rule, 2026-11-15.
    let content = { text, _skipForwardContext: true };
    if (image_path) {
      const fs = await import('node:fs');
      content = { image: fs.readFileSync(image_path), caption: text, _skipForwardContext: true };
    }
    const r = await s.sendMessage(jid, content);
    audit('post_channel', { channel: jid, len: text.length, image: image_path || undefined });
    return ok({ posted: true, channel: jid, message_id: r && r.key && r.key.id, image: !!image_path });
  });

server.tool('wa_pin_message', 'Pin (or unpin) a message in a WhatsApp chat or group. The message must have been sent by the connected number (fromMe). type: 1 = pin for all (default), 2 = unpin for all.',
  { jid: z.string().describe('Chat/group JID the message lives in'),
    message_id: z.string().describe('Message ID (stanza id) of the message to pin'),
    type: z.number().int().min(1).max(2).optional().describe('1 = pin for all (default), 2 = unpin for all') },
  async ({ jid, message_id, type }) => {
    const s = wa.requireSock();
    const target = String(jid).trim();
    checkTarget(target);
    const key = { remoteJid: target, fromMe: true, id: String(message_id).trim() };
    await s.sendMessage(target, { pin: key, type: type || 1 });
    audit('pin_message', { jid: target, message_id: key.id, type: type || 1 });
    return ok({ pinned: (type || 1) === 1, jid: target, message_id: key.id });
  });

server.tool('wa_delete_message', 'Delete (revoke, for everyone) a message previously sent by the connected number..',
  { jid: z.string().describe('Chat/group JID the message lives in'),
    message_id: z.string().describe('Message ID (stanza id) to delete') },
  async ({ jid, message_id }) => {
    const s = wa.requireSock();
    const target = String(jid).trim();
    checkTarget(target);
    const key = { remoteJid: target, fromMe: true, id: String(message_id).trim() };
    await s.sendMessage(target, { delete: key });
    audit('delete_message', { jid: target, message_id: key.id });
    return ok({ deleted: true, jid: target, message_id: key.id });
  });

server.tool('wa_edit_message', 'Edit the text of a message previously sent by the connected number..',
  { jid: z.string().describe('Chat/group JID the message lives in'),
    message_id: z.string().describe('Message ID (stanza id) to edit'),
    text: z.string().min(1).max(4096).describe('New text') },
  async ({ jid, message_id, text }) => {
    const s = wa.requireSock();
    const target = String(jid).trim();
    checkTarget(target);
    const key = { remoteJid: target, fromMe: true, id: String(message_id).trim() };
    const r = await s.sendMessage(target, { text, edit: key });
    audit('edit_message', { jid: target, message_id: key.id });
    return ok({ edited: true, jid: target, message_id: key.id, new_message_id: (r && r.key && r.key.id) || null });
  });

server.tool('wa_send_poll', 'Send a poll to a chat or group. options: 2-12 choices; selectable_count 1 = single choice (default), >1 = multiple choice up to that many..',
  { to: z.string().describe('Recipient JID or phone/group id'),
    question: z.string().min(1).max(255),
    options: z.array(z.string().min(1).max(100)).min(2).max(12),
    selectable_count: z.number().int().min(1).max(12).optional() },
  async ({ to, question, options, selectable_count }) => {
    const s = wa.requireSock();
    const target = normJid(to);
    checkTarget(target);
    const r = await s.sendMessage(target, { poll: { name: question, values: options, selectableCount: selectable_count || 1 } });
    const mid = (r && r.key && r.key.id) || null;
    audit('send_poll', { to: target, question, options: options.length });
    return ok({ sent: true, to: target, message_id: mid });
  });

server.tool('wa_send_location', 'Send a location pin to a chat or group..',
  { to: z.string().describe('Recipient JID or phone/group id'),
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    name: z.string().max(120).optional(),
    address: z.string().max(255).optional() },
  async ({ to, latitude, longitude, name, address }) => {
    const s = wa.requireSock();
    const target = normJid(to);
    checkTarget(target);
    const r = await s.sendMessage(target, { location: { degreesLatitude: latitude, degreesLongitude: longitude, ...(name ? { name } : {}), ...(address ? { address } : {}) } });
    const mid = (r && r.key && r.key.id) || null;
    audit('send_location', { to: target, latitude, longitude });
    return ok({ sent: true, to: target, message_id: mid });
  });

server.tool('wa_send_contact', 'Send a contact card (vCard) to a chat or group..',
  { to: z.string().describe('Recipient JID or phone/group id'),
    display_name: z.string().min(1).max(120),
    phone: z.string().describe('Phone number of the contact, international format digits (e.g. 923001234567)') },
  async ({ to, display_name, phone }) => {
    const s = wa.requireSock();
    const target = normJid(to);
    checkTarget(target);
    const digits = String(phone).replace(/\D/g, '');
    const vcard = 'BEGIN:VCARD\nVERSION:3.0\nFN:' + display_name.replace(/\n/g, ' ') + '\nTEL;type=CELL;type=VOICE;waid=' + digits + ':+' + digits + '\nEND:VCARD';
    const r = await s.sendMessage(target, { contacts: { displayName: display_name, contacts: [{ vcard }] } });
    const mid = (r && r.key && r.key.id) || null;
    audit('send_contact', { to: target, display_name });
    return ok({ sent: true, to: target, message_id: mid });
  });

server.tool('wa_group_invite_link', 'Get the invite link of a group (the bot must be a member; admin needed to revoke). Set revoke=true to revoke the current link and issue a fresh one..',
  { group_jid: z.string().describe('Group JID ...@g.us'),
    revoke: z.boolean().optional() },
  async ({ group_jid, revoke }) => {
    const s = wa.requireSock();
    const jid = String(group_jid).trim();
    if (!jid.endsWith('@g.us')) throw new Error('group_jid must be a ...@g.us JID.');
    checkTarget(jid);
    if (revoke) await s.groupRevokeInvite(jid);
    const code = await s.groupInviteCode(jid);
    audit('group_invite_link', { group: jid, revoked: !!revoke });
    return ok({ group: jid, code, link: 'https://chat.whatsapp.com/' + code, revoked: !!revoke });
  });

server.tool('wa_chat_modify', 'Modify a chat from the connected account: archive/unarchive, pin/unpin the CHAT (chat list), mute (mute_hours, default 8) / unmute, mark read/unread..',
  { jid: z.string().describe('Chat/group JID'),
    action: z.enum(['archive', 'unarchive', 'pin', 'unpin', 'mute', 'unmute', 'read', 'unread']),
    mute_hours: z.number().min(0.25).max(24 * 365).optional() },
  async ({ jid, action, mute_hours }) => {
    const s = wa.requireSock();
    const target = normJid(jid);
    let mod;
    if (action === 'archive') mod = { archive: true };
    else if (action === 'unarchive') mod = { archive: false };
    else if (action === 'pin') mod = { pin: true };
    else if (action === 'unpin') mod = { pin: false };
    else if (action === 'mute') mod = { mute: Date.now() + Math.round((mute_hours || 8) * 3600 * 1000) };
    else if (action === 'unmute') mod = { mute: null };
    else if (action === 'read') mod = { markRead: true };
    else mod = { markRead: false };
    await s.chatModify(mod, target);
    audit('chat_modify', { jid: target, action });
    return ok({ modified: true, jid: target, action });
  });

server.tool('wa_block_user', 'Block or unblock a WhatsApp user from the connected account..',
  { jid: z.string().describe('User JID or phone number'),
    action: z.enum(['block', 'unblock']) },
  async ({ jid, action }) => {
    const s = wa.requireSock();
    const target = normJid(jid);
    await s.updateBlockStatus(target, action);
    audit('block_user', { jid: target, action });
    return ok({ done: true, jid: target, action });
  });


// ---------------------------------------------------------------------------
// Expansion pack (2026-11-23): group management, broadcasts (chat / group /
// channel), channel management + automation (in-process scheduler).
// All tools are direct Baileys calls — no external plugins required.
// ---------------------------------------------------------------------------

async function resolveChannelJid(s, channel) {
  let jid = String(channel).trim();
  if (jid.endsWith('@newsletter')) return jid;
  const m = jid.match(/whatsapp\.com\/channel\/([A-Za-z0-9]+)/);
  if (!m) throw new Error('Channel must be a ...@newsletter JID or an invite link.');
  const info = await s.newsletterMetadata('invite', m[1]);
  jid = info && (info.id || info.jid);
  if (!jid) throw new Error('Could not resolve channel link to a JID.');
  return jid;
}

async function broadcastOne(s, jid, text, image_path) {
  let payload;
  if (image_path) {
    payload = { image: fs.readFileSync(image_path), _skipForwardContext: true };
    if (text) payload.caption = text;
  } else {
    payload = jid.endsWith('@newsletter') ? { text, _skipForwardContext: true } : { text };
  }
  const r = await s.sendMessage(jid, payload);
  return (r && r.key && r.key.id) || null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Group management -------------------------------------------------------

server.tool('wa_group_create', 'Create a new WhatsApp group with the connected number as admin. participants: phone numbers or JIDs (at least 1).',
  { name: z.string().min(1).max(100),
    participants: z.array(z.string()).min(1).max(100) },
  async ({ name, participants }) => {
    const s = wa.requireSock();
    const jids = participants.map((p) => normJid(p));
    const md = await s.groupCreate(name, jids);
    // The creation response can over-report members: under LID addressing or
    // a user's privacy settings, an added user may only receive an invite.
    // Verify against live metadata and report who is actually in the group.
    let present = null;
    try {
      const live = await s.groupMetadata(md.id);
      present = (live.participants || []).map((p) => p.phoneNumber || p.id);
    } catch (_) {}
    audit('group_create', { name, group: md.id, requested: jids.length });
    return ok({ created: true, group: md.id, name: md.subject || name, members_present: present, note: 'Anyone missing from members_present was sent an invite instead (their privacy settings) and joins when they accept.' });
  });

server.tool('wa_group_rename', 'Change a group subject (name). The connected number must be an admin if the group is locked.',
  { group_jid: z.string(), subject: z.string().min(1).max(100) },
  async ({ group_jid, subject }) => {
    const s = wa.requireSock();
    const jid = String(group_jid).trim();
    await s.groupUpdateSubject(jid, subject);
    audit('group_rename', { group: jid, subject });
    return ok({ updated: true, group: jid, subject });
  });

server.tool('wa_group_set_description', 'Set or clear a group description. The connected number must be an admin if the group is locked.',
  { group_jid: z.string(), description: z.string().max(2048) },
  async ({ group_jid, description }) => {
    const s = wa.requireSock();
    const jid = String(group_jid).trim();
    await s.groupUpdateDescription(jid, description);
    audit('group_set_description', { group: jid, len: description.length });
    return ok({ updated: true, group: jid });
  });

server.tool('wa_group_settings', 'Change a group setting: announce = only admins can message; not_announce = everyone can message; locked = only admins can edit group info; unlocked = everyone can edit group info.',
  { group_jid: z.string(), setting: z.enum(['announce', 'not_announce', 'locked', 'unlocked']) },
  async ({ group_jid, setting }) => {
    const s = wa.requireSock();
    const jid = String(group_jid).trim();
    await s.groupSettingUpdate(jid, setting);
    audit('group_settings', { group: jid, setting });
    return ok({ updated: true, group: jid, setting });
  });

server.tool('wa_group_participants', 'Add, remove, promote or demote group participants. The connected number must be a group admin. Returns the per-participant status codes from WhatsApp.',
  { group_jid: z.string(),
    action: z.enum(['add', 'remove', 'promote', 'demote']),
    participants: z.array(z.string()).min(1).max(100) },
  async ({ group_jid, action, participants }) => {
    const s = wa.requireSock();
    const jid = String(group_jid).trim();
    let jids = participants.map((p) => normJid(p));
    if (action !== 'add') {
      // Existing members may be stored under LID JIDs — map each requested
      // number to the participant id exactly as the group metadata stores it,
      // otherwise WhatsApp answers 404 for promote/remove/demote.
      try {
        const md = await s.groupMetadata(jid);
        const byPhone = {};
        for (const p of (md.participants || [])) {
          const phone = (p.phoneNumber || p.id || '').split('@')[0].split(':')[0];
          if (phone) byPhone[phone] = p.id;
        }
        jids = jids.map((j) => byPhone[j.split('@')[0].split(':')[0]] || j);
      } catch (_) {}
    }
    const res = await s.groupParticipantsUpdate(jid, jids, action);
    audit('group_participants', { group: jid, action, count: jids.length });
    return ok({ done: true, group: jid, action, results: res });
  });

server.tool('wa_group_ephemeral', 'Set disappearing messages for a group: expiration_seconds 0 = off, 86400 = 24 hours, 604800 = 7 days, 7776000 = 90 days.',
  { group_jid: z.string(), expiration_seconds: z.number().int() },
  async ({ group_jid, expiration_seconds }) => {
    const s = wa.requireSock();
    const jid = String(group_jid).trim();
    await s.groupToggleEphemeral(jid, expiration_seconds);
    audit('group_ephemeral', { group: jid, expiration_seconds });
    return ok({ updated: true, group: jid, expiration_seconds });
  });

server.tool('wa_group_join', 'Join a group from an invite code or a chat.whatsapp.com/invite link.',
  { invite: z.string() },
  async ({ invite }) => {
    const s = wa.requireSock();
    const m = String(invite).match(/chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9]+)/);
    const code = m ? m[1] : String(invite).trim();
    const jid = await s.groupAcceptInvite(code);
    audit('group_join', { group: jid });
    return ok({ joined: true, group: jid });
  });

server.tool('wa_group_leave', 'Leave a group.',
  { group_jid: z.string() },
  async ({ group_jid }) => {
    const s = wa.requireSock();
    const jid = String(group_jid).trim();
    await s.groupLeave(jid);
    audit('group_leave', { group: jid });
    return ok({ left: true, group: jid });
  });

server.tool('wa_group_requests', 'Manage group join requests: action list shows pending requests; approve/reject take participants (numbers or JIDs). Admin only.',
  { group_jid: z.string(),
    action: z.enum(['list', 'approve', 'reject']),
    participants: z.array(z.string()).optional() },
  async ({ group_jid, action, participants }) => {
    const s = wa.requireSock();
    const jid = String(group_jid).trim();
    if (action === 'list') {
      const reqs = await s.groupRequestParticipantsList(jid);
      return ok({ group: jid, requests: reqs });
    }
    if (!participants || participants.length === 0) throw new Error('participants are required for approve/reject.');
    const jids = participants.map((p) => normJid(p));
    const res = await s.groupRequestParticipantsUpdate(jid, jids, action === 'approve' ? 'approve' : 'reject');
    audit('group_requests', { group: jid, action, count: jids.length });
    return ok({ done: true, group: jid, action, results: res });
  });

// --- Broadcasts --------------------------------------------------------------

server.tool('wa_broadcast_groups', 'Broadcast one message (text, or an image with the text as caption) to many groups at once. Pass group_jids, or all_groups=true to reach every group the account is in. Max 60 targets, sequential with a delay between sends (default 1500 ms) to stay gentle on WhatsApp rate limits.',
  { group_jids: z.array(z.string()).max(60).optional(),
    all_groups: z.boolean().optional(),
    text: z.string().max(4096).optional(),
    image_path: z.string().optional().describe('Absolute path to a local image file'),
    delay_ms: z.number().int().min(300).max(10000).optional() },
  async ({ group_jids, all_groups, text, image_path, delay_ms }) => {
    const s = wa.requireSock();
    if (!text && !image_path) throw new Error('Provide text and/or image_path.');
    let targets = group_jids ? group_jids.map((j) => String(j).trim()) : [];
    if (all_groups) {
      const all = await s.groupFetchAllParticipating();
      targets = Object.keys(all || {});
    }
    targets = [...new Set(targets)].filter((j) => j.endsWith('@g.us')).slice(0, 60);
    if (targets.length === 0) throw new Error('No group targets resolved.');
    const delay = delay_ms || 1500;
    const sent = [];
    const failed = [];
    for (const jid of targets) {
      try { sent.push({ jid, message_id: await broadcastOne(s, jid, text, image_path) }); }
      catch (e) { failed.push({ jid, error: String((e && e.message) || e).slice(0, 200) }); }
      if (delay) await sleep(delay);
    }
    audit('broadcast_groups', { total: targets.length, sent: sent.length, failed: failed.length });
    return ok({ total: targets.length, sent_count: sent.length, failed_count: failed.length, sent, failed });
  });

server.tool('wa_broadcast_chats', 'Broadcast one message (text, or an image with the text as caption) to a list of individual chats (phone numbers or JIDs). Max 60 targets, sequential with a delay between sends (default 1500 ms). Only message people who expect to hear from the account.',
  { numbers: z.array(z.string()).min(1).max(60),
    text: z.string().max(4096).optional(),
    image_path: z.string().optional().describe('Absolute path to a local image file'),
    delay_ms: z.number().int().min(300).max(10000).optional() },
  async ({ numbers, text, image_path, delay_ms }) => {
    const s = wa.requireSock();
    if (!text && !image_path) throw new Error('Provide text and/or image_path.');
    const targets = [...new Set(numbers.map((n) => normJid(n)))].slice(0, 60);
    const delay = delay_ms || 1500;
    const sent = [];
    const failed = [];
    for (const jid of targets) {
      try { checkTarget(jid); sent.push({ jid, message_id: await broadcastOne(s, jid, text, image_path) }); }
      catch (e) { failed.push({ jid, error: String((e && e.message) || e).slice(0, 200) }); }
      if (delay) await sleep(delay);
    }
    audit('broadcast_chats', { total: targets.length, sent: sent.length, failed: failed.length });
    return ok({ total: targets.length, sent_count: sent.length, failed_count: failed.length, sent, failed });
  });

server.tool('wa_broadcast_channels', 'Broadcast one post (text, or an image with the text as caption) to several WhatsApp Channels at once. The connected number must be an ADMIN of each channel. Channels may be JIDs or invite links. Max 20 channels.',
  { channels: z.array(z.string()).min(1).max(20),
    text: z.string().max(4096).optional(),
    image_path: z.string().optional().describe('Absolute path to a local image file'),
    delay_ms: z.number().int().min(300).max(10000).optional() },
  async ({ channels, text, image_path, delay_ms }) => {
    const s = wa.requireSock();
    if (!text && !image_path) throw new Error('Provide text and/or image_path.');
    const delay = delay_ms || 1500;
    const sent = [];
    const failed = [];
    for (const ch of channels) {
      try {
        const jid = await resolveChannelJid(s, ch);
        sent.push({ channel: jid, message_id: await broadcastOne(s, jid, text, image_path) });
      } catch (e) { failed.push({ channel: ch, error: String((e && e.message) || e).slice(0, 200) }); }
      if (delay) await sleep(delay);
    }
    audit('broadcast_channels', { total: channels.length, sent: sent.length, failed: failed.length });
    return ok({ total: channels.length, sent_count: sent.length, failed_count: failed.length, sent, failed });
  });

// --- Channel management ------------------------------------------------------

server.tool('wa_channel_subscription', 'Follow, unfollow, mute or unmute a WhatsApp Channel from the connected account. Channel may be a JID or an invite link.',
  { channel: z.string(), action: z.enum(['follow', 'unfollow', 'mute', 'unmute']) },
  async ({ channel, action }) => {
    const s = wa.requireSock();
    const jid = await resolveChannelJid(s, channel);
    if (action === 'follow') await s.newsletterFollow(jid);
    else if (action === 'unfollow') await s.newsletterUnfollow(jid);
    else if (action === 'mute') await s.newsletterMute(jid);
    else await s.newsletterUnmute(jid);
    audit('channel_subscription', { channel: jid, action });
    return ok({ done: true, channel: jid, action });
  });

server.tool('wa_channel_subscribers', 'Get a WhatsApp Channel subscriber COUNT from its metadata. WhatsApp does not expose subscriber identities to anyone.',
  { channel: z.string() },
  async ({ channel }) => {
    const s = wa.requireSock();
    const jid = await resolveChannelJid(s, channel);
    // The Baileys subscriber-list call is broken upstream (WhatsApp changed
    // the response shape) - report the count from channel metadata instead.
    const info = await s.newsletterMetadata('jid', jid);
    return ok({ channel: jid, name: info ? info.name : null, subscribers_count: info ? (info.subscribers ?? null) : null, note: 'Subscriber identities are not exposed by WhatsApp; only the count is available.' });
  });

server.tool('wa_channel_fetch_messages', 'Fetch recent posts of a WhatsApp Channel (server ids + timestamps) — useful for automation and moderation checks.',
  { channel: z.string(), count: z.number().int().min(1).max(50).optional() },
  async ({ channel, count }) => {
    const s = wa.requireSock();
    const jid = await resolveChannelJid(s, channel);
    const msgs = await s.newsletterFetchMessages(jid, count || 10);
    // Baileys returns the raw IQ node (or undefined when the server has no
    // updates) - hand back a capped preview instead of the raw node.
    let preview = null;
    try { preview = msgs ? JSON.stringify(msgs).slice(0, 4000) : null; } catch (_) {}
    return ok({ channel: jid, has_updates: !!msgs, raw_preview: preview, note: msgs ? undefined : 'The server returned no message updates for this channel.' });
  });

server.tool('wa_channel_remove_picture', 'Remove a WhatsApp Channel\'s profile picture. Admin only.',
  { channel: z.string() },
  async ({ channel }) => {
    const s = wa.requireSock();
    const jid = await resolveChannelJid(s, channel);
    await s.newsletterRemovePicture(jid);
    audit('channel_remove_picture', { channel: jid });
    return ok({ removed: true, channel: jid });
  });

server.tool('wa_channel_delete', 'DELETE a WhatsApp Channel permanently. The connected number must be the channel owner. This cannot be undone.',
  { channel: z.string() },
  async ({ channel }) => {
    const s = wa.requireSock();
    const jid = await resolveChannelJid(s, channel);
    await s.newsletterDelete(jid);
    audit('channel_delete', { channel: jid });
    return ok({ deleted: true, channel: jid });
  });

// --- Automation: scheduled sends ----------------------------------------------

const SCHED_FILE = path.join(__dirname, '..', 'scheduled.json');
function schedLoad() {
  try { const arr = JSON.parse(fs.readFileSync(SCHED_FILE, 'utf8')); return Array.isArray(arr) ? arr : []; } catch (_) { return []; }
}
function schedSave(items) {
  try { fs.writeFileSync(SCHED_FILE, JSON.stringify(items, null, 2)); } catch (_) {}
}
if (!global.__WA_SCHED_STARTED) {
  global.__WA_SCHED_STARTED = true;
  const timer = setInterval(async () => {
    const items = schedLoad();
    if (items.length === 0) return;
    const now = Date.now();
    let changed = false;
    for (const it of items) {
      if (it.next_at && it.next_at <= now) {
        try {
          const s = wa.requireSock();
          const payload = String(it.to).endsWith('@newsletter') ? { text: it.text, _skipForwardContext: true } : { text: it.text };
          await s.sendMessage(it.to, payload);
          audit('scheduled_send', { to: it.to, id: it.id, repeat: it.repeat || 'none' });
          if (it.repeat === 'daily') { it.next_at += 24 * 3600 * 1000; }
          else if (it.repeat === 'weekly') { it.next_at += 7 * 24 * 3600 * 1000; }
          else { it.done = true; }
          changed = true;
        } catch (_) { /* not connected yet — retried on the next tick (catch-up) */ }
      }
    }
    const kept = items.filter((i) => !i.done);
    if (changed || kept.length !== items.length) schedSave(kept);
  }, 20000);
  if (timer.unref) timer.unref();
}

server.tool('wa_schedule_send', 'Schedule a text message to any chat, group or channel — once, or repeating daily/weekly. Automation runs inside this server process (checked every 20 seconds; if the server is offline at the due time, the message is sent on the next check after it reconnects). Give at (ISO time) or delay_minutes.',
  { to: z.string().describe('Recipient: phone number or full JID (...@g.us / ...@newsletter)'),
    text: z.string().min(1).max(4096),
    at: z.string().optional().describe('ISO 8601 time, e.g. 2026-11-24T09:00:00+05:00'),
    delay_minutes: z.number().min(1).max(60 * 24 * 30).optional(),
    repeat: z.enum(['none', 'daily', 'weekly']).optional() },
  async ({ to, text, at, delay_minutes, repeat }) => {
    const target = normJid(to);
    checkTarget(target);
    let when;
    if (at) { when = Date.parse(at); if (!when || Number.isNaN(when)) throw new Error('at is not a valid ISO time.'); }
    else if (delay_minutes) { when = Date.now() + Math.round(delay_minutes * 60000); }
    else throw new Error('Give at or delay_minutes.');
    const items = schedLoad();
    const id = 'sch_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    items.push({ id, to: target, text, next_at: when, repeat: repeat || 'none', created_at: Date.now() });
    schedSave(items);
    audit('schedule_add', { to: target, id, at: when, repeat: repeat || 'none' });
    return ok({ scheduled: true, id, to: target, next_at: when, next_at_iso: new Date(when).toISOString(), repeat: repeat || 'none' });
  });

server.tool('wa_list_scheduled', 'List all pending scheduled messages (automation queue).',
  {},
  async () => {
    const items = schedLoad().map((i) => ({ ...i, next_at_iso: i.next_at ? new Date(i.next_at).toISOString() : null }));
    return ok({ count: items.length, scheduled: items });
  });

server.tool('wa_cancel_scheduled', 'Cancel a scheduled message by its id (from wa_schedule_send / wa_list_scheduled).',
  { id: z.string() },
  async ({ id }) => {
    const items = schedLoad();
    const kept = items.filter((i) => i.id !== id);
    if (kept.length === items.length) throw new Error('No scheduled message with that id.');
    schedSave(kept);
    audit('schedule_cancel', { id });
    return ok({ cancelled: true, id });
  });


server.tool('wa_export_session_zip', 'Export a WhatsApp session folder as a single ZIP file, for backup or moving the session to another host. WARNING: the ZIP contains FULL login credentials for that WhatsApp account - anyone with the file can use the account. Keep it private and never share it publicly.',
  { session_dir: z.string().optional().describe('Session folder to export (default: WA_SESSION_DIR or the server session folder)'),
    output_path: z.string().optional().describe('Where to write the ZIP (default: wa-session.zip next to the server folder)') },
  async ({ session_dir, output_path }) => {
    const dir = session_dir || process.env.WA_SESSION_DIR || path.join(__dirname, '..', 'session');
    if (!fs.existsSync(dir)) throw new Error('Session folder not found: ' + dir);
    const out = output_path || path.join(__dirname, '..', 'wa-session.zip');
    const { zipSessionDir } = require('./zip-session');
    const z = zipSessionDir(dir, out);
    audit('export_session_zip', { bytes: z.bytes, files: z.files });
    return ok({ exported: true, path: z.path, bytes: z.bytes, files: z.files, warning: 'This ZIP is a full WhatsApp login. Keep it private.' });
  });

server.tool('wa_set_channel_picture', 'Set a WhatsApp Channel profile picture from a local image file. The connected number must be an ADMIN of the channel.',
  { jid: z.string(), image_path: z.string() },
  async ({ jid, image_path }) => {
    const fs = await import('node:fs');
    const buf = fs.readFileSync(image_path);
    await wa.requireSock().newsletterUpdatePicture(jid, buf);
    audit('set_channel_picture', { jid });
    return ok({ updated: true, jid });
  });

server.tool('wa_create_channel', 'Create a new WhatsApp Channel owned by the connected number. Returns the channel metadata (JID, name, invite).',
  { name: z.string().min(1).max(100), description: z.string().max(512).optional() },
  async ({ name, description }) => {
    const s = wa.requireSock();
    try {
      const info = await s.newsletterCreate(name, description || '');
      audit('create_channel', { name });
      return ok(info);
    } catch (e) {
      const msg = String((e && e.message) || e);
      // Known Baileys parser bug: a new channel has no picture, and the
      // response parser crashes on thread.picture.id AFTER WhatsApp has
      // already created the channel. Report that honestly instead of failing.
      if (/Cannot read properties of null/.test(msg)) {
        audit('create_channel', { name, note: 'created_likely_parse_bug' });
        return ok({ created_likely: true, name, note: 'WhatsApp accepted the creation but the library could not parse the response (known no-picture bug). The channel should appear in the account Channels list - open it there to copy its link/JID. Do not create it again.' });
      }
      throw e;
    }
  });

server.tool('wa_update_channel', 'Rename a channel and/or update its description. The connected number must be an ADMIN of the channel.',
  { jid: z.string(), name: z.string().min(1).max(100).optional(), description: z.string().max(512).optional() },
  async ({ jid, name, description }) => {
    const s = wa.requireSock();
    if (name) await s.newsletterUpdateName(jid, name);
    if (description) await s.newsletterUpdateDescription(jid, description);
    audit('update_channel', { jid, name: name || undefined });
    return ok({ updated: true, jid });
  });

server.tool('wa_send_reaction', 'React to a message with an emoji.',
  { chat_jid: z.string(), message_id: z.string(), emoji: z.string(), participant: z.string().optional() },
  async ({ chat_jid, message_id, emoji, participant }) => {
    const key = { remoteJid: chat_jid, id: message_id };
    if (participant) key.participant = participant;
    await wa.requireSock().sendMessage(chat_jid, { react: { text: emoji, key } });
    audit('reaction', { chat_jid, message_id, emoji });
    return ok({ reacted: true });
  });

  // ── CRM MODE (v4.0) — contacts, tags, deals, automations (wacrm concepts, Baileys-native) ──
  const crm = require('./crm');

  server.tool('wa_contact_add', 'Add or update a CRM contact: phone, name, tags, custom fields (e.g. {"city":"Kampala"}), notes. Upsert — existing contacts get updated.',
    { phone: z.string().describe('Phone number, international format'),
      name: z.string().optional().describe('Contact name'),
      tags: z.array(z.string()).optional().describe('Tags to apply (e.g. ["customer","vip"])'),
      fields: z.record(z.string()).optional().describe('Custom fields as key/value'),
      notes: z.string().optional().describe('Note to append') },
    async ({ phone, name, tags, fields, notes }) => {
      try {
        const c = crm.contactUpsert({ phone, name, tags: tags || [], fields: fields || {}, notes: notes || '' });
        audit('contact_add', { id: c.id, phone: c.phone });
        return ok({ contact: c });
      } catch (e) { return fail(e); }
    });

  server.tool('wa_contact_list', 'List CRM contacts, optionally filtered by tag or search query.',
    { tag: z.string().optional().describe('Filter by tag'),
      q: z.string().optional().describe('Search name/phone/fields') },
    async ({ tag, q }) => {
      const items = crm.contactList({ tag, q });
      return ok({ count: items.length, contacts: items.slice(0, 100).map(c => ({ id: c.id, phone: c.phone, name: c.name, tags: c.tags, msg_count: c.msg_count, last_inbound: c.last_inbound ? new Date(c.last_inbound).toISOString() : null })) });
    });

  server.tool('wa_contact_tag', 'Add or remove a tag on a CRM contact.',
    { phone: z.string(), tag: z.string(), remove: z.boolean().optional().describe('true = remove the tag (default: add)') },
    async ({ phone, tag, remove }) => {
      try {
        const c = crm.contactTag(phone, tag, !!remove);
        audit('contact_tag', { phone, tag, remove: !!remove });
        return ok({ contact: { id: c.id, phone: c.phone, tags: c.tags } });
      } catch (e) { return fail(e); }
    });

  server.tool('wa_deal_create', 'Create a sales-pipeline deal for a contact (stages: lead, qualified, proposal, negotiation, won, lost).',
    { contact_phone: z.string(), title: z.string(), value: z.number().optional().describe('Deal value (number)'),
      stage: z.enum(['lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost']).optional().describe('Initial stage (default: lead)') },
    async ({ contact_phone, title, value, stage }) => {
      try {
        const d = crm.dealCreate({ contact_phone, title, value, stage: stage || 'lead' });
        audit('deal_create', { id: d.id, stage: d.stage });
        return ok({ deal: d });
      } catch (e) { return fail(e); }
    });

  server.tool('wa_deal_move', 'Move a deal to another pipeline stage.',
    { id: z.string().describe('Deal ID (e.g. d1)'), stage: z.enum(['lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost']) },
    async ({ id, stage }) => {
      try {
        const d = crm.dealMove(id, stage);
        audit('deal_move', { id, stage });
        return ok({ deal: d });
      } catch (e) { return fail(e); }
    });

  server.tool('wa_deal_list', 'List deals, optionally by stage. Shows pipeline value totals.',
    { stage: z.enum(['lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost']).optional() },
    async ({ stage }) => {
      const items = crm.dealList({ stage });
      const total = items.reduce((s, x) => s + (x.value || 0), 0);
      return ok({ count: items.length, pipeline_value: total, deals: items.map(x => ({ id: x.id, title: x.title, contact: x.contact, value: x.value, stage: x.stage, updated: new Date(x.updated).toISOString() })) });
    });

  server.tool('wa_automation_add', 'Create a CRM automation: trigger × steps. Triggers: message_received, first_inbound_message, keyword_match (needs trigger_config.keywords), contact_created, tag_added (needs trigger_config.tag). Steps (array, in order): send_message {text}, add_tag {tag}, wait {minutes}, condition {field,equals,then:[steps],else:[steps]}, create_deal {title,value}, webhook {url}.',
    { name: z.string().optional(),
      trigger: z.enum(['message_received', 'first_inbound_message', 'keyword_match', 'contact_created', 'tag_added']),
      trigger_config: z.record(z.any()).optional().describe('e.g. {"keywords":["price","cost"]} for keyword_match'),
      steps: z.array(z.record(z.any())).min(1).describe('Step objects: {"type":"send_message","text":"Hi!"} etc.') },
    async ({ name, trigger, trigger_config, steps }) => {
      try {
        const a = crm.automationAdd({ name, trigger, trigger_config: trigger_config || {}, steps });
        audit('automation_add', { id: a.id, trigger });
        return ok({ automation: a, note: 'Fires automatically on matching events. Test with wa_automation_test.' });
      } catch (e) { return fail(e); }
    });

  server.tool('wa_automation_list', 'List CRM automations with run stats.',
    {}, async () => {
      const items = crm.automationList();
      return ok({ count: items.length, automations: items.map(a => ({ id: a.id, name: a.name, trigger: a.trigger, active: a.active, steps: a.steps.length, runs: a.runs, failures: a.failures })) });
    });

  server.tool('wa_automation_toggle', 'Activate or pause a CRM automation.',
    { id: z.string(), active: z.boolean() },
    async ({ id, active }) => {
      try {
        const a = crm.automationToggle(id, active);
        audit('automation_toggle', { id, active });
        return ok({ automation: { id: a.id, name: a.name, active: a.active } });
      } catch (e) { return fail(e); }
    });

  server.tool('wa_automation_delete', 'Delete a CRM automation permanently.',
    { id: z.string() },
    async ({ id }) => {
      try {
        const gone = crm.automationDelete(id);
        audit('automation_delete', { id });
        return ok({ deleted: gone });
      } catch (e) { return fail(e); }
    });

return server;
}

(async () => {
  wa.connectAll().catch((e) => console.error('[wa-mcp] connectAll failed:', e.message));
  const port = parseInt(process.env.WA_MCP_HTTP_PORT || '', 10);
  if (port) {
    // Hosted mode: stateless Streamable HTTP transport + /health.
    // Bound to localhost by default — an agent on this host calls the tools;
    // nothing is exposed to the internet.
    const http = require('http');
    const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
    const host = process.env.WA_MCP_HTTP_HOST || '127.0.0.1';
    const srv = http.createServer(async (req, res) => {
      try {
        if (req.url === '/health') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(wa.getStatus()));
          return;
        }
        if (req.url === '/mcp' && req.method === 'POST') {
          let body = '';
          req.on('data', (c) => { body += c; });
          req.on('end', async () => {
            try {
              const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
              const s = buildServer();
              await s.connect(transport);
              await transport.handleRequest(req, res, JSON.parse(body || '{}'));
              res.on('close', () => { transport.close().catch(() => {}); s.close().catch(() => {}); });
            } catch (e) {
              if (!res.headersSent) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: String(e && e.message || e) })); }
            }
          });
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
      } catch (e) {
        if (!res.headersSent) { res.writeHead(500); res.end(); }
      }
    });
    srv.listen(port, host, () => console.error('[wa-mcp] MCP server ready (http://' + host + ':' + port + '/mcp, health: /health).'));
  } else {
    await buildServer().connect(new StdioServerTransport());
    console.error('[wa-mcp] MCP server ready (stdio).');
  }
})();
