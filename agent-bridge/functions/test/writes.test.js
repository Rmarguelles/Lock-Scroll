// The write tools, end to end: a real MCP client against the bridge with
// Firestore faked in memory. Each test gets its own user, so the writes one
// test queues are not waiting in front of the next. Run: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { makeHandler } from '../lib/http.js';
import { hashToken } from '../lib/store.js';
import { buildState, pendingWrites, planWrite, writeDocId } from '../lib/writes.js';
import { fakeFirestore } from './fake-firestore.js';

const F150 = [{ make: 'Ford', model: 'F-150', startYear: 2018, endYear: 2023 }];
const SNAP = {
  schema: 1, app: 'v305', owner: 'me@example.com',
  keys: [
    { pn: '8701', keyType: 'Proximity', keyway: 'Y159', stock: 3, vehicles: [{ make: 'Jeep', model: 'Wagoneer', startYear: 2022, endYear: 2023 }] },
    { pn: 'YCKG#0011', keyType: 'Proximity', keyway: 'HU101', stock: 1, otherPns: ['YCKG#F-11'], vehicles: F150 },
    { pn: '5925', keyType: 'Transponder', keyway: 'H75', stock: 0, vehicles: [{ make: 'Chevrolet', model: 'Silverado 1500', startYear: 2007, endYear: 2013 }] },
    { pn: 'RK-REMOTE', keyType: 'Remote', stock: 4, vehicles: F150 },
    // HU101 test key blanks are counted under their own part number
    { pn: 'HU101-TEST', keyType: 'Test key', keyway: 'HU101', stock: 2 }
  ],
  renamedPns: { 'OLD-8701': '8701' },
  testKeys: [{ keyway: 'HU101', qty: 2, pn: 'HU101-TEST' }, { keyway: 'Y159', qty: 5 }],
  jobs: [
    { id: 'j1', jobNumber: '261201-01', completedAt: '2026-12-01T18:00:00Z', year: 2019, make: 'Ford', model: 'F-150', jobType: 'All Keys Lost',
      keysUsed: [{ pn: 'YCKG#0011', qty: 1 }], testKeys: [{ keyway: 'HU101', pn: 'HU101-TEST', qty: 1 }], charge: 300 },
    { id: 'j0', completedAt: '2026-11-20T18:00:00Z', make: 'Jeep', model: 'Wagoneer', startYear: 2022, endYear: 2023, keysUsed: [] }
  ],
  purchases: [{ id: 'p1', date: '2026-11-18', vendor: 'Keyless Ride', pn: '8701', qty: 2, priceEach: 84, total: 168, invoice: 'KR-500' }],
  orders: [],
  vendors: ['Keyless Ride', 'Your Car Key Guys'],
  agentApplied: []
};

let server, base, db, users = 0;
before(async () => {
  db = fakeFirestore({});
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use(makeHandler(() => db));
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
  base = 'http://127.0.0.1:' + server.address().port;
});
after(() => server && server.close());

// A fresh user with the snapshot published, and an MCP client on their link
async function user({ canWrite = true, snap = SNAP } = {}) {
  const n = ++users;
  const uid = 'w' + n;
  const token = 'lsa_' + String(n).padStart(43, 'x');
  db.docs.set('agentTokens/' + hashToken(token), { uid, name: 'Grok', canWrite, createdAt: '2026-12-01T00:00:00Z' });
  db.docs.set('users/' + uid + '/agent/view', { parts: 1, builtAt: '2026-12-04T10:00:00.000Z', schema: 1, json: JSON.stringify(snap) });
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp/' + token)));
  const call = async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  const writes = () => [...db.docs.entries()].filter(([p]) => p.startsWith('users/' + uid + '/agent/w_')).map(([p, d]) => ({ ...d, id: p.split('/').pop() }));
  return { uid, client, call, writes };
}

const row = (rows, pn) => rows.find(r => r.pn === pn);

test('a read-only link has no write tools; a write link has all five and says so', async () => {
  const ro = await user({ canWrite: false });
  const roTools = (await ro.client.listTools()).tools.map(t => t.name);
  assert.ok(!roTools.includes('use_key') && !roTools.includes('list_writes'));
  const roInfo = await ro.call('snapshot_info');
  assert.deepEqual(roInfo.writeTools, []);
  assert.match(roInfo.writeNote, /read only/);
  assert.doesNotMatch(ro.client.getInstructions(), /requestId/);

  const rw = await user();
  const tools = (await rw.client.listTools()).tools;
  for (const name of ['use_key', 'add_job', 'update_job', 'add_purchase', 'receive_purchase', 'list_writes']) {
    assert.ok(tools.some(t => t.name === name), name + ' listed');
  }
  assert.equal(tools.find(t => t.name === 'use_key').annotations.readOnlyHint, false);
  assert.equal(tools.find(t => t.name === 'list_writes').annotations.readOnlyHint, true);
  assert.match(rw.client.getInstructions(), /requestId/);
  const info = await rw.call('snapshot_info');
  assert.equal(info.access, 'read + write');
  assert.deepEqual(info.writeTools, ['use_key', 'add_job', 'update_job', 'add_purchase', 'receive_purchase']);
  assert.equal(info.writesWaiting, 0);
  await ro.client.close();
  await rw.client.close();
});

test('use_key: takes the key and one test key for its keyway, before and after for both', async () => {
  const u = await user();
  const r = await u.call('use_key', { pn: 'yckg 0011', requestId: 'r1' });
  assert.equal(r.status, 'queued');
  assert.deepEqual(row(r.stock, 'YCKG#0011'), { pn: 'YCKG#0011', before: 1, after: 0, change: -1, flag: 'zero' });
  // The test key comes off its own part number, never off the key's stock
  assert.deepEqual(r.testKeys, [{ keyway: 'HU101', pn: 'HU101-TEST', before: 2, after: 1, change: -1 }]);
  assert.ok(r.warnings.some(w => /YCKG#0011 is now at 0/.test(w)));
  const [w] = u.writes();
  assert.equal(w.status, 'queued');
  assert.equal(w.tool, 'use_key');
  assert.equal(w.agent, 'Grok');
  assert.match(w.link, /^[0-9a-f]{64}$/);
  assert.deepEqual(w.input, { pn: 'YCKG#0011', qty: 1, testKey: true, keyway: 'HU101', testKeyway: 'HU101', testKeyPn: 'HU101-TEST' });
  assert.equal(w.id, writeDocId('r1'));
  // The next write sees the first one although the app has not applied it
  const again = await u.call('use_key', { pn: 'YCKG#F-11', requestId: 'r2' });
  assert.deepEqual(row(again.stock, 'YCKG#0011'), { pn: 'YCKG#0011', before: 0, after: -1, change: -1, flag: 'negative' });
  assert.equal(again.testKeys[0].before, 1);
  assert.equal((await u.call('snapshot_info')).writesWaiting, 2);
  await u.client.close();
});

test('use_key: a key that is its own keyway\'s test key is taken once, not twice', async () => {
  const u = await user();
  // HU101-TEST is the HU101 keyway's test key; using it as the key takes one
  const r = await u.call('use_key', { pn: 'HU101-TEST' });
  assert.equal(r.status, 'queued');
  assert.deepEqual(r.stock, [{ pn: 'HU101-TEST', before: 2, after: 1, change: -1 }]);
  assert.equal(r.testKeys, undefined);
  assert.ok(r.warnings.some(w => /itself the test key for the HU101 keyway/.test(w)));
  const [w] = u.writes();
  assert.equal(w.input.testKey, false);   // so the app takes no test key either
  assert.deepEqual(w.effects, { stock: [{ pn: 'HU101-TEST', delta: -1 }], testKeys: [] });
  await u.client.close();
});

test('use_key: going negative is allowed and flagged, never refused', async () => {
  const u = await user();
  const r = await u.call('use_key', { pn: '8701', qty: 5, testKey: false });
  assert.equal(r.status, 'queued');
  assert.deepEqual(r.stock, [{ pn: '8701', before: 3, after: -2, change: -5, flag: 'negative' }]);
  assert.equal(r.testKeys, undefined);
  assert.ok(r.warnings.some(w => /8701 goes to -2/.test(w) && /Recount/.test(w)));
  await u.client.close();
});

test('use_key: a keyway counted by keyway, a key with no test key on file, a renamed part number', async () => {
  const u = await user();
  const byKeyway = await u.call('use_key', { pn: 'OLD-8701' });
  assert.equal(byKeyway.stock[0].pn, '8701');
  assert.deepEqual(byKeyway.testKeys, [{ keyway: 'Y159', pn: null, before: 5, after: 4, change: -1 }]);
  assert.ok(byKeyway.warnings.some(w => /OLD-8701 was renamed to 8701/.test(w)));
  const noTest = await u.call('use_key', { pn: '5925' });
  assert.equal(noTest.status, 'queued');
  assert.ok(noTest.warnings.some(w => /No test key is on file for the H75 keyway/.test(w)));
  const noKeyway = await u.call('use_key', { pn: 'RK-REMOTE' });
  assert.ok(noKeyway.warnings.some(w => /no keyway on file/.test(w)));
  const unknown = await u.call('use_key', { pn: 'NOPE-1' });
  assert.match(unknown.error, /No key with part number "NOPE-1"/);
  const badJob = await u.call('use_key', { pn: '8701', jobNumber: '2612-1' });
  assert.match(badJob.error, /YYMMDD-NN/);
  assert.equal(u.writes().length, 3);
  await u.client.close();
});

test('dryRun answers with the plan and changes nothing', async () => {
  const u = await user();
  const r = await u.call('use_key', { pn: '8701', qty: 2, dryRun: true, requestId: 'dry-1' });
  assert.match(r.status, /dry run/);
  assert.deepEqual(row(r.stock, '8701'), { pn: '8701', before: 3, after: 1, change: -2 });
  for (const [tool, args] of [
    ['add_job', { jobNumber: '261204-01', date: '2026-12-04', vehicle: { year: 2019, make: 'Ford', model: 'F-150' }, jobType: 'AKL', keysUsed: [{ pn: 'YCKG#0011' }] }],
    ['add_purchase', { date: '2026-12-04', vendor: 'Keyless Ride', invoice: 'KR-900', lines: [{ pn: '8701', qty: 2, priceEach: 80 }] }]
  ]) {
    assert.match((await u.call(tool, { ...args, dryRun: true })).status, /dry run/);
  }
  assert.equal(u.writes().length, 0);
  // A dry run does not use up its requestId
  assert.equal((await u.call('use_key', { pn: '8701', qty: 2, requestId: 'dry-1' })).status, 'queued');
  await u.client.close();
});

test('a repeated requestId is answered from the first call and queued once', async () => {
  const u = await user();
  const args = { pn: '8701', qty: 1, requestId: 'same-1' };
  const first = await u.call('use_key', args);
  const second = await u.call('use_key', args);
  assert.equal(first.status, 'queued');
  assert.equal(second.repeat, true);
  assert.equal(second.status, 'queued');
  assert.equal(second.writeId, first.writeId);
  assert.deepEqual(second.planned.stock, first.stock);
  assert.equal(u.writes().length, 1);
  const other = await u.call('use_key', { pn: '8701', qty: 2, requestId: 'same-1' });
  assert.match(other.error, /already used for a different write/);
  assert.equal(u.writes().length, 1);
  await u.client.close();
});

test('add_job: keys and test keys come off with the job; a duplicate job number is refused', async () => {
  const u = await user();
  const job = {
    jobNumber: '261204-01', date: '2026-12-04', vehicle: { year: 2020, make: 'Ford', model: 'F-150' }, jobType: 'akl',
    keysUsed: [{ pn: 'YCKG#0011', qty: 1 }, { pn: 'rk-remote', qty: 2 }], testKeys: ['HU101'],
    equipment: ['Autel IM608', 'FDRS'], amountCharged: 325, notes: 'Customer lost both keys'
  };
  const r = await u.call('add_job', { ...job, requestId: 'job-1' });
  assert.equal(r.status, 'queued');
  assert.deepEqual(r.stock.map(s => [s.pn, s.before, s.after]), [['YCKG#0011', 1, 0], ['RK-REMOTE', 4, 2]]);
  assert.deepEqual(r.testKeys.map(t => [t.pn, t.before, t.after]), [['HU101-TEST', 2, 1]]);
  assert.equal(r.job.jobType, 'All Keys Lost');
  assert.equal(r.job.equipment, 'Autel IM608, FDRS');
  assert.equal(r.job.vehicle, '2020 Ford F-150');
  const [w] = u.writes();
  assert.equal(w.input.mode, 'create');
  assert.equal(w.input.job.id, 'agent_' + w.id);
  assert.deepEqual(w.input.job.keysUsed, [{ pn: 'YCKG#0011', qty: 1 }, { pn: 'RK-REMOTE', qty: 2 }]);
  assert.equal(w.input.job.charge, 325);

  // Duplicate: queued above, and one already in the snapshot
  const dupQueued = await u.call('add_job', { ...job, requestId: 'job-2' });
  assert.match(dupQueued.error, /Job 261204-01 already exists .*queued by an agent; the app has not carried it out yet.*update: true/);
  const dupSnap = await u.call('add_job', { ...job, jobNumber: '261201-01', date: '2026-12-01', requestId: 'job-3' });
  assert.match(dupSnap.error, /Job 261201-01 already exists/);
  assert.equal(u.writes().length, 1);

  // A bad job number, an unknown key: refused whole, nothing queued
  assert.match((await u.call('add_job', { ...job, jobNumber: '2026-12-04-1' })).error, /YYMMDD-NN/);
  assert.match((await u.call('add_job', { ...job, jobNumber: '261304-01' })).error, /real date/);
  const unknown = await u.call('add_job', { ...job, jobNumber: '261204-02', keysUsed: [{ pn: 'YCKG#0011' }, { pn: 'NOPE' }] });
  assert.match(unknown.error, /No key with part number "NOPE"/);
  assert.equal(u.writes().length, 1);

  // A date that does not match the number is allowed, with a warning
  const off = await u.call('add_job', { ...job, jobNumber: '261204-03', date: '2026-12-03', keysUsed: [], testKeys: [] });
  assert.ok(off.warnings.some(x => /reads as 2026-12-04 but the job date is 2026-12-03/.test(x)));
  await u.client.close();
});

test('add_job with update: true changes the job on file, stock follows the difference', async () => {
  const u = await user();
  const r = await u.call('add_job', {
    jobNumber: '261201-01', date: '2026-12-01', vehicle: { year: 2019, make: 'Ford', model: 'F-150' }, jobType: 'All Keys Lost',
    keysUsed: [{ pn: 'YCKG#0011', qty: 2 }], amountCharged: 350, update: true
  });
  assert.equal(r.status, 'queued');
  // One key on the job already; one more comes off
  assert.deepEqual(r.stock, [{ pn: 'YCKG#0011', before: 1, after: 0, change: -1, flag: 'zero' }]);
  // The date, vehicle and job type are what the job already has: not changes
  assert.deepEqual(r.job.changed.sort(), ['charge', 'keysUsed']);
  assert.deepEqual(Object.keys(u.writes()[0].input.changes).sort(), ['charge', 'keysUsed']);
  assert.equal(u.writes()[0].input.mode, 'update');
  await u.client.close();
});

test('update_job: changes only what is given; fewer keys go back to stock', async () => {
  const u = await user();
  const notes = await u.call('update_job', { jobNumber: '261201-01', notes: 'Spare cut too', amountCharged: 320 });
  assert.equal(notes.status, 'queued');
  assert.equal(notes.stock, undefined);
  assert.deepEqual(notes.job.changed.sort(), ['charge', 'notes']);
  assert.equal(notes.job.amountCharged, 320);
  // The key and the test key were not used after all
  const back = await u.call('update_job', { jobNumber: '261201-01', keysUsed: [], testKeys: [] });
  assert.deepEqual(back.stock, [{ pn: 'YCKG#0011', before: 1, after: 2, change: 1 }]);
  assert.deepEqual(back.testKeys.map(t => [t.pn, t.before, t.after]), [['HU101-TEST', 2, 3]]);
  // The queued notes change shows in the next plan of the same job
  assert.equal(back.job.notes, 'Spare cut too');
  assert.match((await u.call('update_job', { jobNumber: '261299-01' })).error, /real date/);
  assert.match((await u.call('update_job', { jobNumber: '261202-01', notes: 'x' })).error, /No job 261202-01/);
  assert.match((await u.call('update_job', { jobNumber: '261201-01' })).error, /at least one field/);
  // A job queued by add_job can be updated before the app applies it
  await u.call('add_job', { jobNumber: '261204-01', date: '2026-12-04', vehicle: { year: 2020, make: 'Jeep', model: 'Wagoneer' }, jobType: 'Add Key', keysUsed: [{ pn: '8701' }] });
  const more = await u.call('update_job', { jobNumber: '261204-01', keysUsed: [{ pn: '8701', qty: 3 }] });
  assert.deepEqual(more.stock, [{ pn: '8701', before: 2, after: 0, change: -2, flag: 'zero' }]);
  await u.client.close();
});

test('add_purchase: on order, no stock change; the same vendor and invoice is refused', async () => {
  const u = await user();
  const r = await u.call('add_purchase', {
    date: '2026-12-04', vendor: 'keyless ride', invoice: 'KR-901',
    lines: [{ pn: '8701', qty: 4, priceEach: 79.5 }, { pn: 'YCKG#F-11', qty: 2, priceEach: 50 }], requestId: 'po-1'
  });
  assert.equal(r.status, 'queued');
  assert.equal(r.stock, undefined);
  assert.equal(r.order.vendor, 'Keyless Ride');      // the app's spelling
  assert.equal(r.order.status, 'on order');
  assert.equal(r.order.total, 418);
  assert.deepEqual(r.order.lines.map(l => [l.pn, l.qty, l.received]), [['8701', 4, 0], ['YCKG#0011', 2, 0]]);
  assert.match(r.order.purchaseId, /^PO-[0-9A-F]{10}$/);

  const again = await u.call('add_purchase', { date: '2026-12-05', vendor: 'Keyless Ride', invoice: 'kr 901', lines: [{ pn: '8701', qty: 1 }] });
  assert.match(again.error, /invoice kr 901 is already on file as purchase PO-/);
  const received = await u.call('add_purchase', { date: '2026-12-05', vendor: 'Keyless Ride', invoice: 'KR-500', lines: [{ pn: '8701', qty: 1 }] });
  assert.match(received.error, /already in the purchase history \(received 2026-11-18\)/);
  // Another vendor may use the same number
  assert.equal((await u.call('add_purchase', { date: '2026-12-05', vendor: 'Your Car Key Guys', invoice: 'KR-901', lines: [{ pn: '5925', qty: 1 }] })).status, 'queued');
  assert.match((await u.call('add_purchase', { date: '2026-12-05', vendor: 'X', invoice: 'Z-1', lines: [{ pn: 'NOPE', qty: 1 }] })).error, /No key in the app for "NOPE"\. Every line must be a key already in Lock & Scroll/);
  assert.match((await u.call('add_purchase', { date: '12/05/2026', vendor: 'X', invoice: 'Z-1', lines: [{ pn: '8701', qty: 1 }] })).error, /date must be a date like/);
  assert.equal(u.writes().length, 2);
  await u.client.close();
});

test('receive_purchase: partial deliveries, then the rest, then nothing more', async () => {
  const u = await user();
  const po = await u.call('add_purchase', { date: '2026-12-01', vendor: 'Keyless Ride', invoice: 'KR-902', lines: [{ pn: '8701', qty: 4, priceEach: 80 }, { pn: '5925', qty: 2 }] });

  const part = await u.call('receive_purchase', { invoice: 'KR-902', lines: [{ pn: '8701', qtyReceived: 3 }], requestId: 'rcv-1' });
  assert.equal(part.status, 'queued');
  assert.deepEqual(part.stock, [{ pn: '8701', before: 3, after: 6, change: 3 }]);
  assert.equal(part.order.status, 'partial');
  assert.deepEqual(part.order.stillDue, [{ pn: '8701', qty: 1 }, { pn: '5925', qty: 2 }]);
  const w = u.writes().find(x => x.tool === 'receive_purchase');
  assert.deepEqual(w.input, { orderId: po.order.purchaseId, invoice: 'KR-902', vendor: 'Keyless Ride', lines: [{ pn: '8701', qty: 3 }] });

  // Not on the order: refused whole
  const stray = await u.call('receive_purchase', { invoice: 'KR-902', lines: [{ pn: '5925', qtyReceived: 2 }, { pn: 'RK-REMOTE', qtyReceived: 1 }] });
  assert.match(stray.error, /RK-REMOTE is not on Keyless Ride PO-.*Nothing was received/);

  // The rest, one extra 8701 over what was due: added and flagged
  const rest = await u.call('receive_purchase', { purchaseId: po.order.purchaseId, date: '2026-12-06', lines: [{ pn: '8701', qtyReceived: 2 }, { pn: '5925', qtyReceived: 2 }] });
  assert.equal(rest.order.status, 'received');
  assert.deepEqual(rest.stock.map(s => [s.pn, s.before, s.after]), [['8701', 6, 8], ['5925', 0, 2]]);
  assert.ok(rest.warnings.some(x => /8701: 2 received but only 1 still due/.test(x)));

  assert.match((await u.call('receive_purchase', { invoice: 'KR-902', lines: [{ pn: '8701', qtyReceived: 1 }] })).error, /already received in full/);
  assert.match((await u.call('receive_purchase', { invoice: 'KR-500', lines: [{ pn: '8701', qtyReceived: 1 }] })).error, /recorded as received in the app on 2026-11-18/);
  assert.match((await u.call('receive_purchase', { invoice: 'NOPE-9', lines: [{ pn: '8701', qtyReceived: 1 }] })).error, /Nothing is on order under invoice NOPE-9/);
  assert.match((await u.call('receive_purchase', { lines: [{ pn: '8701', qtyReceived: 1 }] })).error, /invoice number or its purchaseId/);
  await u.client.close();
});

// A receipt names keys by distributor SKU, cross-reference, FCC ID...
const RECEIPT_SNAP = {
  ...SNAP,
  keys: [
    ...SNAP.keys,
    { pn: '164-R8067', brand: 'Strattec', keyType: 'Proximity', fccIds: ['KR5V2X'], stock: 0,
      crossRefs: [{ pn: 'PRX-NIS-4B1', brand: 'Ilco' }],
      prices: [{ vendor: 'Keyless Ride', sku: 'KR-NIS-4B', priceA: 60 }] },
    { pn: 'GM-OEM-5B', brand: 'OEM', keyType: 'Proximity', fccIds: ['HYQ2EB'], stock: 0 },
    { pn: 'GM-AM-5B', brand: 'New Aftermarket', keyType: 'Proximity', fccIds: ['HYQ2EB'], stock: 0,
      prices: [{ vendor: 'Your Car Key Guys', sku: 'YCKG-GM5', options: [
        { label: 'OEM Board OEM Shell', sku: 'YCKG-GM5-OEM', price: 120, key: 'GM-OEM-5B' },
        { label: 'OEM Recased (No Logo)', sku: 'YCKG-GM5-RC', price: 80 },
        { label: 'New Aftermarket', sku: 'YCKG-GM5-AM', price: 40, key: 'GM-AM-5B' }
      ] }] }
  ]
};

test('add_purchase from a receipt: distributor SKUs are the keys they are filed as, with a note', async () => {
  const u = await user({ snap: RECEIPT_SNAP });
  const r = await u.call('add_purchase', {
    date: '2026-12-18', vendor: 'Your Car Key Guys', invoice: 'SO-55120',
    lines: [{ pn: 'kr-nis-4b', qty: 3, priceEach: 58 }, { pn: 'YCKG-GM5-OEM', qty: 1, priceEach: 120 }, { pn: 'old 8701', qty: 2 }]
  });
  assert.equal(r.status, 'queued');
  assert.deepEqual(r.order.lines.map(l => [l.pn, l.qty]), [['164-R8067', 3], ['GM-OEM-5B', 1], ['8701', 2]]);
  assert.ok(r.warnings.some(w => /Keyless Ride SKU KR-NIS-4B is 164-R8067 in the app/.test(w)));
  assert.ok(r.warnings.some(w => /Your Car Key Guys SKU YCKG-GM5-OEM is GM-OEM-5B/.test(w)));
  assert.ok(r.warnings.some(w => /OLD-8701 was renamed to 8701/.test(w)));
  const w = u.writes()[0];
  assert.deepEqual(w.input.order.lines.map(l => l.pn), ['164-R8067', 'GM-OEM-5B', '8701']);
  // Two receipt lines that are one key in the app
  const twice = await u.call('add_purchase', { date: '2026-12-18', vendor: 'Keyless Ride', invoice: 'SO-2', lines: [{ pn: '164R8067', qty: 1 }, { pn: 'KR-NIS-4B', qty: 1 }] });
  assert.match(twice.error, /164-R8067 is listed twice \(KR-NIS-4B is 164-R8067 in the app\)/);
  await u.client.close();
});

test('add_purchase from a receipt: every line that is not a key is named at once, with what it may be', async () => {
  const u = await user({ snap: RECEIPT_SNAP });
  const r = await u.call('add_purchase', {
    date: '2026-12-18', vendor: 'Your Car Key Guys', invoice: 'SO-56000', requestId: 'po-unknown',
    lines: [{ pn: '8701', qty: 1 }, { pn: 'PRX-NIS-4B1', qty: 2 }, { pn: 'YCKG-GM5-RC', qty: 1 }, { pn: 'HYQ2EB', qty: 1 }, { pn: 'ZZ-999', qty: 1 }]
  });
  assert.match(r.error, /^No key in the app for 4 lines: "PRX-NIS-4B1" \(may be 164-R8067\), "YCKG-GM5-RC" \(may be GM-AM-5B\), "HYQ2EB" \(may be GM-OEM-5B or GM-AM-5B\), "ZZ-999"\. /);
  assert.match(r.error, /Leave out lines that are not keys .*Nothing was added\.$/);
  assert.deepEqual(r.notFound.map(n => [n.pn, n.candidates.map(c => c.pn)]),
    [['PRX-NIS-4B1', ['164-R8067']], ['YCKG-GM5-RC', ['GM-AM-5B']], ['HYQ2EB', ['GM-OEM-5B', 'GM-AM-5B']], ['ZZ-999', []]]);
  assert.match(r.notFound[0].candidates[0].why, /Ilco cross-reference PRX-NIS-4B1/);
  assert.match(r.notFound[1].candidates[0].why, /"OEM Recased \(No Logo\)".*not a key of its own/);
  assert.equal(r.notFound[2].candidates[0].why, 'FCC ID HYQ2EB');
  // Nothing queued; the same requestId is free for the corrected call
  assert.equal(u.writes().length, 0);
  const ok = await u.call('add_purchase', { date: '2026-12-18', vendor: 'Your Car Key Guys', invoice: 'SO-56000', requestId: 'po-unknown',
    lines: [{ pn: '8701', qty: 1 }, { pn: '164-R8067', qty: 2 }] });
  assert.equal(ok.status, 'queued');
  await u.client.close();
});

test('receive_purchase: each package of a split order is counted, by SKU too', async () => {
  const snap = { ...RECEIPT_SNAP, orders: [{ id: 'PO-SPLIT', date: '2026-12-10', vendor: 'Keyless Ride', invoice: 'KR-3000', status: 'partial',
    lines: [{ pn: '164-R8067', qty: 4, qtyReceived: 1 }, { pn: '8701', qty: 2, qtyReceived: 0 }],
    packages: [{ date: '2026-12-12', to: 'Van', lines: [{ pn: '164-R8067', qty: 1 }] }] }] };
  const u = await user({ snap });
  const p = await u.call('list_purchases', { invoice: 'KR-3000' });
  assert.deepEqual(p.onOrder[0].packages, [{ date: '2026-12-12', to: 'Van', lines: [{ pn: '164-R8067', qty: 1 }] }]);
  const two = await u.call('receive_purchase', { invoice: 'KR-3000', lines: [{ pn: 'KR-NIS-4B', qtyReceived: 2 }] });
  assert.equal(two.order.packagesReceived, 2);
  assert.equal(two.order.status, 'partial');
  assert.deepEqual(two.order.stillDue, [{ pn: '164-R8067', qty: 1 }, { pn: '8701', qty: 2 }]);
  assert.deepEqual(two.stock, [{ pn: '164-R8067', before: 0, after: 2, change: 2 }]);
  // The next call sees the queued package
  const three = await u.call('receive_purchase', { invoice: 'KR-3000', lines: [{ pn: '164-R8067', qtyReceived: 1 }, { pn: '8701', qtyReceived: 2 }] });
  assert.equal(three.order.packagesReceived, 3);
  assert.equal(three.order.status, 'received');
  assert.deepEqual(three.order.stillDue, []);
  await u.client.close();
});

test('receive_purchase: two vendors with one invoice number need the vendor', async () => {
  const u = await user();
  await u.call('add_purchase', { date: '2026-12-01', vendor: 'Keyless Ride', invoice: '1001', lines: [{ pn: '8701', qty: 1 }] });
  await u.call('add_purchase', { date: '2026-12-01', vendor: 'Your Car Key Guys', invoice: '1001', lines: [{ pn: '8701', qty: 1 }] });
  assert.match((await u.call('receive_purchase', { invoice: '1001', lines: [{ pn: '8701', qtyReceived: 1 }] })).error, /More than one purchase.*Give the vendor/);
  assert.equal((await u.call('receive_purchase', { invoice: '1001', vendor: 'your car key guys', lines: [{ pn: '8701', qtyReceived: 1 }] })).order.vendor, 'Your Car Key Guys');
  await u.client.close();
});

test('list_writes and list_purchases', async () => {
  const snap = { ...SNAP, orders: [{ id: 'PO-AAA', date: '2026-11-30', vendor: 'Keyless Ride', invoice: 'KR-77', status: 'partial',
    lines: [{ pn: '8701', qty: 2, qtyReceived: 1 }, { pn: '5925', qty: 1, qtyReceived: 0 }] }] };
  const u = await user({ snap });
  const r = await u.call('receive_purchase', { invoice: 'kr77', lines: [{ pn: '8701', qtyReceived: 1 }], requestId: 'abc' });
  assert.equal(r.order.status, 'partial');
  const p = await u.call('list_purchases', { pn: '5925' });
  assert.deepEqual(p.onOrder.map(o => [o.purchaseId, o.status]), [['PO-AAA', 'partial']]);
  assert.deepEqual(p.onOrder[0].lines[0], { pn: '8701', qty: 2, received: 1, stillDue: 1 });
  assert.equal((await u.call('list_purchases', { vendor: 'Your Car' })).onOrder, undefined);
  const lw = await u.call('list_writes', { requestId: 'abc' });
  assert.equal(lw.total, 1);
  assert.equal(lw.writes[0].status, 'queued');
  assert.equal(lw.writes[0].tool, 'receive_purchase');
  assert.deepEqual(lw.writes[0].input.lines, [{ pn: '8701', qtyReceived: 1 }]);
  assert.deepEqual(lw.writes[0].planned.stock, [{ pn: '8701', before: 3, after: 4, change: 1 }]);
  const jobs = await u.call('list_jobs', { jobNumber: '261201-01' });
  assert.deepEqual(jobs.jobs.map(j => j.id), ['j1']);
  await u.client.close();
});

test('the snapshot is read by name, never by reading the whole agent collection', async () => {
  const u = await user();
  db.reads.length = 0;
  await u.call('use_key', { pn: '8701' });
  assert.ok(!db.reads.includes('users/' + u.uid + '/agent'), db.reads.join('; '));
  assert.ok(db.reads.some(r => r.startsWith('users/' + u.uid + '/agent where createdAt >=')));
  await u.client.close();
});

// The planner on its own: a write the app applied counts until a snapshot
// that includes it is published, and then only through the snapshot.
test('applied writes count until the snapshot includes them', () => {
  const plan = (snap, writes) => planWrite(buildState(snap, pendingWrites(writes, snap)), 'use_key', { pn: '8701', testKey: false }, { id: 'w_x' });
  const applied = {
    id: 'w_1', tool: 'use_key', status: 'applied', input: { pn: '8701', qty: 2 },
    effects: { stock: [{ pn: '8701', delta: -2 }], testKeys: [] },
    // The app found one fewer to take than planned
    result: { effects: { stock: [{ pn: '8701', delta: -1 }], testKeys: [] } }
  };
  assert.equal(plan(SNAP, [applied]).stock[0].before, 2);
  const published = { ...SNAP, keys: SNAP.keys.map(k => k.pn === '8701' ? { ...k, stock: 2 } : k), agentApplied: ['w_1'] };
  assert.equal(plan(published, [applied]).stock[0].before, 2);
  const rejected = { ...applied, status: 'rejected' };
  assert.equal(plan(SNAP, [rejected]).stock[0].before, 3);
  const queued = { ...applied, status: 'queued' };
  assert.equal(plan(SNAP, [queued]).stock[0].before, 1);
});

test('a duplicate job number says whether the agent job is queued or already in the app', () => {
  const job = { jobNumber: '261205-99', date: '2026-12-05', vehicle: { year: 2002, make: 'Toyota', model: 'Camry' }, jobType: 'Add Key' };
  const added = {
    id: 'w_j', tool: 'add_job', status: 'applied',
    input: { mode: 'create', job: { id: 'agent_w_j', jobNumber: '261205-99', date: '2026-12-05', year: 2002, make: 'Toyota', model: 'Camry', keysUsed: [], testKeys: [] } },
    effects: { stock: [], testKeys: [] }, result: { effects: { stock: [], testKeys: [] } }
  };
  const dup = w => planWrite(buildState(SNAP, pendingWrites([w], SNAP)), 'add_job', job, { id: 'w_y' }).error;
  assert.match(dup(added), /already exists .*added by an agent write the app has already carried out/);
  assert.match(dup({ ...added, status: 'queued' }), /already exists .*queued by an agent; the app has not carried it out yet/);
});

test('update_job: emptying testKeys gives the test key back on a job that also has the older test key fields', async () => {
  // Jobs in the snapshot carry testKeys and the older testKeysUsed/testKeyway/testKeyPn
  const snap = { ...SNAP, jobs: [{ ...SNAP.jobs[0], testKeysUsed: 1, testKeyway: 'HU101', testKeyPn: 'HU101-TEST' }] };
  const u = await user({ snap });
  const r = await u.call('update_job', { jobNumber: '261201-01', keysUsed: [], testKeys: [] });
  assert.equal(r.status, 'queued');
  assert.deepEqual(r.stock, [{ pn: 'YCKG#0011', before: 1, after: 2, change: 1 }]);
  assert.deepEqual(r.testKeys, [{ keyway: 'HU101', pn: 'HU101-TEST', before: 2, after: 3, change: 1 }]);
  assert.deepEqual(r.job.testKeys, []);
  // A second change sees the test key as already given back: nothing to do
  const again = await u.call('update_job', { jobNumber: '261201-01', testKeys: [] });
  assert.match(again.error, /already has these values/);
  assert.equal(u.writes().length, 1);
  await u.client.close();
});
