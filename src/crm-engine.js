// CRM automation runner — executes steps for fired triggers (wacrm engine concept).
// Never throws: all failures logged to automations.json failures count.
'use strict';
const crm = require('./crm');

function matchTrigger(a, { trigger, contact, text }) {
  // keyword_match fires on any inbound message event; message_received covers first_inbound too
  const inbound = trigger === 'message_received' || trigger === 'first_inbound_message';
  if (a.trigger === 'keyword_match') {
    if (!inbound) return false;
  } else if (a.trigger !== trigger) {
    const compatible = (a.trigger === 'message_received' && trigger === 'first_inbound_message');
    if (!compatible) return false;
  }
  if (a.trigger === 'keyword_match') {
    const kws = (a.trigger_config && a.trigger_config.keywords) || [];
    if (!kws.length) return false;
    const hay = String(text || '').toLowerCase();
    const hit = kws.some(k => hay.includes(String(k).toLowerCase()));
    if (!hit) return false;
  }
  if (a.trigger === 'tag_added') {
    const t = a.trigger_config && a.trigger_config.tag;
    if (!t || !contact.tags.includes(t)) return false;
  }
  return true;
}

async function runSteps(a, ctx, depth = 0) {
  const results = [];
  if (depth > 5) return results; // condition-chain cap
  for (const step of a.steps || []) {
    try {
      if (step.type === 'send_message') {
        const text = String(step.text || '').replace(/\{name\}/g, ctx.contact.name || '').replace(/\{text\}/g, ctx.text || '');
        await ctx.send(text);
        results.push('sent message');
      } else if (step.type === 'add_tag') {
        crm.contactTag(ctx.contact.phone, step.tag);
        results.push('tagged ' + step.tag);
      } else if (step.type === 'create_deal') {
        crm.dealCreate({ contact_phone: ctx.contact.phone, title: step.title || 'Deal — ' + ctx.contact.name, value: step.value || 0 });
        results.push('deal created');
      } else if (step.type === 'webhook') {
        // SSRF guard: only http(s), block private hosts (wacrm concept)
        const url = String(step.url || '');
        if (!/^https?:\/\//i.test(url) || /localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\./.test(url)) {
          results.push('webhook blocked (ssrf guard)');
        } else {
          fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event: a.trigger, contact: ctx.contact.phone, text: ctx.text, profile: ctx.profile }), signal: AbortSignal.timeout(10000) }).catch(() => {});
          results.push('webhook fired');
        }
      } else if (step.type === 'wait') {
        const ms = Math.min((Number(step.minutes) || 1) * 60000, 24 * 60 * 60 * 1000);
        results.push('wait ' + (ms / 60000) + 'min (durable)');
        // durable: save pending with remaining steps, resume later
        const p = crm.pendings();
        p.push({ automation_id: a.id, contact: ctx.contact.phone, resume_at: Date.now() + ms, remaining: (a.steps || []).slice((a.steps || []).indexOf(step) + 1), profile: ctx.profile });
        crm.savePendings(p);
        return results; // stop this pass; resume later
      } else if (step.type === 'condition') {
        const val = String((ctx.contact.fields || {})[step.field] || '');
        const branch = val === String(step.equals) ? (step.then || []) : (step.else || []);
        const sub = { ...a, steps: branch };
        results.push(...await runSteps(sub, ctx, depth + 1));
      }
    } catch (e) {
      results.push('step error: ' + (e.message || String(e)).slice(0, 80));
    }
  }
  return results;
}

function fire({ trigger, contact, text, send, profile }) {
  const items = crm.automationList().filter(a => a.active && matchTrigger(a, { trigger, contact, text }));
  if (!items.length) return;
  const ctx = { contact, text, send, profile };
  for (const a of items) {
    runSteps(a, ctx).then(results => {
      const d = require('./crm');
      const list = d.automationList();
      const row = list.find(x => x.id === a.id);
      if (row) {
        row.runs = (row.runs || 0) + 1;
        row.last_run = Date.now();
        if (results.some(r => String(r).startsWith('step error'))) row.failures = (row.failures || 0) + 1;
        d.write ? null : null;
        const fs = require('fs');
        const path = require('path');
        const f = path.join(__dirname, 'crm', 'automations.json');
        const all = JSON.parse(fs.readFileSync(f, 'utf8'));
        const r2 = all.items.find(x => x.id === a.id);
        if (r2) { r2.runs = row.runs; r2.last_run = row.last_run; r2.failures = row.failures; fs.writeFileSync(f, JSON.stringify(all, null, 2)); }
      }
    }).catch(() => {});
  }
}

// resume durable waits (call periodically)
async function resumePendings() {
  const p = crm.pendings();
  if (!p.length) return;
  const now = Date.now();
  const due = p.filter(x => x.resume_at <= now);
  if (!due.length) return;
  crm.savePendings(p.filter(x => x.resume_at > now));
  for (const item of due) {
    const a = crm.automationList().find(x => x.id === item.automation_id);
    if (!a || !a.active) continue;
    const contact = crm.contactFind(item.contact);
    if (!contact) continue;
    // note: send fn is re-resolved by the caller wiring; pendings store profile name
    await runSteps({ ...a, steps: item.remaining }, { contact, text: '', send: null, profile: item.profile }).catch(() => {});
  }
}

module.exports = { fire, resumePendings, matchTrigger, runSteps };
