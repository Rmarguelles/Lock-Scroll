// The write tools: use_key, add_job, update_job, add_purchase,
// receive_purchase.
//
// The bridge never writes the app's data itself. The app uploads each store
// whole, so anything written into a store beside it would be overwritten by
// the next device that syncs. Instead a write is queued as a request,
// users/<uid>/agent/w_<hash>, and the app carries it out with its own code the
// next time it is open and signed in, then syncs it to every device like any
// other change (see applyAgentWrites() in index.html).
//
// So the answer to a write is a plan: what it will change, worked out from
// the snapshot with the writes the app has not applied yet laid over it, so
// that two writes in a row each see the other. The app records what really
// changed when it applies the write (list_writes shows both).
import { createHash, randomUUID } from 'node:crypto';
import { pnKey, findKey } from './tools.js';

export const WRITE_TOOLS = ['use_key', 'add_job', 'update_job', 'add_purchase', 'receive_purchase'];

// How far back the bridge looks for writes the snapshot may not show yet
export const WRITES_WINDOW_DAYS = 60;

const norm = s => String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]/g, '');
const sha = s => createHash('sha256').update(String(s)).digest('hex');
const fail = error => ({ error });

// A request's document id: the same requestId always lands on the same
// document, which is what makes a repeat harmless.
export function writeDocId(requestId) {
  return 'w_' + sha('request:' + requestId).slice(0, 40);
}

function stable(v) {
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
  return JSON.stringify(v === undefined ? null : v);
}

// Firestore refuses undefined anywhere in a document
const clean = v => JSON.parse(JSON.stringify(v));

// ---- The data a write is planned against -----------------------------------

// The writes the snapshot does not show yet: queued, being applied, or applied
// on a device whose data has not been published since. snap.agentApplied
// lists the writes the snapshot already includes.
export function pendingWrites(writes, snap) {
  const done = new Set(snap.agentApplied || []);
  return writes.filter(w => !done.has(w.id) && ['queued', 'applying', 'applied'].includes(w.status));
}

export function buildState(snap, pending = []) {
  const stock = new Map();     // part number -> units (test keys linked to a key are that key's stock)
  const byKeyway = new Map();  // norm(keyway) -> units, for test keys counted by keyway
  for (const k of snap.keys || []) stock.set(String(k.pn), k.stock || 0);
  const testRows = [];
  for (const r of snap.testKeys || []) {
    testRows.push({ keyway: r.keyway, pn: r.pn || '' });
    if (r.pn) { if (!stock.has(r.pn)) stock.set(r.pn, r.qty || 0); }
    else byKeyway.set(norm(r.keyway), r.qty || 0);
  }
  const state = {
    snap, stock, byKeyway, testRows,
    jobs: (snap.jobs || []).map(j => ({ ...j })),
    orders: (snap.orders || []).map(o => ({ ...o, lines: (o.lines || []).map(l => ({ ...l })) }))
  };
  for (const w of pending) applyPending(state, w);
  return state;
}

function applyEffects(state, effects) {
  for (const e of (effects && effects.stock) || []) state.stock.set(e.pn, (state.stock.get(e.pn) || 0) + e.delta);
  for (const e of (effects && effects.testKeys) || []) {
    if (e.pn) state.stock.set(e.pn, (state.stock.get(e.pn) || 0) + e.delta);
    else state.byKeyway.set(norm(e.keyway), (state.byKeyway.get(norm(e.keyway)) || 0) + e.delta);
  }
}

// Where a job or order an agent added stands, for a refusal that names it.
// 'applied' means the app has it; the data agents read catches up at the
// app's next publish (seconds later).
const pendingNote = x => !x.pending ? ''
  : x.pending === 'applied' ? ', added by an agent write the app has already carried out'
  : ', queued by an agent; the app has not carried it out yet';

function applyPending(state, w) {
  // An applied write counts with what really changed; a queued one with its plan
  applyEffects(state, w.status === 'applied' && w.result && w.result.effects ? w.result.effects : w.effects);
  const input = w.input || {};
  if (w.tool === 'add_job' && input.mode === 'create' && input.job) state.jobs.unshift({ ...input.job, pending: w.status });
  else if ((w.tool === 'add_job' && input.mode === 'update') || w.tool === 'update_job') {
    const job = findJob(state, input.jobNumber);
    if (job) {
      Object.assign(job, input.changes || {});
      if ((input.changes || {}).testKeys) setLegacyTestFields(job);
    }
  } else if (w.tool === 'add_purchase' && input.order) {
    state.orders.unshift({ ...input.order, lines: input.order.lines.map(l => ({ ...l })), pending: w.status });
  } else if (w.tool === 'receive_purchase') {
    const o = state.orders.find(x => x.id === input.orderId);
    if (o) {
      for (const r of input.lines || []) {
        const l = o.lines.find(x => pnKey(x.pn) === pnKey(r.pn));
        if (l) l.qtyReceived = (l.qtyReceived || 0) + r.qty;
      }
      o.packages = (o.packages || []).concat([{ date: input.date, lines: input.lines || [] }]);
      o.status = orderStatus(o);
    }
  }
}

const orderStatus = o => o.status === 'cancelled' ? 'cancelled'
  : o.lines.every(l => (l.qtyReceived || 0) >= l.qty) ? 'received'
  : o.lines.some(l => (l.qtyReceived || 0) > 0) ? 'partial' : 'on order';

function findJob(state, jobNumber) {
  const want = String(jobNumber || '').trim();
  return want ? state.jobs.find(j => j.jobNumber && String(j.jobNumber).trim() === want) || null : null;
}

// ---- Checks shared by the planners -------------------------------------------

export function checkJobNumber(v) {
  const s = String(v == null ? '' : v).trim();
  const m = /^(\d{2})(\d{2})(\d{2})-(\d{2})$/.exec(s);
  if (!m) return fail('Job numbers look like YYMMDD-NN, e.g. 261204-01 (the date, then the job of that day). "' + s + '" does not.');
  const date = checkDate('20' + m[1] + '-' + m[2] + '-' + m[3], 'jobNumber');
  if (date.error) return fail('Job number ' + s + ' does not start with a real date (YYMMDD).');
  return { value: s, date: date.value };
}

export function checkDate(v, what) {
  const s = String(v == null ? '' : v).trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(s);
  const d = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
  if (!m || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) {
    return fail((what || 'date') + ' must be a date like 2026-12-04; got "' + s + '".');
  }
  return { value: m[1] + '-' + m[2] + '-' + m[3] };
}

const JOB_TYPE_ALIASES = {
  addkey: 'Add Key', add: 'Add Key', spare: 'Add Key', duplicate: 'Add Key', addkeys: 'Add Key',
  allkeyslost: 'All Keys Lost', akl: 'All Keys Lost', lostkeys: 'All Keys Lost', lostkey: 'All Keys Lost',
  diagnostics: 'Diagnostics', diagnostic: 'Diagnostics', diag: 'Diagnostics',
  ignitionlockrepair: 'Ignition/Lock Repair', ignitionrepair: 'Ignition/Lock Repair', lockrepair: 'Ignition/Lock Repair',
  ignition: 'Ignition/Lock Repair', ignitionlock: 'Ignition/Lock Repair'
};
// The app's own job types where the words match one; anything else as written
export const jobTypeName = t => JOB_TYPE_ALIASES[norm(t)] || String(t || '').trim();

function resolveTestKey(state, { keyway, pn }) {
  if (pn) {
    const row = state.testRows.find(r => r.pn && pnKey(r.pn) === pnKey(pn));
    if (row) return { keyway: row.keyway, pn: row.pn };
  }
  if (keyway) {
    // A keyway's first row is its main test key, the one the app takes from
    const row = state.testRows.find(r => norm(r.keyway) === norm(keyway));
    if (row) return { keyway: row.keyway, pn: row.pn };
  }
  return null;
}

const testQty = (state, t) => t.pn ? (state.stock.get(t.pn) || 0) : (state.byKeyway.get(norm(t.keyway)) || 0);

// Before and after for everything the effects touch, with a flag on whatever
// ends at zero or below. Nothing is refused for running out: the user may
// have stock the app does not know about, so it goes through and says so.
function summarize(state, effects, warnings) {
  const total = new Map();   // 'pn:<pn>' or 'kw:<keyway>' -> change
  const id = e => e.pn ? 'pn:' + e.pn : 'kw:' + norm(e.keyway);
  for (const e of [...effects.stock, ...effects.testKeys]) total.set(id(e), (total.get(id(e)) || 0) + e.delta);
  const row = (e, before) => {
    const change = total.get(id(e));
    const r = { before, after: before + change, change };
    if (r.after < 0) r.flag = 'negative';
    else if (r.after === 0 && change < 0) r.flag = 'zero';
    return r;
  };
  const flagText = (label, r) => r.flag === 'negative'
    ? label + ' goes to ' + r.after + ': more were used than the app had on record. Recount it in the app.'
    : label + ' is now at 0 (out of stock).';
  const seen = new Set();
  const stock = [];
  for (const e of effects.stock) {
    if (seen.has(id(e))) continue;
    seen.add(id(e));
    const r = { pn: e.pn, ...row(e, state.stock.get(e.pn) || 0) };
    if (r.flag) warnings.push(flagText(e.pn, r));
    stock.push(r);
  }
  const testKeys = [];
  for (const e of effects.testKeys) {
    const k = id(e) + '|' + norm(e.keyway);
    if (seen.has(k)) continue;
    seen.add(k);
    const r = { keyway: e.keyway, pn: e.pn || null, ...row(e, testQty(state, e)) };
    if (r.flag && !seen.has(id(e))) warnings.push(flagText('Test key ' + (e.pn || e.keyway + ' keyway'), r));
    seen.add(id(e));
    testKeys.push(r);
  }
  return { stock, testKeys };
}

// Keys a job used, by part number; an unknown part number refuses the write
function resolveKeysUsed(state, list) {
  const out = new Map();
  for (const u of list || []) {
    const hit = findKey(state.snap, u.pn);
    if (!hit) return fail('No key with part number "' + u.pn + '". Check it with search_keys; nothing was changed.');
    const pn = String(hit.key.pn);
    out.set(pn, (out.get(pn) || 0) + (u.qty == null ? 1 : u.qty));
  }
  return { value: [...out].map(([pn, qty]) => ({ pn, qty })) };
}

// Test keys a job used: a keyway or a test key part number, as a word or
// {keyway, pn, qty}. One the app has no test key on file for is kept on the
// job and taken from nothing, with a warning.
function resolveTestKeys(state, list, warnings) {
  const out = new Map();
  for (const t of list || []) {
    const item = typeof t === 'string' ? { keyway: t, pn: t } : t;
    const qty = item.qty == null ? 1 : item.qty;
    const hit = resolveTestKey(state, { keyway: item.keyway, pn: item.pn });
    const label = item.pn || item.keyway;
    if (!label) return fail('Each test key needs a keyway or a part number.');
    const rec = hit ? { keyway: hit.keyway, pn: hit.pn } : { keyway: String(item.keyway || item.pn), pn: '' };
    if (!hit) {
      warnings.push('No test key is on file for "' + label + '", so none was taken from stock. It is still listed on the job.');
      rec.notOnFile = true;
    }
    const k = norm(rec.keyway) + '|' + pnKey(rec.pn);
    const prev = out.get(k);
    out.set(k, { ...rec, qty: (prev ? prev.qty : 0) + qty });
  }
  return { value: [...out.values()] };
}

// The fields older records use for test keys (the first in the list and the
// total), kept in step with a new testKeys list the way the app does
// (agentSetLegacyTestFields). Otherwise an emptied list would read as the
// old fields' test key still on the job.
function setLegacyTestFields(rec) {
  const list = rec.testKeys || [];
  rec.testKeysUsed = list.reduce((n, x) => n + (x.qty || 0), 0);
  rec.testKeyway = list.length ? list[0].keyway : '';
  if (list.length && list[0].pn) rec.testKeyPn = list[0].pn; else delete rec.testKeyPn;
  return rec;
}

// What a job's test keys were, in records old and new
function jobTestKeyList(job) {
  if (Array.isArray(job.testKeys) && job.testKeys.length) return job.testKeys;
  return job.testKeysUsed > 0 ? [{ keyway: job.testKeyway || '', pn: job.testKeyPn || '', qty: job.testKeysUsed }] : [];
}

// Stock taken or given back when a job's keys go from `before` to `after`
function jobStockEffects(state, before, after) {
  const effects = { stock: [], testKeys: [] };
  const keyQty = list => {
    const m = new Map();
    for (const u of list || []) {
      const hit = findKey(state.snap, u.pn);
      const pn = hit ? String(hit.key.pn) : String(u.pn);
      m.set(pn, (m.get(pn) || 0) + (u.qty || 0));
    }
    return m;
  };
  const kb = keyQty(before.keysUsed), ka = keyQty(after.keysUsed);
  for (const pn of new Set([...kb.keys(), ...ka.keys()])) {
    const d = (ka.get(pn) || 0) - (kb.get(pn) || 0);
    if (d) effects.stock.push({ pn, delta: -d });
  }
  const testQtyOf = list => {
    const m = new Map();
    for (const t of list) {
      if (t.notOnFile) continue;
      const hit = resolveTestKey(state, { keyway: t.keyway, pn: t.pn });
      if (!hit) continue;
      const k = norm(hit.keyway) + '|' + pnKey(hit.pn);
      const prev = m.get(k);
      m.set(k, { ...hit, qty: (prev ? prev.qty : 0) + (t.qty || 0) });
    }
    return m;
  };
  const tb = testQtyOf(jobTestKeyList(before)), ta = testQtyOf(jobTestKeyList(after));
  for (const k of new Set([...tb.keys(), ...ta.keys()])) {
    const t = ta.get(k) || tb.get(k);
    const d = ((ta.get(k) || {}).qty || 0) - ((tb.get(k) || {}).qty || 0);
    if (d) effects.testKeys.push({ keyway: t.keyway, pn: t.pn, delta: -d });
  }
  return effects;
}

// The job fields given in a call, checked and in the app's terms. Only the
// fields that were given are returned.
function jobFields(state, a, warnings) {
  const f = {};
  if (a.date !== undefined) {
    const d = checkDate(a.date, 'date');
    if (d.error) return d;
    f.date = d.value;
  }
  if (a.vehicle !== undefined) {
    const v = a.vehicle || {};
    if (!String(v.make || '').trim() || !String(v.model || '').trim() || !v.year) return fail('vehicle needs year, make and model.');
    f.year = v.year;
    f.make = String(v.make).trim();
    f.model = String(v.model).trim();
  }
  if (a.jobType !== undefined) f.jobType = jobTypeName(a.jobType);
  if (a.keysUsed !== undefined) {
    const k = resolveKeysUsed(state, a.keysUsed);
    if (k.error) return k;
    f.keysUsed = k.value;
  }
  if (a.testKeys !== undefined) {
    const t = resolveTestKeys(state, a.testKeys, warnings);
    if (t.error) return t;
    f.testKeys = t.value;
  }
  if (a.equipment !== undefined) {
    f.equipment = (Array.isArray(a.equipment) ? a.equipment : [a.equipment]).map(s => String(s).trim()).filter(Boolean).join(', ');
  }
  if (a.amountCharged !== undefined) f.charge = Math.round(a.amountCharged * 100) / 100;
  if (a.otherCost !== undefined) f.otherCost = Math.round(a.otherCost * 100) / 100;
  for (const k of ['notes', 'customer', 'location']) if (a[k] !== undefined) f[k] = String(a[k]).trim();
  return { value: f };
}

const vehicleTitle = j => j.year ? j.year + ' ' + j.make + ' ' + j.model
  : [j.make, j.model, j.startYear ? j.startYear + (j.endYear && j.endYear !== j.startYear ? '-' + j.endYear : '') : ''].filter(Boolean).join(' ');

function jobView(j) {
  const out = {
    jobNumber: j.jobNumber, vehicle: vehicleTitle(j), date: j.date || (j.completedAt ? String(j.completedAt).slice(0, 10) : undefined),
    jobType: j.jobType || undefined, keysUsed: (j.keysUsed || []).map(u => ({ pn: u.pn, qty: u.qty })),
    testKeys: jobTestKeyList(j).map(t => ({ keyway: t.keyway, pn: t.pn || undefined, qty: t.qty })),
    equipment: j.equipment || undefined, amountCharged: j.charge || undefined,
    customer: j.customer || undefined, location: j.location || undefined, notes: j.notes || undefined
  };
  return clean(out);
}

// ---- The planners ------------------------------------------------------------
// Each returns { error } or { input, effects, warnings, job?, order? }. `input`
// is what the app carries out, already resolved to the app's part numbers.

function planUseKey(state, a) {
  const hit = findKey(state.snap, a.pn);
  if (!hit) return fail('No key with part number "' + a.pn + '". Check it with search_keys; nothing was changed.');
  const key = hit.key;
  const pn = String(key.pn);
  const qty = a.qty == null ? 1 : a.qty;
  const wantTest = a.testKey !== false;
  const warnings = [];
  if (hit.renamedFrom) warnings.push(hit.renamedFrom + ' was renamed to ' + pn + '; that is the key used.');
  let jobNumber = null;
  if (a.jobNumber != null && String(a.jobNumber).trim()) {
    const jn = checkJobNumber(a.jobNumber);
    if (jn.error) return jn;
    jobNumber = jn.value;
    if (!findJob(state, jobNumber)) warnings.push('There is no job ' + jobNumber + ' on file yet; the number is only noted with this use.');
  }
  const effects = { stock: [{ pn, delta: -qty }], testKeys: [] };
  let test = null;
  let takeTest = wantTest;
  if (wantTest) {
    if (!key.keyway) warnings.push(pn + ' has no keyway on file, so no test key was taken.');
    else {
      test = resolveTestKey(state, { keyway: key.keyway });
      if (test && test.pn && pnKey(test.pn) === pnKey(pn)) {
        // The key used is the keyway's test key itself (a plain blank such
        // as TR47): the key is all that was used, not one more blank
        warnings.push(pn + ' is itself the test key for the ' + test.keyway + ' keyway, so only the key was taken, not a second one as a test key.');
        test = null;
        takeTest = false;
      } else if (test) effects.testKeys.push({ keyway: test.keyway, pn: test.pn, delta: -1 });
      else warnings.push('No test key is on file for the ' + key.keyway + ' keyway, so none was taken. Add it in the app under Test Keys to track it.');
    }
  }
  return {
    // testKey false when none is to be taken: the app then takes none either
    input: clean({ pn, qty, testKey: takeTest, keyway: key.keyway || undefined, testKeyway: test ? test.keyway : undefined,
      testKeyPn: test ? test.pn : undefined, jobNumber: jobNumber || undefined, note: a.note ? String(a.note).trim() : undefined }),
    effects, warnings
  };
}

// True when a job field already holds this value (in the app's terms), so
// giving the same value again is not a change
function sameJobValue(job, k, v) {
  const list = (items, key) => JSON.stringify((items || []).map(key).filter(Boolean).sort());
  switch (k) {
    case 'date': return (job.date || String(job.completedAt || '').slice(0, 10)) === v;
    case 'year': return job.year != null ? Number(job.year) === v : (job.startYear === v && job.endYear === v);
    case 'charge': case 'otherCost': return Number(job[k] || 0) === v;
    case 'keysUsed': {
      const key = u => u.pn ? pnKey(u.pn) + '*' + (u.qty == null ? 1 : u.qty) : '';
      return list(job.keysUsed, key) === list(v, key);
    }
    case 'testKeys': {
      const key = t => norm(t.keyway) + '|' + pnKey(t.pn || '') + '*' + (t.qty == null ? 1 : t.qty);
      return list(jobTestKeyList(job), key) === list(v, key);
    }
    default: return String(job[k] == null ? '' : job[k]) === String(v);
  }
}

function planJobUpdate(state, tool, job, given, warnings) {
  // Only what differs from the job on file is changed (and listed as changed)
  const changes = {};
  for (const [k, v] of Object.entries(given)) if (!sameJobValue(job, k, v)) changes[k] = v;
  if (!Object.keys(changes).length) return fail('Job ' + job.jobNumber + ' already has these values. Nothing was changed.');
  const after = { ...job, ...changes };
  if (changes.testKeys) setLegacyTestFields(after);
  const effects = (changes.keysUsed || changes.testKeys) ? jobStockEffects(state, job, after) : { stock: [], testKeys: [] };
  return {
    input: clean({ mode: tool === 'add_job' ? 'update' : undefined, jobNumber: job.jobNumber, changes }),
    effects, warnings, job: { ...jobView(after), changed: Object.keys(changes) }
  };
}

function planAddJob(state, a, ctx) {
  const jn = checkJobNumber(a.jobNumber);
  if (jn.error) return jn;
  const warnings = [];
  const f = jobFields(state, a, warnings);
  if (f.error) return f;
  if (f.value.date !== jn.date) warnings.push('Job number ' + jn.value + ' reads as ' + jn.date + ' but the job date is ' + f.value.date + '.');
  const existing = findJob(state, jn.value);
  if (existing) {
    if (!a.update) {
      return fail('Job ' + jn.value + ' already exists (' + vehicleTitle(existing) + pendingNote(existing) +
        '). Nothing was changed. Pass update: true to change it, or use update_job.');
    }
    return planJobUpdate(state, 'add_job', existing, f.value, warnings);
  }
  const job = { id: 'agent_' + ctx.id, jobNumber: jn.value, keysUsed: [], testKeys: [], ...f.value };
  const plan = {
    input: clean({ mode: 'create', job }),
    effects: jobStockEffects(state, { keysUsed: [], testKeys: [] }, job),
    warnings, job: jobView(job)
  };
  return plan;
}

function planUpdateJob(state, a) {
  const jn = checkJobNumber(a.jobNumber);
  if (jn.error) return jn;
  const job = findJob(state, jn.value);
  if (!job) return fail('No job ' + jn.value + ' on file. Jobs made in the app before job numbers have none; give the job a number in the app, or use add_job.');
  const warnings = [];
  const f = jobFields(state, a, warnings);
  if (f.error) return f;
  if (!Object.keys(f.value).length) return fail('Name at least one field to change (date, vehicle, jobType, keysUsed, testKeys, equipment, amountCharged, otherCost, notes, customer, location).');
  return planJobUpdate(state, 'update_job', job, f.value, warnings);
}

const sameVendor = (a, b) => norm(a) === norm(b);
const sameInvoice = (a, b) => !!pnKey(a) && pnKey(a) === pnKey(b);

// The key a sales receipt line names: its part number (findKey), or a
// distributor's own SKU for it. A listing with versions (options) is matched
// only by a version's SKU, and only when that version is filed as a key of
// its own (option.key): the listing's SKU, or a version not filed, may be
// another version than the key it is listed under. { key, via } or null.
export function findOrderKey(snap, pn) {
  const hit = findKey(snap, pn);
  if (hit) return hit;
  const want = pnKey(pn);
  if (!want) return null;
  for (const k of snap.keys || []) {
    for (const p of k.prices || []) {
      if (p.sku && !(p.options || []).length && pnKey(p.sku) === want) return { key: k, via: p.vendor + ' SKU ' + p.sku };
      const opt = (p.options || []).find(o => o.sku && o.key && pnKey(o.sku) === want);
      if (opt) {
        const filed = findKey(snap, opt.key);
        if (filed) return { key: filed.key, via: p.vendor + ' SKU ' + opt.sku };
      }
    }
  }
  return null;
}

// Keys a receipt line that is not a key in the app may mean, for the agent
// to check with the user: the line's code as a cross-reference, OEM or Ilco
// number, an FCC ID, a distributor version not filed as its own key, or a
// part number that contains it
function orderKeyCandidates(snap, pn) {
  const want = pnKey(pn);
  const out = [];
  const add = (k, why) => {
    if (out.length < 5 && !out.some(c => c.pn === String(k.pn))) {
      out.push(clean({ pn: String(k.pn), brand: k.brand || undefined, keyType: k.keyType || undefined, fccIds: k.fccIds || undefined, why }));
    }
  };
  if (!want) return out;
  for (const k of snap.keys || []) {
    const ref = (k.crossRefs || []).find(r => pnKey(r.pn) === want);
    if (ref) add(k, (ref.brand ? ref.brand + ' ' : '') + 'cross-reference ' + ref.pn);
    else if (k.ilco && pnKey(k.ilco) === want) add(k, 'Ilco number ' + k.ilco);
    else if ((k.oem || []).some(o => pnKey(o) === want)) add(k, 'OEM number');
  }
  for (const k of snap.keys || []) {
    for (const p of k.prices || []) {
      const opt = (p.options || []).find(o => o.sku && !o.key && pnKey(o.sku) === want);
      if (opt) add(k, p.vendor + ' lists ' + opt.sku + (opt.label ? ' ("' + opt.label + '")' : '') + ' as a version of this key that is not a key of its own in the app');
    }
  }
  for (const k of snap.keys || []) if ((k.fccIds || []).some(f => pnKey(f) === want)) add(k, 'FCC ID ' + pn);
  if (want.length >= 5) {
    for (const k of snap.keys || []) {
      const kp = pnKey(k.pn);
      if (kp.length >= 5 && kp !== want && (kp.includes(want) || want.includes(kp))) add(k, 'similar part number');
    }
  }
  return out;
}

function orderView(o) {
  return clean({
    purchaseId: o.id, date: o.date, vendor: o.vendor, invoice: o.invoice, status: o.status,
    lines: o.lines.map(l => ({ pn: l.pn, qty: l.qty, priceEach: l.priceEach == null ? undefined : l.priceEach, received: l.qtyReceived || 0 })),
    packagesReceived: o.packages && o.packages.length ? o.packages.length : undefined,
    total: Math.round(o.lines.reduce((n, l) => n + (l.priceEach || 0) * l.qty, 0) * 100) / 100
  });
}

function planAddPurchase(state, a, ctx) {
  const d = checkDate(a.date, 'date');
  if (d.error) return d;
  const vendorIn = String(a.vendor || '').trim();
  const invoice = String(a.invoice || '').trim();
  if (!vendorIn || !invoice) return fail('add_purchase needs the vendor and the invoice (or order) number.');
  // The vendor as the app spells it, when it is one on file
  const vendor = (state.snap.vendors || []).find(v => sameVendor(v, vendorIn)) || vendorIn;
  const order = state.orders.find(o => o.status !== 'cancelled' && sameVendor(o.vendor, vendor) && sameInvoice(o.invoice, invoice));
  if (order) return fail(vendor + ' invoice ' + invoice + ' is already on file as purchase ' + order.id + ' (' + order.status + '). Nothing was added.');
  const bought = (state.snap.purchases || []).find(p => sameVendor(p.vendor, vendor) && sameInvoice(p.invoice, invoice));
  if (bought) return fail(vendor + ' invoice ' + invoice + ' is already in the purchase history (received ' + bought.date + '). Nothing was added.');
  // Every line must be a key already in the app. All the ones that are not
  // are named at once, with the keys they may be, so the agent can sort them
  // out with the user in one go.
  const lines = [];
  const notFound = [];
  const warnings = [];
  for (const l of a.lines || []) {
    const hit = findOrderKey(state.snap, l.pn);
    if (!hit) { notFound.push({ pn: String(l.pn), candidates: orderKeyCandidates(state.snap, l.pn) }); continue; }
    const pn = String(hit.key.pn);
    if (lines.some(x => x.pn === pn)) return fail(pn + ' is listed twice' + (hit.via || hit.renamedFrom ? ' (' + l.pn + ' is ' + pn + ' in the app)' : '') + '; put it on one line. Nothing was added.');
    if (hit.via) warnings.push(hit.via + ' is ' + pn + ' in the app; it was ordered as ' + pn + '.');
    else if (hit.renamedFrom) warnings.push(hit.renamedFrom + ' was renamed to ' + pn + '; it was ordered as ' + pn + '.');
    lines.push(clean({ pn, qty: l.qty, priceEach: l.priceEach == null ? undefined : Math.round(l.priceEach * 100) / 100, qtyReceived: 0 }));
  }
  if (notFound.length) {
    const named = notFound.map(n => '"' + n.pn + '"' + (n.candidates.length ? ' (may be ' + n.candidates.map(c => c.pn).join(' or ') + ')' : '')).join(', ');
    return {
      error: (notFound.length === 1 ? 'No key in the app for ' : 'No key in the app for ' + notFound.length + ' lines: ') + named +
        '. Every line must be a key already in Lock & Scroll. Check each with search_keys or get_key, ask the user which key it is ' +
        '(they can add a missing key in the app: Inventory, Receive delivery, New key), then call again with the app\'s part numbers. ' +
        'Leave out lines that are not keys (shipping, tax, tools, batteries). Nothing was added.',
      notFound
    };
  }
  if (!lines.length) return fail('A purchase needs at least one line.');
  const o = clean({
    id: 'PO-' + ctx.id.slice(2, 12).toUpperCase(), date: d.value, vendor, invoice, lines,
    notes: a.notes ? String(a.notes).trim() : undefined, status: 'on order'
  });
  return { input: { order: o }, effects: { stock: [], testKeys: [] }, warnings, order: orderView(o) };
}

function planReceivePurchase(state, a) {
  if (!a.purchaseId && !a.invoice) return fail('Say which purchase: its invoice number or its purchaseId.');
  let found = state.orders.filter(o => a.purchaseId ? pnKey(o.id) === pnKey(a.purchaseId) : sameInvoice(o.invoice, a.invoice));
  if (a.vendor) found = found.filter(o => sameVendor(o.vendor, a.vendor));
  const what = a.purchaseId ? 'purchase ' + a.purchaseId : 'invoice ' + a.invoice;
  if (!found.length) {
    const bought = a.invoice && (state.snap.purchases || []).find(p => sameInvoice(p.invoice, a.invoice));
    return fail(bought
      ? 'Invoice ' + a.invoice + ' was recorded as received in the app on ' + bought.date + ', not added as an order, so nothing is on order to receive. Nothing was changed.'
      : 'Nothing is on order under ' + what + '. Add the order with add_purchase first; nothing was changed.');
  }
  const open = found.filter(o => o.status !== 'cancelled');
  if (open.length > 1) return fail('More than one purchase is on order under ' + what + ' (' + open.map(o => o.vendor + ' ' + o.id).join(', ') + '). Give the vendor or the purchaseId.');
  const o = open[0];
  if (!o) return fail(what + ' was cancelled in the app. Nothing was received.');
  if (o.status === 'received') return fail(o.vendor + ' ' + what + ' (' + o.id + ') was already received in full. Nothing was changed.');
  let date = null;
  if (a.date) {
    const d = checkDate(a.date, 'date');
    if (d.error) return d;
    date = d.value;
  }
  const warnings = [];
  const got = new Map();
  for (const r of a.lines || []) {
    const hit = findOrderKey(state.snap, r.pn);
    const line = o.lines.find(l => pnKey(l.pn) === pnKey(r.pn) || (hit && pnKey(l.pn) === pnKey(hit.key.pn)));
    if (!line) {
      return fail(r.pn + ' is not on ' + o.vendor + ' ' + o.id + ' (it has ' + o.lines.map(l => l.pn).join(', ') + '). Nothing was received.');
    }
    got.set(line.pn, (got.get(line.pn) || 0) + r.qtyReceived);
  }
  if (!got.size) return fail('List what arrived: lines [{pn, qtyReceived}].');
  const effects = { stock: [], testKeys: [] };
  const after = { ...o, lines: o.lines.map(l => ({ ...l })) };
  for (const [pn, qty] of got) {
    const line = after.lines.find(l => l.pn === pn);
    const due = line.qty - (line.qtyReceived || 0);
    if (qty > due) warnings.push(pn + ': ' + qty + ' received but only ' + Math.max(0, due) + ' still due (' + line.qty + ' ordered). All ' + qty + ' are added to stock.');
    line.qtyReceived = (line.qtyReceived || 0) + qty;
    effects.stock.push({ pn, delta: qty });
  }
  after.status = orderStatus(after);
  const view = orderView(after);
  view.receivedNow = [...got].map(([pn, qty]) => ({ pn, qty }));
  view.packagesReceived = (o.packages || []).length + 1;   // this one included
  view.stillDue = after.lines.filter(l => l.qty > (l.qtyReceived || 0)).map(l => ({ pn: l.pn, qty: l.qty - (l.qtyReceived || 0) }));
  return {
    input: clean({ orderId: o.id, invoice: o.invoice, vendor: o.vendor, date: date || undefined, lines: [...got].map(([pn, qty]) => ({ pn, qty })) }),
    effects, warnings, order: view
  };
}

const PLANNERS = {
  use_key: planUseKey,
  add_job: planAddJob,
  update_job: planUpdateJob,
  add_purchase: planAddPurchase,
  receive_purchase: planReceivePurchase
};

export function planWrite(state, tool, args, ctx) {
  const plan = PLANNERS[tool](state, args, ctx);
  if (plan.error) return plan;
  const warnings = plan.warnings || [];
  const counts = summarize(state, plan.effects, warnings);
  return { ...plan, warnings, ...counts };
}

// ---- Carrying out a write call -----------------------------------------------

const NEXT = 'Queued. Lock & Scroll applies it with its own code the next time the app is open and signed in ' +
  '(an open app picks it up within seconds), then syncs it to every device. The read tools show it about 20 seconds after that; ' +
  'list_writes shows it at once, and what really changed once it is applied.';

function answerFor(plan) {
  return clean({
    stock: plan.stock.length ? plan.stock : undefined,
    testKeys: plan.testKeys.length ? plan.testKeys : undefined,
    job: plan.job, order: plan.order,
    warnings: plan.warnings.length ? plan.warnings : undefined
  });
}

export function describeWrite(w) {
  const r = w.result || {};
  return clean({
    requestId: w.requestId || undefined, writeId: w.id, tool: w.tool, status: w.status, agent: w.agent,
    queuedAt: w.createdAt, appliedAt: r.at, error: r.error,
    input: w.args,
    planned: { stock: w.preview && w.preview.stock, testKeys: w.preview && w.preview.testKeys, job: w.preview && w.preview.job, order: w.preview && w.preview.order },
    actual: w.status === 'applied' ? { stock: r.stock, testKeys: r.testKeys, job: r.job, order: r.order } : undefined,
    warnings: (r.warnings && r.warnings.length ? r.warnings : w.warnings) || undefined
  });
}

// One write call: answer a repeat with the first answer, plan, and unless it
// is a dry run queue the plan for the app. `store` reads and writes this
// user's requests (see store.js); everything else is the snapshot.
export async function runWrite({ tool, args, snap, meta, access, store, now = new Date() }) {
  if (!access.canWrite) return { error: 'This access link is read only. Make a Read + write link in Lock & Scroll: Settings, AI Agents.' };
  const { requestId: rawId, dryRun, ...rest } = args;
  const requestId = rawId != null && String(rawId).trim() ? String(rawId).trim() : null;
  const argsHash = sha(stable(rest)).slice(0, 32);
  const id = writeDocId(requestId || randomUUID());

  const repeat = prior => {
    if (prior.tool !== tool || prior.argsHash !== argsHash) {
      return { error: 'requestId "' + requestId + '" was already used for a different write (' + prior.tool + ', ' + prior.createdAt + '). Nothing was changed. Use a new requestId for a new write.' };
    }
    return {
      ...describeWrite({ id, ...prior }),
      repeat: true,
      note: 'This requestId was already used, so nothing new was queued. This is the first call\'s write; status says where it is.'
    };
  };
  if (requestId && !dryRun) {
    const prior = await store.get(id);
    if (prior) return repeat(prior);
  }

  const writes = await store.listRecent();
  const state = buildState(snap, pendingWrites(writes, snap));
  const plan = planWrite(state, tool, rest, { id, now });
  const base = { tool, requestId: requestId || undefined, dataAsOf: meta.builtAt };
  if (plan.error) {
    console.log('Agent write refused:', JSON.stringify({ tool, agent: access.name, error: plan.error }));
    return clean({ ...base, error: plan.error, notFound: plan.notFound });
  }
  const answer = { ...base, ...answerFor(plan) };
  if (dryRun) return { status: 'dry run: nothing was changed or queued', ...answer };

  const doc = clean({
    kind: 'write', tool, requestId, args: rest, argsHash,
    input: plan.input, effects: plan.effects,
    preview: { stock: plan.stock, testKeys: plan.testKeys, job: plan.job, order: plan.order },
    // The link it came through (agentTokens/<hash>): the app turns the
    // write down if that link has been revoked by the time it applies it
    warnings: plan.warnings, agent: access.name, link: access.hash, status: 'queued',
    createdAt: now.toISOString(), snapshotAt: meta.builtAt || null
  });
  if (!(await store.create(id, doc))) {
    // Another call with the same requestId got there first
    const prior = await store.get(id);
    return prior ? repeat(prior) : { ...base, error: 'Could not queue the write. Try again.' };
  }
  console.log('Agent write queued:', JSON.stringify({ tool, writeId: id, agent: access.name }));
  return { status: 'queued', writeId: id, ...answer, next: NEXT };
}
