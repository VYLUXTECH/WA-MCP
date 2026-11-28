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

// ── v3.0: multi-profile session registry ──
// Each profile = one WhatsApp number = one Baileys connection with its own
// session dir, pacing budget, stats and message store. Config (rules, webhook,
// autoreply) is shared; everything per-number is per-profile.
const PROFILES_DIR = path.join(path.dirname(SESSION_DIR), 'wa-profiles');
const sessions = new Map();   // name -> WaSession instance
let activeName = 'default';

class WaSession {
  constructor(name, sessionDir, phone) {
    this.name = name;
    this.sessionDir = sessionDir;
    this.phone = phone || '';
    this.sock = null;
    this.status = 'disconnected';
    this.me = null;
    this.pairingCode = null;
    this.qrString = null;
    this.chats = new Map();
    this.startedAt = Date.now();
    this.PACING = {
      minGapMs: parseInt(process.env.WA_SEND_MIN_GAP_MS || '1200', 10),
      dailyCap: parseInt(process.env.WA_DAILY_SEND_CAP || '1000', 10),
      day: new Date().toISOString().slice(0, 10),
      sentToday: 0,
      lastSend: 0,
    };
    this.stats = { started: Date.now(), sent: 0, received: 0, autoreplies: 0 };
    this.arState = {};   // jid -> last autoreply ts
    this.arHist = {};    // jid -> recent AI context
    this.storeDir = path.join(this.sessionDir, 'store');
  }

  storeMessage(m) {
    try {
      const jid = m.key && m.key.remoteJid;
      if (!jid || jid === 'status@broadcast' || jid.endsWith('@newsletter')) return;
      const dir = path.join(this.storeDir, jid.replace(/[^A-Za-z0-9@._-]/g, '_'));
      fs.mkdirSync(dir, { recursive: true });
      const id = (m.key.id || Date.now()) + '.json';
      fs.writeFileSync(path.join(dir, id), JSON.stringify({ ...m, _profile: this.name }));
      const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort();
      if (files.length > 200) for (const f of files.slice(0, files.length - 200)) { try { fs.unlinkSync(path.join(dir, f)); } catch (_) {} }
    } catch (_) {}
  }

  getStoreMessages(jid, limit) {
    try {
      const dir = path.join(this.storeDir, String(jid).replace(/[^A-Za-z0-9@._-]/g, '_'));
      if (!fs.existsSync(dir)) return [];
      return fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort()
        .slice(-(limit || 50)).map(f => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { return null; } }).filter(Boolean);
    } catch (_) { return []; }
  }

  findMessage(jid, messageId) {
    return this.getStoreMessages(jid, 200).find(m => m.key && m.key.id === messageId) || null;
  }

  getStats() {
    return { profile: this.name, webhook_url: webhookUrl() || null, webhook_failures: _hookFailures,
      uptime_s: Math.round((Date.now() - this.stats.started) / 1000), sent: this.stats.sent,
      received: this.stats.received, autoreplies: this.stats.autoreplies,
      sent_today: this.PACING.sentToday, daily_cap: this.PACING.dailyCap, min_gap_ms: this.PACING.minGapMs };
  }

  getStatus() {
    return {
      profile: this.name, active: this.name === activeName,
      status: this.status, me: this.me, phone: this.phone || undefined,
      session_dir: this.sessionDir, session_exists: fs.existsSync(path.join(this.sessionDir, 'creds.json')),
      chats_known: this.chats.size, uptime_s: Math.round((Date.now() - this.startedAt) / 1000),
    };
  }

  requireSock() {
    if (!this.sock || this.status !== 'open') {
      throw new Error('WhatsApp is not connected (profile: ' + this.name + ', status: ' + this.status + '). Pair the number first: run `npm run pair` or set WA_PHONE_NUMBER, or use wa_profile_add for extra numbers.');
    }
    return this.sock;
  }

  async connect() {
    if (!AUTOCONNECT && this.name === 'default') { this.status = 'disconnected'; log('WA_AUTOCONNECT=0 — staying offline (protocol test mode).'); return; }
    const {
      default: makeWASocket,
      useMultiFileAuthState,
      DisconnectReason,
      fetchLatestBaileysVersion
    } = require('@whiskeysockets/baileys');

    if (!fs.existsSync(this.sessionDir)) fs.mkdirSync(this.sessionDir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(this.sessionDir);
    let version;
    try { version = (await fetchLatestBaileysVersion()).version; } catch (_) { version = undefined; }

    this.status = 'connecting';
    const self = this;
    const sock = makeWASocket({
      version,
      auth: state,
      agent: proxyAgent(),
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: ['WhatsApp MCP', 'Chrome', '1.0.0'],
      syncFullHistory: false,
      markOnlineOnConnect: false
    });
    this.sock = sock;

    sock.ev.on('creds.update', saveCreds);

    // anti-ban pacing (per profile)
    const origSend = sock.sendMessage.bind(sock);
    sock.sendMessage = async (jid, content, opts) => {
      const now = Date.now();
      const today = new Date(now).toISOString().slice(0, 10);
      if (today !== this.PACING.day) { this.PACING.day = today; this.PACING.sentToday = 0; }
      if (this.PACING.dailyCap > 0 && this.PACING.sentToday >= this.PACING.dailyCap) {
        throw new Error('daily send cap reached for profile ' + this.name + ' (' + this.PACING.dailyCap + ') — protects the number from bans; raise WA_DAILY_SEND_CAP if you really need more');
      }
      const wait = this.PACING.lastSend + this.PACING.minGapMs - now;
      if (wait > 0) await new Promise(r => setTimeout(r, wait));
      const r = await origSend(jid, content, opts);
      this.PACING.lastSend = Date.now();
      this.PACING.sentToday++; this.stats.sent++;
      return r;
    };

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      try { await self.handleMessages({ messages, type }); } catch (e) { log('[' + self.name + '] message handler error:', e.message); }
    });

    sock.ev.on('connection.update', async (u) => {
      const { connection, lastDisconnect, qr } = u;
      if (qr) {
        this.qrString = qr;
        if (!state.creds.registered && this.phone && !this.pairingCode) {
          this.status = 'pairing';
          try {
            this.pairingCode = await sock.requestPairingCode(this.phone, process.env.WA_PAIR_CODE || 'VYLUXMCP');
            log('[' + this.name + '] PAIRING CODE for +' + this.phone + ': ' + this.pairingCode);
          } catch (e) { log('[' + this.name + '] pairing code request failed:', e.message); this.status = 'qr'; }
        } else {
          this.status = 'qr';
          log('[' + this.name + '] QR received — run `npm run pair` or wa_profile_add.');
        }
      }
      if (connection === 'open') {
        this.status = 'open';
        this.me = { id: sock.user && sock.user.id, name: sock.user && sock.user.name };
        log('[' + this.name + '] connected as', JSON.stringify(this.me));
      }
      if (connection === 'close') {
        this.pairingCode = null;
        this.qrString = null;
        const code = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output && lastDisconnect.error.output.statusCode;
        const loggedOut = code === DisconnectReason.loggedOut;
        this.status = 'disconnected';
        log('[' + this.name + '] connection closed, code', code, loggedOut ? '(logged out)' : '— reconnecting in 3s');
        if (!loggedOut) setTimeout(() => this.connect().catch((e) => log('[' + this.name + '] reconnect failed:', e.message)), 3000);
      }
    });

    // CRM durable-wait resume loop (v4.0): every 60s, resume automations whose wait expired
    if (!this._crmResumeTimer) {
      this._crmResumeTimer = setInterval(() => {
        try {
          const engine = require('./crm-engine');
          const crm = require('./crm');
          const p = crm.pendings();
          const now = Date.now();
          const due = p.filter(x => x.resume_at <= now);
          if (!due.length) return;
          crm.savePendings(p.filter(x => x.resume_at > now));
          for (const item of due) {
            const a = crm.automationList().find(x => x.id === item.automation_id);
            if (!a || !a.active) continue;
            const contact = crm.contactFind(item.contact);
            if (!contact) continue;
            const jid = item.contact + '@s.whatsapp.net';
            const send = (t) => this.sock.sendMessage(jid, { text: t }).catch(() => {});
            engine.runSteps({ ...a, steps: item.remaining || [] }, { contact, text: '', send, profile: item.profile }).catch(() => {});
          }
        } catch (_) {}
      }, 60000);
      this._crmResumeTimer.unref();
    }
    sock.ev.on('chats.upsert', (list) => {
      for (const c of list || []) {
        if (c && c.id) this.chats.set(c.id, { id: c.id, name: c.name || '', unreadCount: c.unreadCount || 0, conversationTimestamp: c.conversationTimestamp || 0 });
      }
    });
    sock.ev.on('chats.update', (list) => {
      for (const c of list || []) {
        if (c && c.id) this.chats.set(c.id, Object.assign({}, this.chats.get(c.id), c));
      }
    });
    return this;
  }

  async handleMessages({ messages, type }) {
    if (type !== 'notify') return;
    for (const m of messages) {
      try { this.storeMessage(m); } catch (_) {}
      if (!m.key || m.key.fromMe) this.stats.received++;
      try { fireWebhook(m, this.name); } catch (_) {}
    }
    const cfg = arRead();
    const rulesCfg = readRules();
    const owner = (process.env.WA_OWNER_NUMBER || '').replace(/\D/g, '');
    for (const m of messages) {
      if (!m.key || m.key.fromMe) continue;
      const jid = m.key.remoteJid || '';
      if (!jid.endsWith('@s.whatsapp.net')) continue;
      if (m.key.remoteJid === 'status@broadcast') continue;
      const text0 = (m.message && (m.message.conversation || (m.message.extendedTextMessage && m.message.extendedTextMessage.text))) || '';
      // ── CRM hooks (v4.0): auto-upsert contact + fire automations ──
      try {
        const crm = require('./crm');
        const fromNum = jid.split('@')[0];
        const existed = crm.contactFind(fromNum);
        const contact = crm.contactUpsert({ phone: fromNum, name: (m.pushName || undefined) });
        crm.contactTouch(fromNum, true);
        const crmDispatch = require('./crm-engine');
        crmDispatch.fire({
          trigger: existed ? 'message_received' : 'first_inbound_message',
          contact,
          text: text0,
          send: (t) => this.sock.sendMessage(jid, { text: t }).catch(() => {}),
          profile: this.name,
        });
      } catch (_) {}
      if (m.key.fromMe && text0) {
        rulesCfg.handoff[jid] = Date.now();
        try { writeRules(rulesCfg); } catch (_) {}
        continue;
      }
      const handoffUntil = (rulesCfg.handoff[jid] || 0) + (rulesCfg.handoff_minutes || 120) * 60000;
      if (Date.now() < handoffUntil) { log('[' + this.name + '] handoff paused for', jid); continue; }
      let ruleReply = null;
      for (const rule of (rulesCfg.rules || [])) {
        try {
          const hay = text0.toLowerCase();
          const hit = rule.match_all ? rule.keywords.every(k => hay.includes(k.toLowerCase())) : rule.keywords.some(k => hay.includes(k.toLowerCase()));
          if (!hit) continue;
          if (rule.reply) ruleReply = rule.reply;
          if (rule.notify_owner && owner) {
            const fromNum = (m.key.participant || jid).split('@')[0];
            this.sock.sendMessage(owner + '@s.whatsapp.net', { text: '[WA-MCP rule "' + (rule.name || 'untitled') + '"] ' + fromNum + ' said: ' + text0.slice(0, 200) }).catch(() => {});
          }
          break;
        } catch (_) {}
      }
      if (owner && text0) {
        const fromNum = (m.key.participant || jid).split('@')[0];
        const isVip = (rulesCfg.vips || []).some(v => String(v).replace(/\D/g, '') === fromNum);
        const isFirst = !this.arState[jid];
        if (isVip || isFirst) {
          this.sock.sendMessage(owner + '@s.whatsapp.net', { text: (isVip ? '[VIP message] ' : '[New contact] ') + fromNum + ': ' + text0.slice(0, 200) }).catch(() => {});
        }
      }
      if (ruleReply) {
        try {
          await this.sock.sendPresenceUpdate('composing', jid);
          await new Promise(r => setTimeout(r, 600));
          await this.sock.sendMessage(jid, { text: ruleReply });
          await this.sock.sendPresenceUpdate('paused', jid).catch(() => {});
          this.stats.autoreplies++;
          log('[' + this.name + '] rule ->', jid);
        } catch (e) { log('[' + this.name + '] rule send failed:', e.message); }
        continue;
      }
      if (!cfg || !cfg.enabled) continue;
      const now = Date.now();
      const last = this.arState[jid] || 0;
      const cooldownMs = (cfg.cooldown_h || 6) * 3600 * 1000;
      if (now - last < cooldownMs) continue;
      const hour = ((new Date().getUTCHours() + (cfg.tz_offset || 0)) % 24 + 24) % 24;
      const inHours = hour >= (cfg.start_hour || 8) && hour < (cfg.end_hour || 20);
      let body2 = (inHours ? cfg.inside : cfg.outside) || cfg.inside;
      if (!body2) continue;
      this.arState[jid] = now;
      if (cfg.ai && cfg.ai.enabled && process.env.WA_AI_URL) {
        try {
          await this.sock.sendPresenceUpdate('composing', jid);
          const sys = cfg.ai.system || 'You are the WhatsApp assistant of VYLUX TECH (vyluxtech.com). Reply briefly and helpfully.';
          const history = (this.arHist[jid] || []).slice(-6);
          history.push({ role: 'user', content: text0.slice(0, 2000) });
          const r0 = await fetch(process.env.WA_AI_URL.replace(/\/$/, '') + '/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(process.env.WA_AI_KEY ? { Authorization: 'Bearer ' + process.env.WA_AI_KEY } : {}) },
            body: JSON.stringify({ model: process.env.WA_AI_MODEL || 'deepseek-v4.1-flash-abliterated',
              messages: [{ role: 'system', content: sys }, ...history], max_tokens: 300 }),
            signal: AbortSignal.timeout(60000),
          });
          const d0 = await r0.json();
          const reply = d0 && d0.choices && d0.choices[0] && d0.choices[0].message && d0.choices[0].message.content;
          if (reply) { body2 = reply.trim(); history.push({ role: 'assistant', content: body2 }); this.arHist[jid] = history.slice(-8); }
        } catch (e) { log('[' + this.name + '] AI failed, using static:', e.message); }
      }
      await this.sock.sendMessage(jid, { text: body2 });
      this.stats.autoreplies++;
      await this.sock.sendPresenceUpdate('paused', jid).catch(() => {});
      log('[' + this.name + '] autoreply ->', jid, inHours ? '(hours)' : '(after hours)');
    }
  }
}

// ── registry helpers ──
function profileDir(name) {
  if (name === 'default') return SESSION_DIR;
  return path.join(PROFILES_DIR, name.replace(/[^a-z0-9_-]/gi, '_'));
}
function getProfile(name) {
  const n = name || activeName;
  if (!sessions.has(n)) sessions.set(n, new WaSession(n, profileDir(n), n === 'default' ? PHONE : ''));
  return sessions.get(n);
}
function listProfiles() {
  const out = [];
  const names = new Set(['default']);
  try {
    if (fs.existsSync(PROFILES_DIR)) for (const d of fs.readdirSync(PROFILES_DIR)) {
      if (fs.existsSync(path.join(PROFILES_DIR, d, 'creds.json'))) names.add(d);
      else names.add(d); // still list it (pairing in progress)
    }
  } catch (_) {}
  for (const n of names) {
    const s = sessions.get(n) || getProfile(n);
    out.push(s.getStatus());
  }
  return out;
}
async function connectAll() {
  const names = ['default'];
  try {
    if (fs.existsSync(PROFILES_DIR)) for (const d of fs.readdirSync(PROFILES_DIR)) if (!names.includes(d)) names.push(d);
  } catch (_) {}
  for (const n of names) {
    try { await getProfile(n).connect(); } catch (e) { log('[' + n + '] connect failed:', e.message); }
    await new Promise(r => setTimeout(r, 1500)); // stagger connections
  }
}

async function connect(profile) { return getProfile(profile).connect(); }
function getStatus(profile) { return getProfile(profile).getStatus(); }
function getQr(profile) { return getProfile(profile).qrString || null; }
function getSock(profile) { return getProfile(profile).sock; }
function getChats(profile) { return Array.from(getProfile(profile).chats.values()); }
function getStoreMessages(jid, limit, profile) { return getProfile(profile).getStoreMessages(jid, limit); }
function getStats(profile) { return getProfile(profile).getStats(); }
function requireSock(profile) { return getProfile(profile).requireSock(); }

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
function fireWebhook(m, profile) {
  const url = webhookUrl();
  if (!url || !m.key) return;
  const mm = m.message || {};
  const payload = {
    event: 'message',
    profile: profile || activeName,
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

module.exports = {
  connect, connectAll, getStatus, getSock, requireSock, getChats, getQr,
  SESSION_DIR, getStats, getStoreMessages, fetchBufferFromUrl,
  // multi-profile API (v3.0)
  listProfiles, getProfile, profileDir,
  activeProfile: () => activeName,
  setActiveProfile: (n) => { getProfile(n); activeName = n; return activeName; },
  removeProfile: (n) => {
    const s = sessions.get(n);
    if (s && s.sock) { try { s.sock.end(undefined, 'internal'); } catch (_) {} }
    sessions.delete(n);
    const d = profileDir(n);
    if (n !== 'default' && fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
    return true;
  },
};
