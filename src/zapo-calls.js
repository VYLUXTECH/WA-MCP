// zapo-calls.js — optional REAL WhatsApp voice-call layer for VYLUX WA-MCP.
// zapo-js (https://www.npmjs.com/package/zapo-js) is a full WA Web client whose
// voip plugin does actual 1:1 calls (WebRTC, MLow codec) — something Baileys
// cannot do. It runs as a SECOND linked device alongside the Baileys session:
// Baileys handles messaging, zapo handles calls.
//
// Enable with WA_ENABLE_CALLS=true. Pair the calls device once via wa_calls_pair.
// Policy on incoming calls: WA_CALL_POLICY = reject (default) | ignore | accept.

const path = require('path');
const fs = require('fs');

const state = {
  started: false, available: false, error: null,
  client: null, voip: null, pairingCode: null, connected: false, meJid: '',
  calls: new Map(),      // callId -> {callId, peerJid, direction, state, startedAt, endedAt}
  order: [],             // callIds, newest last
  policy: (process.env.WA_CALL_POLICY || 'reject').toLowerCase(),
  handled: 0, rejected: 0, accepted: 0,
};

function record(call, fallbackState) {
  const id = call.callId || call.id || String(Date.now());
  const prev = state.calls.get(id) || {};
  const info = {
    callId: id,
    peerJid: call.peerJid || call.from || prev.peerJid || null,
    direction: call.direction || prev.direction || 'incoming',
    state: call.state || fallbackState,
    isVideo: !!(call.isVideo || prev.isVideo),
    startedAt: prev.startedAt || Date.now(),
    endedAt: (call.state === 'ended' || fallbackState === 'ended') ? Date.now() : (prev.endedAt || null),
  };
  state.calls.set(id, info);
  state.order = state.order.filter(x => x !== id); state.order.push(id);
  if (state.order.length > 50) { state.calls.delete(state.order.shift()); }
  return info;
}

async function start() {
  if (state.started) return state;
  state.started = true;
  try {
    // zapo-js is ESM-only — dynamic import from CommonJS
    const [{ WaClient, createStore }, { voipPlugin }, { createSqliteStore }] = await Promise.all([
      import('zapo-js'), import('@zapo-js/voip'), import('@zapo-js/store-sqlite'),
    ]);
    const dataDir = process.env.ZAPO_DATA_DIR || path.join(__dirname, '..', 'zapo-data');
    fs.mkdirSync(dataDir, { recursive: true });
    const store = createStore({
      backends: { sqlite: createSqliteStore({ path: path.join(dataDir, 'zapo.sqlite') }) },
      providers: {
        auth: 'sqlite', signal: 'sqlite', preKey: 'sqlite', session: 'sqlite',
        identity: 'sqlite', senderKey: 'sqlite', appState: 'sqlite', privacyToken: 'sqlite',
        messages: 'sqlite', threads: 'sqlite', contacts: 'sqlite',
      },
    });
    const client = new WaClient({
      store, sessionId: 'wa-mcp-calls',
      deviceBrowser: 'safari', deviceOsDisplayName: 'Mac OS',
      plugins: [voipPlugin()],
    });
    client.on('voip_call_incoming', (call) => {
      const info = record(call, 'incoming');
      if (state.policy === 'reject') { state.voip.rejectCall(info.callId).catch(() => {}); state.rejected++; }
      else if (state.policy === 'accept') { state.voip.acceptCall(info.callId).catch(() => {}); state.accepted++; }
      state.handled++;
    });
    client.on('voip_call_state', (call) => record(call, call.state));
    client.on('voip_call_ended', (call) => record(call, 'ended'));
    client.on('voip_call_error', (err) => { state.error = String(err && err.message || err); });
    client.on('credentials.update', () => {});
    client.on('connection.update', (u) => {
      const c = u && (u.connection || u.state);
      if (c === 'open') { state.connected = true; try { state.meJid = (client.getCredentials() || {}).meJid || state.meJid; } catch (_) {} }
      if (c === 'close') state.connected = false;
    });
    state.client = client;
    state.voip = client.voip || null;
    state.available = true;
    state.error = null;
    await client.connect();
    try { const creds = client.getCredentials(); if (creds && creds.meJid) { state.meJid = creds.meJid; state.connected = true; } } catch (_) {}
  } catch (e) {
    state.available = false;
    state.error = String(e && e.message || e);
  }
  return state;
}

async function pair(phone) {
  const s = await start();
  if (!s.available) return { ok: false, error: s.error || 'zapo-js not installed (npm i zapo-js @zapo-js/voip @zapo-js/store-sqlite)' };
  const code = await s.client.auth.requestPairingCode(String(phone).replace(/\D/g, ''), false, process.env.WA_PAIR_CODE || 'VYLUXMCP');
  state.pairingCode = code;
  return { ok: true, code, note: 'enter on the phone within ~60s — this links the CALLS device (a second linked device)' };
}

function status() {
  const recent = state.order.slice(-10).reverse().map(id => state.calls.get(id));
  return {
    enabled: process.env.WA_ENABLE_CALLS === 'true',
    available: state.available, connected: state.connected, meJid: state.meJid,
    policy: state.policy, error: state.error,
    pairing_code_pending: state.pairingCode || null,
    totals: { seen: state.handled, rejected: state.rejected, accepted: state.accepted },
    recent_calls: recent,
    note: 'zapo-js powers REAL voice calls; Baileys handles messaging. Two linked devices total.',
  };
}

async function action(callIdOrLatest, act) {
  const s = await start();
  if (!s.available || !s.voip) return { ok: false, error: 'calls layer not available' };
  let id = callIdOrLatest;
  if (!id || id === 'latest') id = state.order[state.order.length - 1];
  if (!id || !state.calls.has(id)) return { ok: false, error: 'no such call id' };
  if (act === 'accept') { await s.voip.acceptCall(id); state.accepted++; }
  else if (act === 'reject') { await s.voip.rejectCall(id); state.rejected++; }
  else if (act === 'end') { await s.voip.endCall(id); }
  else return { ok: false, error: 'action must be accept|reject|end' };
  const info = state.calls.get(id); info.state = act === 'end' ? 'ended' : act + 'ed';
  return { ok: true, call: info };
}

module.exports = { start, pair, status, action, _state: state };
