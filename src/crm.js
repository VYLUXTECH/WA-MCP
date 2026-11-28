// WA-MCP CRM layer — v4.0 (concepts ported from wacrm: contacts, tags, pipelines,
// durable automations, crash-safe broadcast leases). By VYLUX TECH.
'use strict';
const fs = require('fs');
const path = require('path');

const CRM_DIR = path.join(__dirname, 'crm');
const CRM = {
  contacts: path.join(CRM_DIR, 'contacts.json'),
  automations: path.join(CRM_DIR, 'automations.json'),
  deals: path.join(CRM_DIR, 'deals.json'),
  leases: path.join(CRM_DIR, 'leases.json'),
};
for (const f of Object.values(CRM)) {
  if (!fs.existsSync(f)) {
    fs.mkdirSync(CRM_DIR, { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ items: [], seq: 0 }, null, 2));
  }
}

function read(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return { items: [], seq: 0 }; } }
function write(f, d) { fs.mkdirSync(CRM_DIR, { recursive: true }); fs.writeFileSync(f, JSON.stringify(d, null, 2)); }
function nextId(f, prefix) { const d = read(f); d.seq = (d.seq || 0) + 1; write(f, d); return prefix + d.seq; }

// ── contacts ────────────────────────────────────────────────────────────
function normalizePhone(p) { return String(p || '').replace(/\D/g, ''); }

function contactUpsert({ phone, name, tags = [], fields = {}, notes = '' }) {
  const d = read(CRM.contacts);
  const key = normalizePhone(phone);
  if (!key) throw new Error('phone required');
  let c = d.items.find(x => x.phone === key);
  if (!c) {
    c = { id: nextId(CRM.contacts, 'c'), phone: key, name: name || key, tags: [], fields: {}, notes: '', created: Date.now(), updated: Date.now(), last_inbound: null, msg_count: 0 };
    d.items.push(c);
  }
  if (name) c.name = name;
  for (const t of tags) if (!c.tags.includes(t)) c.tags.push(t);
  Object.assign(c.fields, fields);
  if (notes) c.notes = c.notes ? c.notes + '\n' + notes : notes;
  c.updated = Date.now();
  write(CRM.contacts, d);
  return c;
}

function contactFind(phone) {
  const key = normalizePhone(phone);
  return read(CRM.contacts).items.find(x => x.phone === key) || null;
}

function contactList({ tag, q } = {}) {
  let items = read(CRM.contacts).items;
  if (tag) items = items.filter(c => c.tags.includes(tag));
  if (q) { const lq = q.toLowerCase(); items = items.filter(c => (c.name + ' ' + c.phone + ' ' + JSON.stringify(c.fields)).toLowerCase().includes(lq)); }
  return items;
}

function contactTag(phone, tag, remove = false) {
  const d = read(CRM.contacts);
  const c = d.items.find(x => x.phone === normalizePhone(phone));
  if (!c) throw new Error('contact not found: ' + phone);
  if (remove) c.tags = c.tags.filter(t => t !== tag);
  else if (!c.tags.includes(tag)) c.tags.push(tag);
  c.updated = Date.now();
  write(CRM.contacts, d);
  return c;
}

function contactTouch(phone, inbound = true) {
  const d = read(CRM.contacts);
  const c = d.items.find(x => x.phone === normalizePhone(phone));
  if (c) { c.last_inbound = inbound ? Date.now() : c.last_inbound; c.msg_count = (c.msg_count || 0) + 1; write(CRM.contacts, d); }
  return c || null;
}

// ── deals (pipeline) ────────────────────────────────────────────────────
const STAGES = ['lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost'];

function dealCreate({ contact_phone, title, value = 0, stage = 'lead' }) {
  if (!STAGES.includes(stage)) throw new Error('stage must be one of: ' + STAGES.join(', '));
  const d = read(CRM.deals);
  const deal = { id: nextId(CRM.deals, 'd'), contact: normalizePhone(contact_phone), title, value: Number(value) || 0, stage, history: [{ stage, at: Date.now() }], created: Date.now(), updated: Date.now() };
  d.items.push(deal);
  write(CRM.deals, d);
  return deal;
}

function dealMove(id, stage) {
  if (!STAGES.includes(stage)) throw new Error('stage must be one of: ' + STAGES.join(', '));
  const d = read(CRM.deals);
  const deal = d.items.find(x => x.id === id);
  if (!deal) throw new Error('deal not found: ' + id);
  deal.stage = stage;
  deal.history.push({ stage, at: Date.now() });
  deal.updated = Date.now();
  write(CRM.deals, d);
  return deal;
}

function dealList({ stage } = {}) {
  let items = read(CRM.deals).items;
  if (stage) items = items.filter(x => x.stage === stage);
  return items;
}

// ── automations engine (wacrm concept: trigger × steps, durable wait) ──
const TRIGGERS = ['message_received', 'first_inbound_message', 'keyword_match', 'contact_created', 'tag_added'];
const STEPS = ['send_message', 'add_tag', 'wait', 'condition', 'create_deal', 'webhook'];

function automationAdd({ name, trigger, trigger_config = {}, steps }) {
  if (!TRIGGERS.includes(trigger)) throw new Error('trigger must be one of: ' + TRIGGERS.join(', '));
  if (!Array.isArray(steps) || !steps.length) throw new Error('steps required');
  for (const s of steps) {
    if (!STEPS.includes(s.type)) throw new Error('step type must be one of: ' + STEPS.join(', '));
  }
  const d = read(CRM.automations);
  const a = { id: nextId(CRM.automations, 'a'), name: name || 'automation', trigger, trigger_config, steps, active: true, runs: 0, failures: 0, created: Date.now(), last_run: null };
  d.items.push(a);
  write(CRM.automations, d);
  return a;
}

function automationList() { return read(CRM.automations).items; }
function automationDelete(id) {
  const d = read(CRM.automations);
  const before = d.items.length;
  d.items = d.items.filter(x => x.id !== id);
  write(CRM.automations, d);
  return d.items.length < before;
}
function automationToggle(id, active) {
  const d = read(CRM.automations);
  const a = d.items.find(x => x.id === id);
  if (!a) throw new Error('automation not found: ' + id);
  a.active = !!active;
  write(CRM.automations, d);
  return a;
}

// pending executions = durable `wait` (wacrm concept: context JSONB + resume)
function pendings() { return read(CRM.automations).pending || []; }
function savePendings(list) { const d = read(CRM.automations); d.pending = list; write(CRM.automations, d); }

// ── broadcast lease (wacrm concept: crash-safe resumable delivery) ──────
const LEASE_STALE_MS = 30 * 60 * 1000;

function leaseAcquire(broadcastId) {
  const d = read(CRM.leases);
  const now = Date.now();
  let l = d.items.find(x => x.id === broadcastId);
  if (l && l.held && now - l.stamped < LEASE_STALE_MS) return { held: false, reason: 'locked by another worker' };
  if (!l) { l = { id: broadcastId, cursor: 0 }; d.items.push(l); }
  l.held = true; l.stamped = now; l.lease = 'L' + now.toString(36);
  write(CRM.leases, d);
  return { held: true, lease: l.lease, cursor: l.cursor || 0 };
}

function leaseCursor(broadcastId, cursor, lease) {
  const d = read(CRM.leases);
  const l = d.items.find(x => x.id === broadcastId);
  if (l && l.lease === lease) { l.cursor = cursor; l.stamped = Date.now(); write(CRM.leases, d); }
}

function leaseRelease(broadcastId, lease) {
  const d = read(CRM.leases);
  const l = d.items.find(x => x.id === broadcastId);
  if (l && l.lease === lease) { l.held = false; l.done = true; write(CRM.leases, d); }
}

module.exports = {
  CRM, STAGES, TRIGGERS, STEPS, LEASE_STALE_MS,
  contactUpsert, contactFind, contactList, contactTag, contactTouch,
  dealCreate, dealMove, dealList,
  automationAdd, automationList, automationDelete, automationToggle, pendings, savePendings,
  leaseAcquire, leaseCursor, leaseRelease,
};
