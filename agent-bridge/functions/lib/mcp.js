// The MCP server an agent talks to. One is built per request (the bridge is
// stateless, which is what a Cloud Function wants), for one access link: its
// owner's snapshot and its rights. A Read + write link also gets the write
// tools (writes.js), which queue changes for the app to carry out.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import * as T from './tools.js';
import { WRITE_TOOLS, runWrite, describeWrite } from './writes.js';

export const SERVER_INFO = { name: 'lock-and-scroll', version: '1.0.0' };

const INSTRUCTIONS = [
  'Lock & Scroll is an automotive locksmith\'s key catalog and inventory: keys by part number (pn) with FCC IDs, FIDs, chips, keyways, buttons, vehicle applications, stock on hand and distributor prices, plus job and purchase history.',
  'The data is what the app had at its last sync (snapshot_info gives the time).',
  'Part numbers are matched without case, spaces or dashes. A distributor SKU such as "YCKG#0011" is a part number. Some keys answer to more than one SKU (otherPns).',
  'A key can carry several FIDs (fids), one per FCC ID its board covers; fid is the one it is filed under.',
  'To find a key for a car use find_keys_for_vehicle; for anything else use search_keys, then get_key for the full record.',
  'find_keys_for_vehicle may return warnings for the vehicle (e.g. a 2014-2018 Nissan Rogue BCM that key programming can permanently damage). Tell the user every warning before anything else, and never suggest programming past a stop warning.',
  'A key from a distributor listing lists its versions (e.g. OEM Board OEM Shell, OEM Recased (No Logo), New Aftermarket) under prices[].options; option.key is the part number that version is filed under. An OEM version carries the make\'s logo (logo, e.g. "GMC logo"); a recased or aftermarket (No Logo) version has none.',
  'A Shell Key is an empty head and blade: shell.replaces lists the keys it can stand in for once what shell.inside names is put in it. A key that shells can stand in for lists them under shells, with what each needs (e.g. "Transponder chip: PH 46"). Chips are not counted in stock, so say a shell is an option only if the user has the chip.',
  'Prices are in US dollars. Stock is units on hand. When the user has set up stock locations in the app, stockAt says where that stock is kept (e.g. {"Van": 2, "Garage": 5}; "Not placed" is stock not put in a location yet), so you can tell whether a key is in the van.',
  'Purchases added with add_purchase stay on order (list_purchases, onOrder) until they are received: the user taps Order received in the app when a package arrives and picks the stock location, or tells you and you call receive_purchase. A supplier may split an order into several packages; each is received on its own and the rest stays on order.'
].join(' ');

// Added for a Read + write link
const WRITE_INSTRUCTIONS = [
  'This link may also write: use_key, add_job, update_job, add_purchase, receive_purchase.',
  'A write is queued and the Lock & Scroll app carries it out the next time it is open and signed in, then syncs it to every device; its answer gives the stock before and after as planned, and list_writes shows whether the app has applied it and what really changed.',
  'Give every write a requestId of your own (e.g. a UUID) and reuse it if you retry: a repeat is then answered from the first call instead of counting twice.',
  'Use dryRun: true to see what a write would change without changing anything.',
  'Stock is never refused for running out: a count that ends at zero or below comes back flagged (flag: "zero" or "negative") with a warning to pass on.',
  'Only receive_purchase raises stock from a purchase, and only for what the user says physically arrived. A shipping or delivery email is not a receipt: never call receive_purchase because of one.'
].join(' ');

const json = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
// Idempotent when the call carries a requestId, which the instructions ask for
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

// Every write tool takes these
const writeCommon = {
  requestId: z.string().min(1).max(200).optional().describe('Your own id for this write (e.g. a UUID). Send the same one on a retry: the write then happens once.'),
  dryRun: z.boolean().optional().describe('true: answer with what would change, change nothing. A dry run is checked as a new write, never answered as a repeat of its requestId.')
};
const qty = z.number().int().min(1).max(500);
const vehicle = z.object({
  year: z.number().int().min(1940).max(2100),
  make: z.string().min(1),
  model: z.string().min(1)
});
const testKeyItem = z.union([
  z.string().min(1),
  z.object({ keyway: z.string().optional(), pn: z.string().optional(), qty: qty.optional() })
]);
// The fields a job write can set (add_job takes all, update_job any)
const jobFields = {
  jobType: z.string().max(60).describe('Add Key, All Keys Lost (AKL), Diagnostics, Ignition/Lock Repair, or your own words.'),
  keysUsed: z.array(z.object({ pn: z.string().min(1), qty: qty.optional().describe('Default 1.') })).max(50)
    .describe('Keys taken from stock for the job. Stock follows: more keys take more, fewer give back.'),
  testKeys: z.array(testKeyItem).max(50)
    .describe('Test keys (blanks) used: a keyway such as "HU101", a test key part number, or {keyway, pn, qty}. Counted apart from regular stock.'),
  equipment: z.union([z.array(z.string()), z.string()]).describe('Programmers, cables and adapters used, e.g. ["Autel IM608", "FDRS"].'),
  amountCharged: z.number().min(0).max(100000),
  otherCost: z.number().min(0).max(100000).describe('Costs besides keys (e.g. a dealer PIN).'),
  notes: z.string().max(4000),
  customer: z.string().max(200),
  location: z.string().max(200)
};
const { jobType: _jobType, ...jobExtras } = jobFields;
const optional = shape => Object.fromEntries(Object.entries(shape).map(([k, v]) => [k, v.optional()]));

// getData() loads the snapshot lazily, so a tools/list never reads Firestore.
// store (store.js writeStore) reads and queues this user's write requests.
export function buildServer({ getData, access, store }) {
  const server = new McpServer(SERVER_INFO, {
    instructions: access.canWrite ? INSTRUCTIONS + ' ' + WRITE_INSTRUCTIONS : INSTRUCTIONS
  });

  const withSnap = fn => async args => {
    const data = await getData();
    if (data.missing) {
      return json({ error: 'No data yet. Open Lock & Scroll, sign in and sync once; the app saves what agents can read after each sync.' });
    }
    if (data.error) return json({ error: data.error });
    return json(fn(data, args || {}));
  };

  const withSnapAsync = fn => async args => {
    const data = await getData();
    if (data.missing) {
      return json({ error: 'No data yet. Open Lock & Scroll, sign in and sync once; the app saves what agents can read after each sync.' });
    }
    if (data.error) return json({ error: data.error });
    return json(await fn(data, args || {}));
  };

  server.registerTool('snapshot_info', {
    title: 'Data status',
    description: 'When the data was last synced from the app, how much there is (keys, stock, jobs, purchases), the vendors on file, whether this connection may write, which write tools it has, and how many writes are waiting for the app.',
    inputSchema: {},
    annotations: READ
  }, withSnapAsync(async d => {
    const writes = access.canWrite ? await store.listRecent() : [];
    return T.snapshotInfo(d.snap, d.meta, access, {
      writeTools: access.canWrite ? WRITE_TOOLS : [],
      waiting: writes.filter(w => w.status === 'queued' || w.status === 'applying').length
    });
  }));

  server.registerTool('search_keys', {
    title: 'Search keys',
    description: 'Find keys by any mix of words: part number, distributor SKU, FCC ID, FID, OEM number, keyway, chip, key type, buttons, brand, logo, or vehicle make/model. A 4-digit word is a model year. Every word must match. Returns short rows; use get_key for details.',
    inputSchema: {
      query: z.string().describe('e.g. "M3N-A2C931423", "YCKG#0011", "2019 F-150", "HU101 proximity 5 button"'),
      limit: z.number().int().min(1).max(100).optional().describe('Most rows to return (default 20).')
    },
    annotations: READ
  }, withSnap((d, a) => T.searchKeys(d.snap, a)));

  server.registerTool('get_key', {
    title: 'Get key',
    description: 'Everything on one key: FCC IDs, FIDs, chip, keyway, buttons, frequency, battery, emergency blade, Lishi tools, OEM and cross-reference numbers, stock, every vendor price and distributor version (with the stock of each version), vehicles, test keys for its keyway, notes. Accepts a part number, any of its SKUs, or an old part number that was renamed.',
    inputSchema: { pn: z.string().describe('Part number or SKU, e.g. "8701" or "YCKG#1105".') },
    annotations: READ
  }, withSnap((d, a) => T.getKey(d.snap, a)));

  server.registerTool('find_keys_for_vehicle', {
    title: 'Keys for a vehicle',
    description: 'Keys that fit a vehicle, in-stock first, with price, chip, keyway, Lishi tool, emergency blade and test keys on hand, plus any warnings for that vehicle (level stop = do not program until the check passes; rogueBcmCheck gives the BCM part-number rule and list). Model names match without spaces or dashes (F150 = F-150).',
    inputSchema: {
      make: z.string().describe('e.g. "Ford", "Chevy", "Toyota"'),
      model: z.string().describe('e.g. "F-150", "Grand Cherokee"'),
      year: z.number().int().min(1950).max(2100).optional().describe('Model year; leave out for every year.')
    },
    annotations: READ
  }, withSnap((d, a) => T.findKeysForVehicle(d.snap, a)));

  server.registerTool('get_inventory', {
    title: 'Inventory',
    description: 'Stock on hand. By default every key with stock above zero, most first, plus test key counts by keyway. Narrow with a search query or a stock location (e.g. what is in the van), or list keys at or below a count to find what to reorder.',
    inputSchema: {
      query: z.string().optional().describe('Same words as search_keys, e.g. "Toyota" or "HU101".'),
      location: z.string().optional().describe('Only stock kept at this location, e.g. "Van" or "Garage"; counts and atOrBelow then apply to that location.'),
      atOrBelow: z.number().int().min(0).optional().describe('Only keys with this many or fewer on hand (includes zero).'),
      includeZero: z.boolean().optional().describe('Include keys with none on hand.'),
      limit: z.number().int().min(1).max(1000).optional()
    },
    annotations: READ
  }, withSnap((d, a) => T.getInventory(d.snap, a)));

  server.registerTool('list_jobs', {
    title: 'Job history',
    description: 'Completed jobs, newest first: job number, vehicle, job type, keys used from stock, test keys, equipment (cables/adapters), amount charged, notes. Also lists jobs in progress. Filter by dates, make, model, job number or a word in the label, notes or equipment.',
    inputSchema: {
      since: z.string().optional().describe('ISO date, e.g. "2026-10-01".'),
      until: z.string().optional().describe('ISO date.'),
      make: z.string().optional(),
      model: z.string().optional(),
      query: z.string().optional().describe('Word in the label, notes, equipment, job type, job number or a key part number.'),
      jobNumber: z.string().optional().describe('Exactly this job number, e.g. "261204-01".'),
      limit: z.number().int().min(1).max(500).optional().describe('Default 25.')
    },
    annotations: READ
  }, withSnap((d, a) => T.listJobs(d.snap, a)));

  server.registerTool('list_purchases', {
    title: 'Purchase history',
    description: 'Keys bought, newest first: date, vendor, part number, quantity, price each, total, invoice/order number (when one was recorded). Also onOrder: purchases still on order (added with add_purchase), with what has arrived so far. Check here before recording a purchase so the same order is not counted twice.',
    inputSchema: {
      since: z.string().optional().describe('ISO date.'),
      until: z.string().optional().describe('ISO date.'),
      vendor: z.string().optional(),
      invoice: z.string().optional().describe('Invoice or order number, matched exactly (ignoring case and punctuation).'),
      pn: z.string().optional().describe('Part number or SKU.'),
      limit: z.number().int().min(1).max(1000).optional().describe('Default 50.')
    },
    annotations: READ
  }, withSnap((d, a) => T.listPurchases(d.snap, a)));

  server.registerTool('list_tools', {
    title: 'Tools and equipment',
    description: 'Programmers, cables, adapters and other equipment on file, with category, status (owned/wanted) and the platforms they work with.',
    inputSchema: { query: z.string().optional().describe('Word in the name, part number, category or platform.') },
    annotations: READ
  }, withSnap((d, a) => T.listTools(d.snap, a)));

  if (!access.canWrite) return server;

  // ---- Write tools (Read + write links only) ----
  const write = tool => withSnapAsync((d, a) => runWrite({ tool, args: a, snap: d.snap, meta: d.meta, access, store }));

  server.registerTool('use_key', {
    title: 'Use a key from stock',
    description: 'Take a key off stock, and (testKey, default true) one test key for that key\'s keyway, counted apart from regular stock. When the key used is itself its keyway\'s test key (a plain blank such as TR47), only the key is taken. Answers with stock before and after for both. Never refused for running out: zero or below comes back flagged. jobNumber only notes the job; to put keys on a job use add_job or update_job keysUsed instead, so they are not taken twice.',
    inputSchema: {
      pn: z.string().min(1).describe('Part number or SKU of the key used.'),
      qty: qty.optional().describe('How many (default 1).'),
      testKey: z.boolean().optional().describe('Also take one test key for the key\'s keyway (default true).'),
      jobNumber: z.string().optional().describe('The job these were for, YYMMDD-NN.'),
      note: z.string().max(500).optional(),
      ...writeCommon
    },
    annotations: WRITE
  }, write('use_key'));

  server.registerTool('add_job', {
    title: 'Log a job',
    description: 'Log a job. keysUsed and testKeys are taken off stock with the job, all or nothing. A job number already on file is refused unless update: true, which changes that job instead; jobNumber, date, vehicle and jobType are still required then, and only fields whose values differ are changed. To change a few fields of a job, use update_job.',
    inputSchema: {
      jobNumber: z.string().describe('YYMMDD-NN: the job date and the job of that day, e.g. 261204-01.'),
      date: z.string().describe('Job date, e.g. 2026-12-04.'),
      vehicle,
      jobType: jobFields.jobType,
      ...optional(jobExtras),
      update: z.boolean().optional().describe('true: if the job number is on file, change that job with these fields.'),
      ...writeCommon
    },
    annotations: WRITE
  }, write('add_job'));

  server.registerTool('update_job', {
    title: 'Change a job',
    description: 'Change fields of a job found by its job number; give only the fields to change. A new keysUsed or testKeys list replaces the old one and stock follows the difference (one more key used takes one more; one fewer gives one back).',
    inputSchema: {
      jobNumber: z.string().describe('The job to change, e.g. 261204-01.'),
      date: z.string().optional().describe('e.g. 2026-12-04'),
      vehicle: vehicle.optional(),
      ...optional(jobFields),
      ...writeCommon
    },
    annotations: { ...WRITE, destructiveHint: true }
  }, write('update_job'));

  server.registerTool('add_purchase', {
    title: 'Record a purchase on order',
    description: 'Record keys ordered from a vendor, e.g. from a sales receipt or order confirmation the user gives you: one call per receipt, one line per key with its quantity and price each. Leave out lines that are not keys (shipping, tax, tools, batteries). ' +
      'Every line must be a key already in the app: a part number, another SKU it answers to, or a distributor SKU on file for it. If any is not, nothing is added and notFound lists each one with the keys it may be; check them with search_keys, ask the user, and call again. ' +
      'The keys show in the app as ordered, not received, and stock does not change until they arrive: the user taps Order received in the app for each package (a supplier may split an order) and picks where the keys go. Refused when the same vendor and invoice is already on file.',
    inputSchema: {
      date: z.string().describe('Order date, e.g. 2026-12-04.'),
      vendor: z.string().min(1),
      invoice: z.string().min(1).describe('Invoice or order number.'),
      lines: z.array(z.object({
        pn: z.string().min(1).describe('The part number or the distributor\'s SKU as the receipt shows it.'),
        qty,
        priceEach: z.number().min(0).max(100000).optional()
      })).min(1).max(100),
      notes: z.string().max(1000).optional(),
      ...writeCommon
    },
    annotations: WRITE
  }, write('add_purchase'));

  server.registerTool('receive_purchase', {
    title: 'Receive a purchase',
    description: 'Record what physically arrived from a purchase on order and add it to stock (in the app\'s new-stock location). The only tool that raises stock from a purchase. One call per package: a supplier may split an order, and whatever has not come stays on order. Only for what the user confirms arrived: a shipping or delivery email is not a receipt. The user can also receive a package in the app (Order received), which asks where the keys go.',
    inputSchema: {
      invoice: z.string().optional().describe('The invoice or order number it was added under.'),
      purchaseId: z.string().optional().describe('Or the purchaseId add_purchase gave (PO-...).'),
      vendor: z.string().optional().describe('Needed only when two vendors share the invoice number.'),
      date: z.string().optional().describe('Date received (default: the day the app records it).'),
      lines: z.array(z.object({ pn: z.string().min(1), qtyReceived: qty })).min(1).max(100),
      ...writeCommon
    },
    annotations: WRITE
  }, write('receive_purchase'));

  server.registerTool('list_writes', {
    title: 'Writes and what they changed',
    description: 'This user\'s agent writes from the last 60 days, newest first: queued (waiting for the app), applying, applied (with what really changed, before and after) or rejected (with why).',
    inputSchema: {
      requestId: z.string().optional().describe('Only the write with this requestId.'),
      status: z.enum(['queued', 'applying', 'applied', 'rejected']).optional(),
      limit: z.number().int().min(1).max(100).optional().describe('Default 20.')
    },
    annotations: READ
  }, async args => {
    let rows = (await store.listRecent()).reverse();
    if (args.requestId) rows = rows.filter(w => w.requestId === String(args.requestId).trim());
    if (args.status) rows = rows.filter(w => w.status === args.status);
    const max = args.limit || 20;
    return json({ total: rows.length, writes: rows.slice(0, max).map(describeWrite) });
  });

  return server;
}
