'use strict';
/*
 * wa.js — Baileys connection manager for the WhatsApp MCP server.
 * One shared socket, multi-file auth state on disk, auto-reconnect.
 * ALL logging goes to stderr (stdout belongs to the MCP protocol).
 */
const fs = require('fs');
const path = require('path');
const pino = require('pino');

const SESSION_DIR = process.env.WA_SESSION_DIR || path.join(__dirname, '..', 'session');
const PHONE = (process.env.WA_PHONE_NUMBER || '').replace(/\D/g, ''); // for pairing-code login
const AUTOCONNECT = process.env.WA_AUTOCONNECT !== '0';

const log = (...a) => console.error('[wa-mcp]', ...a);

// Sandbox/hosts behind an HTTP(S) proxy: route the WhatsApp WebSocket
// through it (Baileys accepts a custom agent). No proxy env -> undefined.
function proxyAgent() {
  const url = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || process.env.all_proxy;
  if (!url) return undefined;
  try {
    const { HttpsProxyAgent } = require('https-proxy-agent');
    return new HttpsProxyAgent(url);
  } catch (e) { log('proxy agent unavailable:', e.message); return undefined; }
}

let sock = null;
let status = 'disconnected'; // disconnected | connecting | qr | pairing | open
let me = null;                // { id, name } once connected
let pairingCode = null;
let qrString = null;
const chats = new Map();      // jid -> { id, name, unreadCount, conversationTimestamp }
const startedAt = Date.now();

function getStatus() {
  return {
    status,
    me,
    phone_configured: !!PHONE,
    session_dir: SESSION_DIR,
    session_exists: fs.existsSync(path.join(SESSION_DIR, 'creds.json')),
    chats_known: chats.size,
    pairing_code: status === 'pairing' ? pairingCode : undefined,
    uptime_s: Math.round((Date.now() - startedAt) / 1000)
  };
}
function getQr() { return qrString; }
function getSock() { return sock; }
function getChats() { return Array.from(chats.values()); }
function requireSock() {
  if (!sock || status !== 'open') {
    throw new Error('WhatsApp is not connected (status: ' + status + '). Pair the number first: run `npm run pair` or set WA_PHONE_NUMBER and restart.');
  }
  return sock;
}

async function connect() {
  if (!AUTOCONNECT) { status = 'disconnected'; log('WA_AUTOCONNECT=0 — staying offline (protocol test mode).'); return; }
  const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion
  } = require('@whiskeysockets/baileys');

  if (!fs.existsSync(SESSION_DIR)) fs.mkdirSync(SESSION_DIR, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
  let version;
  try { version = (await fetchLatestBaileysVersion()).version; } catch (_) { version = undefined; }

  status = 'connecting';
  sock = makeWASocket({
    version,
    auth: state,
    agent: proxyAgent(),
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    browser: ['WhatsApp MCP', 'Chrome', '1.0.0'],
    syncFullHistory: false,
    markOnlineOnConnect: false
  });

  sock.ev.on('creds.update', saveCreds);

  // ── VYLUX upgrades: anti-ban pacing, counters, stats ──
  const _origSend = sock.sendMessage.bind(sock);
  sock.sendMessage = async (jid, content, opts) => {
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    if (today !== PACING.day) { PACING.day = today; PACING.sentToday = 0; }
    if (PACING.dailyCap > 0 && PACING.sentToday >= PACING.dailyCap) {
      throw new Error('daily send cap reached (' + PACING.dailyCap + ') — protects the number from bans; raise WA_DAILY_SEND_CAP if you really need more');
    }
    const wait = PACING.lastSend + PACING.minGapMs - now;
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    const r = await _origSend(jid, content, opts);
    PACING.lastSend = Date.now();
    PACING.sentToday++; stats.sent++;
    return r;
  };

  // ── business auto-responder (config: autoreply.json next to this file) ──
  const AR_FILE = path.join(__dirname, 'autoreply.json');
  const arRead = () => { try { return JSON.parse(fs.readFileSync(AR_FILE, 'utf8')); } catch (_) { return null; } };
  const arState = {}; // jid -> last reply ts
  const arHist = {};  // jid -> [{role, content}] recent AI context
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    try {
      if (type !== 'notify') return;
      for (const m of messages) {
        try { storeMessage(m); } catch (_) {}
        if (!m.key || m.key.fromMe) stats.received++;
        try { fireWebhook(m); } catch (_) {}
      }
      const cfg = arRead();
      const rulesCfg = readRules();
      const owner = (process.env.WA_OWNER_NUMBER || '').replace(/\D/g, '');
      for (const m of messages) {
        if (!m.key || m.key.fromMe) continue;
        const jid = m.key.remoteJid || '';
        if (!jid.endsWith('@s.whatsapp.net')) continue;          // DMs only — never auto-reply in groups/status
        if (m.key.remoteJid === 'status@broadcast') continue;
        const text0 = (m.message && (m.message.conversation || (m.message.extendedTextMessage && m.message.extendedTextMessage.text))) || '';
        // human handoff: owner (or anyone marked) replied manually → pause automation for this chat
        if (m.key.fromMe && text0) {
          rulesCfg.handoff[jid] = Date.now();
          try { fs.writeFileSync(RULES_FILE, JSON.stringify(rulesCfg, null, 2)); } catch (_) {}
          continue;
        }
        const handoffUntil = (rulesCfg.handoff[jid] || 0) + (rulesCfg.handoff_minutes || 120) * 60000;
        if (Date.now() < handoffUntil) { log('[handoff] paused for', jid); continue; }
        // rules engine: keyword match → reply / forward-to-owner, before AI/static
        let ruleReply = null;
        for (const rule of (rulesCfg.rules || [])) {
          try {
            const hay = text0.toLowerCase();
            const hit = rule.match_all ? rule.keywords.every(k => hay.includes(k.toLowerCase())) : rule.keywords.some(k => hay.includes(k.toLowerCase()));
            if (!hit) continue;
            if (rule.reply) ruleReply = rule.reply;
            if (rule.notify_owner && owner) {
              const fromNum = (m.key.participant || jid).split('@')[0];
              _origSend(owner + '@s.whatsapp.net', { text: '[WA-MCP rule "' + (rule.name || 'untitled') + '"] ' + fromNum + ' said: ' + text0.slice(0, 200) }).catch(() => {});
            }
            break;
          } catch (_) {}
        }
        // VIP + first-time-contact owner notify
        if (owner && text0) {
          const fromNum = (m.key.participant || jid).split('@')[0];
          const isVip = (rulesCfg.vips || []).some(v => String(v).replace(/\D/g, '') === fromNum);
          const isFirst = !arState[jid];
          if (isVip || isFirst) {
            _origSend(owner + '@s.whatsapp.net', { text: (isVip ? '[VIP message] ' : '[New contact] ') + fromNum + ': ' + text0.slice(0, 200) }).catch(() => {});
          }
        }
        if (ruleReply) {
          try {
            await sock.sendPresenceUpdate('composing', jid);
            await new Promise(r => setTimeout(r, 600));
            await sock.sendMessage(jid, { text: ruleReply });
            await sock.sendPresenceUpdate('paused', jid).catch(() => {});
            stats.autoreplies++;
            log('[rule] ->', jid);
          } catch (e) { log('[rule] send failed:', e.message); }
          continue;
        }
        if (!cfg || !cfg.enabled) continue;
        const text = (m.message && (m.message.conversation
          || m.message.extendedTextMessage && m.message.extendedTextMessage.text)) || '';
        if (!text) continue;
        const now = Date.now();
        const last = arState[jid] || 0;
        const cooldownMs = (cfg.cooldown_h || 6) * 3600 * 1000;
        if (now - last < cooldownMs) continue;
        // business hours in cfg.tz_offset hours from UTC
        const hour = ((new Date().getUTCHours() + (cfg.tz_offset || 0)) % 24 + 24) % 24;
        const inHours = hour >= (cfg.start_hour || 8) && hour < (cfg.end_hour || 20);
        const body = (inHours ? cfg.inside : cfg.outside) || cfg.inside;
        if (!body) continue;
        arState[jid] = now;
        stats.received++;
        let body2 = body;
        // AI mode: an OpenAI-compatible endpoint (e.g. WA_AI_URL) answers instead of the static text
        if (cfg.ai && cfg.ai.enabled && process.env.WA_AI_URL) {
          try {
            await sock.sendPresenceUpdate('composing', jid); // human "typing…" feel
            const sys = cfg.ai.system || 'You are the WhatsApp assistant of VYLUX TECH (vyluxtech.com). Reply briefly and helpfully.';
            const history = (arHist[jid] || []).slice(-6);
            history.push({ role: 'user', content: text.slice(0, 2000) });
            const r0 = await fetch(process.env.WA_AI_URL.replace(/\/$/, '') + '/chat/completions', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...(process.env.WA_AI_KEY ? { Authorization: 'Bearer ' + process.env.WA_AI_KEY } : {}) },
              body: JSON.stringify({ model: process.env.WA_AI_MODEL || 'deepseek-v4.1-flash-abliterated',
                messages: [{ role: 'system', content: sys }, ...history], max_tokens: 300 }),
              signal: AbortSignal.timeout(60000),
            });
            const d0 = await r0.json();
            const reply = d0 && d0.choices && d0.choices[0] && d0.choices[0].message && d0.choices[0].message.content;
            if (reply) { body2 = reply.trim(); history.push({ role: 'assistant', content: body2 }); arHist[jid] = history.slice(-8); }
          } catch (e) { log('[autoreply] AI failed, using static:', e.message); }
        }
        await sock.sendMessage(jid, { text: body2 });
        stats.autoreplies++;
        await sock.sendPresenceUpdate('paused', jid).catch(() => {});
        log('[autoreply] ->', jid, inHours ? '(hours)' : '(after hours)');
      }
    } catch (e) { log('[autoreply] err:', e.message); }
  });

  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, qr } = u;
    if (qr) {
      qrString = qr;
      if (!state.creds.registered && PHONE && !pairingCode) {
        status = 'pairing';
        try {
          pairingCode = await sock.requestPairingCode(PHONE, process.env.WA_PAIR_CODE || 'VYLUXMCP');
          log('PAIRING CODE for +' + PHONE + ': ' + pairingCode + '  (WhatsApp → Linked devices → Link with phone number)');
        } catch (e) { log('pairing code request failed:', e.message); status = 'qr'; }
      } else {
        status = 'qr';
        log('QR received — run `npm run pair` in a terminal to scan it, or read wa_qr via MCP.');
      }
    }
    if (connection === 'open') {
      status = 'open';
      me = { id: sock.user && sock.user.id, name: sock.user && sock.user.name };
      log('connected as', JSON.stringify(me));
    }
    if (connection === 'close') {
      pairingCode = null; // a pairing code dies with its socket session
      qrString = null;
      const code = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output && lastDisconnect.error.output.statusCode;
      const loggedOut = code === DisconnectReason.loggedOut;
      status = 'disconnected';
      log('connection closed, code', code, loggedOut ? '(logged out — delete session dir and pair again)' : '— reconnecting in 3s');
      if (!loggedOut) setTimeout(() => connect().catch((e) => log('reconnect failed:', e.message)), 3000);
    }
  });

  sock.ev.on('chats.upsert', (list) => {
    for (const c of list || []) {
      if (c && c.id) chats.set(c.id, {
        id: c.id,
        name: c.name || '',
        unreadCount: c.unreadCount || 0,
        conversationTimestamp: c.conversationTimestamp || 0
      });
    }
  });
  sock.ev.on('chats.update', (list) => {
    for (const c of list || []) {
      if (c && c.id) chats.set(c.id, Object.assign({}, chats.get(c.id), c));
    }
  });
}

// ── webhook (VYLUX): POST every incoming message to a user-supplied URL ──
let _hookUrl = process.env.WA_WEBHOOK_URL || '';
let _hookFailures = 0;
function webhookUrl() {
  try {
    const f = path.join(__dirname, 'webhook.json');
    if (fs.existsSync(f)) { const j = JSON.parse(fs.readFileSync(f, 'utf8')); return j.url || ''; }
  } catch (_) {}
  return _hookUrl;
}
function fireWebhook(m) {
  const url = webhookUrl();
  if (!url || !m.key) return;
  const mm = m.message || {};
  const payload = {
    event: 'message',
    chat: m.key.remoteJid, from: m.key.fromMe ? 'me' : (m.key.participant || m.key.remoteJid),
    from_me: !!m.key.fromMe, id: m.key.id, timestamp: Date.now(),
    text: mm.conversation || (mm.extendedTextMessage && mm.extendedTextMessage.text) || null,
    media_type: Object.keys(mm).find(k => /Message$/.test(k) && k !== 'extendedTextMessage') || null,
  };
  fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(8000) })
    .then(r => { _hookFailures = r.ok ? 0 : _hookFailures + 1; })
    .catch(() => { _hookFailures++; });
}

// ── VYLUX v2.2: rules engine, owner notify, human handoff ──
const RULES_FILE = path.join(__dirname, 'rules.json');
function readRules() {
  try { return JSON.parse(fs.readFileSync(RULES_FILE, 'utf8')); } catch (_) { return { rules: [], vips: [], handoff_minutes: 120, handoff: {} }; }
}
function writeRules(cfg) { fs.writeFileSync(RULES_FILE, JSON.stringify(cfg, null, 2)); }

async function fetchBufferFromUrl(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(60000), headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!r.ok) throw new Error('fetch failed: HTTP ' + r.status);
  const b = Buffer.from(await r.arrayBuffer());
  if (b.length > 60 * 1024 * 1024) throw new Error('file too large (>60MB)');
  return b;
}

// ── VYLUX upgrades: anti-ban pacing, counters, stats (module scope) ──
const PACING = {
  minGapMs: parseInt(process.env.WA_SEND_MIN_GAP_MS || '1200', 10),
  dailyCap: parseInt(process.env.WA_DAILY_SEND_CAP || '1000', 10), // 0 = unlimited
  day: new Date().toISOString().slice(0, 10),
  sentToday: 0,
  lastSend: 0,
};
const stats = { started: Date.now(), sent: 0, received: 0, autoreplies: 0 };

// ── message store (VYLUX): last 200 messages per chat, on disk ──
const STORE_DIR = path.join(SESSION_DIR, 'store');
function storeMessage(m) {
  try {
    const jid = m.key && m.key.remoteJid;
    if (!jid || jid === 'status@broadcast' || jid.endsWith('@newsletter')) return;
    const dir = path.join(STORE_DIR, jid.replace(/[^A-Za-z0-9@._-]/g, '_'));
    fs.mkdirSync(dir, { recursive: true });
    const id = (m.key.id || Date.now()) + '.json';
    fs.writeFileSync(path.join(dir, id), JSON.stringify(m));
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort();
    if (files.length > 200) for (const f of files.slice(0, files.length - 200)) { try { fs.unlinkSync(path.join(dir, f)); } catch (_) {} }
  } catch (_) {}
}
function getStoreMessages(jid, limit) {
  try {
    const dir = path.join(STORE_DIR, String(jid).replace(/[^A-Za-z0-9@._-]/g, '_'));
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort()
      .slice(-(limit || 50)).map(f => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { return null; } }).filter(Boolean);
  } catch (_) { return []; }
}
const getStats = () => ({ webhook_url: webhookUrl() || null, webhook_failures: _hookFailures, uptime_s: Math.round((Date.now() - stats.started) / 1000), sent: stats.sent, received: stats.received, autoreplies: stats.autoreplies, sent_today: PACING.sentToday, daily_cap: PACING.dailyCap, min_gap_ms: PACING.minGapMs });
module.exports = { connect, getStatus, getSock, requireSock, getChats, getQr, SESSION_DIR, getStats, getStoreMessages, fetchBufferFromUrl };
