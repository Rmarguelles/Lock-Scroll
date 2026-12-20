# Lock & Scroll agent bridge

Lets AI agents (Grok, Claude, ChatGPT) look things up in Lock & Scroll: what
fits a vehicle, what is in stock, prices and distributor versions, job and
purchase history, tools. With a **Read + write** link they can also use a key
from stock, log and change jobs, and record purchases on order and what
arrived. It is an [MCP](https://modelcontextprotocol.io) server running as one
Firebase Cloud Function.

## How it fits together

```
Grok / Claude / ChatGPT ──MCP──► agent bridge (Cloud Function) ──reads──► snapshot (users/<uid>/agent/view)
                                        │                                    ▲
                                        └─ queues a write ─► users/<uid>/agent/w_<hash>
                                                                 │           │
Lock & Scroll app ◄── claims and applies it with its own code ───┘           │
       └── syncs it to every device like any edit, then saves the snapshot ──┘
```

- The app is the only thing that knows the full key list (built-in catalog plus
  every override, rename and merge). After each sync it saves one read-only
  snapshot to `users/<uid>/agent/view`, and the bridge answers from that.
  **Agents see the data as of the last sync.**
- Each agent gets its own **access link** (Settings → AI Agents). Only a hash
  of it is stored, in `agentTokens/<hash>`. Revoking deletes it, and the agent
  is locked out within a minute.

### How a write reaches your data

The bridge never writes your stores. Every sync uploads each store whole, so a
change written beside the app would be overwritten by the next device that
syncs. Instead:

1. The write tool checks the request against the snapshot plus the writes not
   applied yet, and answers with what will change (stock before and after).
   Then it queues the request as `users/<uid>/agent/w_<hash>`, status
   `queued`. Nothing else is written.
2. The app, while open and signed in, watches for queued requests. A sync
   uploads local edits, merges in the cloud copy, then claims each request in
   a transaction (so only one device applies it), carries it out with the same
   stock, job and purchase code the screens use, and uploads the result in the
   same sync. Every other device gets it on its next sync, like any edit.
3. The request is marked `applied` with what really changed, or `rejected` with
   why (e.g. the link was revoked first, or a job number turned up in the
   meantime). `list_writes` shows this to the agent. The app keeps the same
   entries in **Settings → AI Agents → Agent activity**.

So a write lands within seconds if the app is open somewhere, and otherwise the
next time you open it. Until then the read tools still show the last snapshot.
Each write's answer and `list_writes` show the planned change. A second write
is planned on top of the first, so counts do not drift.

The same limit applies as for edits made in the app: stock counts merge per
part number with the cloud copy winning. Two devices that change the same key's
count while one is offline can lose one of the changes. That is how the app
syncs today; agent writes neither add to it nor fix it.

## Setup (once)

### 1. Switch Firebase to pay-as-you-go

[Firebase console](https://console.firebase.google.com) → project
**locknscroll** → **Upgrade** (bottom left) → **Blaze**. Cloud Functions need
it. At this use it should cost nothing or pennies (the free allowance covers
2 million function calls a month), but set a **budget alert** (e.g. $5) when
it offers, so a surprise cannot get far.

### 2. Add the cloud rules

The rules are [`tools/firestore.rules`](../tools/firestore.rules); deploy the
whole file. In Cloud Shell (step 3 opens it), from the repository:

```sh
cd ~/Lock-Scroll && npx -y firebase-tools@latest deploy --only firestore:rules --project locknscroll
```

(Or Firebase console → **Firestore Database** → **Rules**, paste the whole
file, **Publish**.) A change to the rules is tested first with
`cd tools/rules-test && npm ci && npm test` (Firestore emulator; needs Java).

### 3. Put the bridge online (Google Cloud Shell, in the browser)

Open [shell.cloud.google.com](https://shell.cloud.google.com), signed in with
the Google account that owns the Firebase project, and paste these one at a
time:

```sh
nvm install 22
git clone https://github.com/Rmarguelles/Lock-Scroll.git
cd Lock-Scroll/agent-bridge/functions
npm ci
cd ..
npx -y firebase-tools@latest login --no-localhost
npx -y firebase-tools@latest deploy --only functions --project locknscroll
```

- `login --no-localhost` prints a link: open it, allow access, and paste the
  code it shows back into the shell.
- The first deploy asks to turn on a few Google Cloud services (Cloud
  Functions, Cloud Build, Artifact Registry, Cloud Run). Say yes. It takes a
  few minutes.
- At the end it prints the function's address. Open it in a browser: it
  should say **Lock & Scroll agent bridge is running.** The address is
  normally `https://us-central1-locknscroll.cloudfunctions.net/agent`, which
  the app already uses.

To update the bridge later, in the same Cloud Shell:

```sh
cd ~/Lock-Scroll && git pull
cd agent-bridge/functions && npm ci && cd ..
npx -y firebase-tools@latest deploy --only functions --project locknscroll
```

(If Cloud Shell forgot the login, run the `login --no-localhost` line first.)
The access links keep working; there is nothing to change in the agents.

### 4. Make an access link in the app

Lock & Scroll → **Settings → AI Agents**, signed in:

1. Type the agent's name (Grok, Claude, ChatGPT), pick **Read only** or
   **Read + write**, tap **New access link**.
2. **Copy** the link. It is shown once. Make one per agent, so each can be
   revoked on its own.
3. If step 3 printed a different address, open **Server address**, paste it,
   **Save**, and make the link again.

Making the first link also saves the first snapshot, so agents can answer
straight away.

### 5. Connect each agent

Menu names move around; look for "connectors", "MCP" or "custom tools".

- **Claude**: claude.ai → **Settings → Connectors → Add custom connector**.
  Name it Lock & Scroll and paste the link as the URL. Turn it on in a chat
  from the tools menu. Once added on the web it also works in the phone app.
- **ChatGPT** (Plus): **Settings → Apps & Connectors → Advanced → Developer
  mode** on, then **Create** a connector with the link as the MCP server URL
  and **No authentication**. On Plus, custom connectors can only read.
- **Grok**: [grok.com/connectors](https://grok.com/connectors) → **New
  Connector → Custom**, paste the link. In an app built on the xAI API, add
  the link wherever it takes a remote MCP server URL. If it asks for a URL and
  a header separately, use `https://…/agent/mcp` as the URL and
  `Authorization: Bearer lsa_…` (the part of the link after `/mcp/`) as the
  header.

Then ask, for example: *"Using Lock & Scroll, what keys fit a 2019 Ford F-150,
and which do I have in stock?"*

## What an agent can ask

| Tool | Answers |
|---|---|
| `snapshot_info` | When the data was synced, counts, vendors, read or write access |
| `search_keys` | Keys by part number, SKU, FCC ID, FID, OEM number, keyway, chip, type, buttons, vehicle words; a 4-digit word is a year |
| `get_key` | Everything on one key, including each distributor version and its stock |
| `find_keys_for_vehicle` | Keys for a make/model/year, in stock first, with Lishi tool and test keys, plus the app's warnings for that vehicle (e.g. the 2014-2018 Nissan Rogue BCM check) |
| `get_inventory` | Stock on hand, or what is at or below a count (reorder list) |
| `list_jobs` | Job history with keys used, equipment, amount charged |
| `list_purchases` | Purchases by date, vendor, invoice/order number or part number |
| `list_tools` | Programmers, cables, adapters on file |
| `list_writes` | This user's agent writes: queued, applied (with what changed) or rejected (why) |

### Writes (Read + write links only)

| Tool | Does |
|---|---|
| `use_key` | Takes `qty` of a key off stock and, unless `testKey: false`, one test key for its keyway (test keys are counted apart from regular stock). A key that is itself its keyway's test key (a plain blank such as TR47) is taken once, not twice. `jobNumber` only notes the job. |
| `add_job` | Logs a job (`jobNumber` YYMMDD-NN, date, vehicle, job type, keys, test keys, equipment, charge, notes). Its keys and test keys come off stock with it, all or nothing. A job number already on file is refused unless `update: true`. |
| `update_job` | Changes fields of a job found by its number. A new keys or test keys list replaces the old one, and stock follows the difference. |
| `add_purchase` | Records keys on order from a vendor, typically read off a sales receipt. Stock does not change: the app shows them as ordered, not received, until the user taps **Order received** (or an agent calls `receive_purchase`). Every line must be a key already in the app, by part number, another SKU it answers to, or a distributor SKU on file for it; otherwise nothing is added and `notFound` lists every unknown line with the keys it may be (cross-reference, FCC ID, a distributor version not filed as its own key). Refused if the vendor and invoice are already on file. |
| `receive_purchase` | Records one package that physically arrived from an order (by invoice or `purchaseId`). Stock goes up (into the new-stock location) and a purchase history record is written. A split order is received package by package; the rest stays on order. It is the only tool that raises stock from a purchase. |

Every write takes:

- `requestId`: your own id. A repeat with the same id is answered from the
  first call and nothing is queued twice. The same id with different inputs is
  refused.
- `dryRun: true`: shows what would change, changes nothing.

Stock is never refused for running out. A count that ends at zero or below
comes back with `flag: "zero"` or `"negative"` and a warning. Stock that went
below zero is filled first when stock is added back.

## Safety

- **The link is the password.** Anyone with it can use what it allows. Do not
  paste it into a chat you share. If it gets out, revoke it in the app and make
  a new one.
- Google Cloud's request logs record the address, link included. Only owners
  of the Firebase project can see them.
- A read-only link cannot change anything and is not even shown the write
  tools. A **Read + write** link can change stock, jobs and purchases, so give
  one only to an agent you trust, and revoke it if it leaks. Writes still
  waiting when a link is revoked are turned down, not applied.
- Every write is logged with its inputs and the counts before and after:
  Settings → AI Agents → Agent activity in the app, `list_writes` for the
  agent, and the function's log in Google Cloud (tool, agent, refusals).
- Never commit a link or token to this repository: it is public.

## Troubleshooting

| The agent says | Fix |
|---|---|
| "No data yet" | Open the app, sign in, sync once |
| "not valid or was revoked" | Make a new link in Settings → AI Agents |
| The app says the cloud rules are not in place | Step 2 |
| Old numbers | Agents see the last sync; sync the app. A write the app has just carried out can take about 20 seconds to show |
| A write stays `queued` | Open the app on a signed-in device; it applies queued writes within seconds |
| A write was `rejected` | `list_writes` or Agent activity says why; nothing was changed |
| `snapshot_info` lists write tools the agent cannot call | The agent app kept the tool list it fetched when the connector was added. Remove the connector and add it again with the same link, then start a new chat |

## Development

```sh
cd agent-bridge/functions
npm ci
npm test          # a real MCP client against the bridge, Firestore faked in memory
```

- `lib/tools.js`: the lookups, pure functions over the snapshot
- `lib/writes.js`: the write tools: plans over the snapshot and the writes not
  applied yet, and the queueing (`runWrite`)
- `lib/mcp.js`: tool definitions (names, descriptions, input schemas)
- `lib/http.js`: access check and the MCP transport (stateless Streamable HTTP)
- `lib/store.js`: access links, snapshot loading and the write requests
- The app applies writes in `applyAgentWrites()` (index.html, AGENT WRITES).
  A change to what a write does goes in both places: the plan here and the
  applier there. The end-to-end check is to compare a plan's `stock` and
  `testKeys` with what the app records in the request's `result`.
- The snapshot is built by `buildAgentSnapshot()` in `index.html`; a field an
  agent should see has to be added there first.
