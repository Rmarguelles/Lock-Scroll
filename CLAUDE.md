# Lock & Scroll

Single-file vanilla-JavaScript PWA for automotive locksmiths. The entire app —
HTML, CSS, and JS — lives in `index.html` (~26k lines). No build step, no npm,
no framework. `service-worker.js` provides cache-first offline support.

## Version bumps — REQUIRED on every change

Any change to `index.html` or `service-worker.js` MUST bump both version
numbers in the same commit:

1. **Display version** — three identical `v###` strings in `index.html`
   (bump all three by 1, keep them in sync):
   - header badge: grep `Lock & Scroll <small`
   - Settings → App Updates: grep `Current: v`
   - Settings → About footer: grep `Lock & Scroll v[0-9]`
2. **Service worker cache** — `CACHE_NAME = 'lockscroll-v###'` at the top of
   `service-worker.js` (bump by 1). Without this, installed PWAs keep serving
   the old cached app and never see the change.

## Conventions

- Global `let` state + global functions with inline `onclick="fn(...)"`;
  UI renders via innerHTML template strings. Panels/modals toggle the `on`
  CSS class; `goHome()` must close any new panel/modal you add.
- The home screen (`homePanel`, seven tiles) sits over the key list and under
  every panel; `homeOpen()` routes a tile and `goHome()` returns to it. The old
  bottom tab bar is still in the DOM but hidden. A panel opened from a tile
  closes back onto the home screen by itself.
- The vehicle browser has two eras (`vehicleEra`): 1986 and newer, and the
  antiques of 1940-1985 behind the Antiques button. Any new list in the
  make -> model -> year chain filters with `vehicleInEra()` /
  `vehicleEntryInEra()` / `yearInVehicleEra()`. The Ilco Guide screens are
  gone; the `ilcoRef` / `ilcoReviewQueue` stores still load and sync so no
  data is lost, and `parseIlcoReferenceText()` stays for Paste Vehicle List.
- Vehicle warnings (`VEHICLE_WARNINGS`: make, model, key type, years) show on
  the year grid, the year page and the key detail of a key that fits, and go
  to agents in the snapshot (`vehicleWarnings`, returned by
  `find_keys_for_vehicle`). Models match whole ("Rogue" is not "Rogue Sport").
  The 2014-2018 Nissan Rogue one links to the BCM check (`rogueBcmPanel`,
  `ROGUE_BCM_PARTS`, `checkRogueBcmNumber()`); it is reference data in code,
  not a store.
- Shell keys (keyType `Shell Key`, FID band 7xx; SHELL KEYS in index.html) are
  an empty head and blade that stand in for other keys. `shellTargets(shell)`
  works out which: every chip key on the shell's keyway, less `shellSkip`, plus
  `shellAdd`; `shellInside` says what goes in it (`chip`, `board` or free text;
  only `chip` matches by keyway). The fields live on the key record, not in a
  store, and a shell's vehicles are never copied onto it. `shellsForKeys(keys)`
  is the reverse, used by the key page, the vehicle pages and both job flows,
  where a used shell keeps `shellFor` / `shellNeeds` in `keysUsed`. Chips are
  not stocked yet, so always say what the shell still needs. `setUpShellKeys()`
  converts shells filed as Non-Chip and runs at startup and after each merge.
- Jobs: both the vehicle-page flow (`saveJobComplete()`) and the Jobs page
  form (`saveJobForm()`, records carry `year`) write `jobHistory`. Money is
  `charge`, `partsCost`, `otherCost`, `net`; read them through
  `jobPartsCost()` / `jobNet()`, which also cover older records without them.
- Inventory is the Stock Locations panel (`stockLocationsPanel`): counting
  (`invCounted`, this device only) and Receive Delivery, which reads a slip
  photo with Tesseract.js (fetched from the CDN on first use) or pasted text
  through `parseDeliveryText()` and always ends in a review list.
- Jobs can be deleted (`deleteJobRecord()`, the job edit modal), optionally
  giving their keys and test keys back. The id goes into `deletedJobs`
  (shared tombstones, `{id, jobNumber, at}`) so no device's merge brings the
  job back; `dropDeletedJobs()` / `mergeDeletedJobs()` keep `jobHistory` clear
  of them.
- Persistence: IndexedDB key-value rows via `saveToIndexedDB(key, value)` /
  `loadFromIndexedDB(key)`. Every new data store must be wired in ALL of:
  a `saveX()` fn, `loadLocalData()`, both Firebase sync payloads in
  `uploadToCloud()`, the merge in `downloadFromCloud()`, and
  `exportData()`/`importData()`. Mirror how `jobHistory` is threaded through.
- `stockData` (key stock by PN) is per-user and deliberately excluded from
  shared sync; most other stores are shared. `stockLocations` (where that
  stock is kept: van, garage, ...) is personal the same way. `stockData[pn]`
  stays the total; change stock with `addStockAt()` / `takeStockFrom()` so the
  per-location counts follow, and call `moveStockLocationsPn()` /
  `dropStockLocationsPn()` wherever a PN's stock is renamed or deleted.
- Cloud sync writes each store as its own Firestore document,
  `<owner>/stores/<name>`, holding the store as JSON text in `json`; a store
  over ~300k characters is split into `<name>`, `<name>__2`, ... Add a new
  store to `cloudStorePayload()` and it syncs automatically. Never go back to
  one document for everything, or to structured Firestore fields: the user's
  data exceeds both the 1 MiB and the 40,000-index-entry caps per document.
  The stores need their own rule (see `tools/firestore.rules`); rules do not
  reach into subcollections by themselves.
- An FID belongs to an FCC ID (`fidAssignments`), so a key with several FCC
  IDs can carry several FIDs. `getKeyPrimaryFid(key)` is the one it is filed
  and listed under (pinned via `key.primaryFidFcc`, else the FID in the key's
  own type group); `getKeyFids(key)` is all of them.
- Escape user text with `escapeJobText()` before injecting into innerHTML, and
  escape quotes (`.replace(/'/g, "\\'")`) inside inline onclick args.
- AI agents (Grok, Claude, ChatGPT) read the data through `agent-bridge/`, an
  MCP server deployed as a Firebase Function. It answers from the snapshot
  `buildAgentSnapshot()` builds and `publishAgentSnapshot()` saves after each
  sync (`users/<uid>/agent`), never from the stores. A field or store agents
  should see goes into `buildAgentSnapshot()` and, if it needs its own
  question, a tool in `agent-bridge/functions/lib/`. The bridge has its own
  tests: `cd agent-bridge/functions && npm ci && npm test`.
- Agent writes (`use_key`, `add_job`, `update_job`, `add_purchase`,
  `receive_purchase`) never touch the stores from the bridge: it queues a
  request in `users/<uid>/agent/w_<hash>` and `applyAgentWrites()` (AGENT
  WRITES, run inside `syncNow()` after the download) claims and applies it with
  the app's own code. What a write does lives twice, as the plan in
  `agent-bridge/functions/lib/writes.js` and the applier in index.html. Change
  both, and keep the plan's before/after equal to what the app records.
  `agentWriteLog` (personal, like stock) is the audit trail, and its ids go
  into the snapshot as `agentApplied`. `purchaseOrders` (shared) holds
  purchases on order. Stock comes from one only through a receive: Order
  received in the app (`openReceiveOrder()`, `receiveOrderPanel`: one package,
  a location picked) or an agent's `receive_purchase`. Both go through
  `receiveOrderPackage()`, which keeps each package in `o.receipts` (a split
  order comes in several); the cloud merge keeps packages from both copies
  (`mergeOrderPackages()`). Orders on order show in Inventory, Purchase
  History and on the key page (`onOrderFor()`). Jobs carry
  `jobNumber` (YYMMDD-NN, `nextJobNumber()`). The `agent` collection holds
  both the snapshot parts and the requests, so read the parts by name and
  never the whole collection.

## Security: the Firestore rules are the boundary

The repository is public and anyone can sign in to the app with Google, so
nothing the app checks on its own is security; `tools/firestore.rules` is.
- Personal data (`users/<uid>/...`) is owner-only.
- Team Sharing: `shared/config` holds `ownerEmail` and `authorizedUsers`.
  Only members (a verified email on that list) read or write `shared/data`
  and its stores; only the owner changes or deletes `shared/config`. An
  account not on the team gets permission-denied reading the config and the
  app keeps its data in its own account (`sharedConfigBlocked`).
- Import inbox: per-user tokens made in the app (Import from Distributor →
  Inbox tokens), stored only as `inboxTokens/<sha256 of token>` `{uid}`. A
  batch in `importInbox` must carry a live token and `owner` = that token's
  uid; only the owner reads or deletes it, and the app queries
  `where('owner', '==', uid)`.
- Never write a token, key or password into the rules or any file here.
- Test every rules change: `cd tools/rules-test && npm ci && npm test`
  (Firestore emulator, needs Java). Deploy with
  `npx -y firebase-tools@latest deploy --only firestore:rules --project locknscroll`
  from the repository root (`firebase.json` points at the rules file).

## Verifying changes

Syntax check: extract the big inline `<script>` block and run `node --check`.
End-to-end: serve the folder (`python3 -m http.server`) and drive the app with
Playwright using `executablePath: '/opt/pw-browsers/chromium'`; app globals
(`DB`, `getUniqueVehicles`, panel functions) are directly callable via
`page.evaluate`. Ignore console errors from the Firebase CDN when offline —
they also occur on main.
