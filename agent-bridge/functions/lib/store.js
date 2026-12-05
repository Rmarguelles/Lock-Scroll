// Firestore access for the bridge: who an access link belongs to, the
// snapshot the app published for that user, and the write requests agents
// queue for the app to carry out. The bridge runs with the
// project's own service account, so Firestore rules do not apply to it; what
// it may touch is decided here.
import { createHash } from 'node:crypto';
import { WRITES_WINDOW_DAYS } from './writes.js';

const TOKEN_CACHE_MS = 60 * 1000;
// Short, so a write the app has just carried out shows up soon after
const SNAPSHOT_CACHE_MS = 15 * 1000;
const LAST_USED_EVERY_MS = 60 * 60 * 1000;

const tokenCache = new Map();     // hash -> { at, value }
const snapshotCache = new Map();  // uid -> { at, value }

export function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

// The access link's owner and rights, or null. Only the SHA-256 hash of a
// token is stored (agentTokens/<hash>), written by the app when the link was
// made; deleting that document revokes the link.
export async function authenticate(db, token) {
  if (!token || !/^lsa_[A-Za-z0-9_-]{20,}$/.test(token)) return null;
  const hash = hashToken(token);
  const hit = tokenCache.get(hash);
  if (hit && Date.now() - hit.at < TOKEN_CACHE_MS) return hit.value;
  const doc = await db.collection('agentTokens').doc(hash).get();
  const data = doc.exists ? doc.data() : null;
  const value = data && data.uid ? { hash, uid: data.uid, name: data.name || 'Agent', canWrite: !!data.canWrite, lastUsedAt: data.lastUsedAt || null } : null;
  tokenCache.set(hash, { at: Date.now(), value });
  if (value && (!value.lastUsedAt || Date.now() - Date.parse(value.lastUsedAt) > LAST_USED_EVERY_MS)) {
    value.lastUsedAt = new Date().toISOString();
    // Shown in the app next to the link. Never worth failing a request over.
    db.collection('agentTokens').doc(hash).update({ lastUsedAt: value.lastUsedAt }).catch(() => {});
  }
  return value;
}

// The snapshot the app published for this user (users/<uid>/agent/view, split
// into parts view, view__2 ...), put back together. Every part must be there
// and come from the same publish; otherwise it is not used. The parts are
// read by name: the same collection also holds the write requests.
export async function loadSnapshot(db, uid) {
  const hit = snapshotCache.get(uid);
  if (hit && Date.now() - hit.at < SNAPSHOT_CACHE_MS) return hit.value;
  const col = db.collection('users').doc(uid).collection('agent');
  const head = await col.doc('view').get();
  if (!head.exists) return { missing: true };
  const first = head.data();
  const n = first.parts || 1;
  const rest = await Promise.all(Array.from({ length: n - 1 }, (_, i) => col.doc('view__' + (i + 2)).get()));
  const pieces = [first];
  for (const d of rest) {
    const p = d.exists ? d.data() : null;
    if (!p || typeof p.json !== 'string' || p.builtAt !== first.builtAt) {
      return { error: 'The saved data is incomplete (an update may be in progress). Try again in a moment.' };
    }
    pieces.push(p);
  }
  if (typeof first.json !== 'string') return { error: 'The saved data could not be read.' };
  let snap;
  try {
    snap = JSON.parse(pieces.map(p => p.json).join(''));
  } catch (e) {
    return { error: 'The saved data could not be read.' };
  }
  const value = { snap, meta: { builtAt: first.builtAt, schema: first.schema || null } };
  snapshotCache.set(uid, { at: Date.now(), value });
  return value;
}

// ---- Write requests ------------------------------------------------------
// A write tool queues a request, users/<uid>/agent/w_<hash>, and the app
// carries it out (see writes.js). These are never cached: a repeat and the
// writes still waiting must be seen at once.
export function writeStore(db, uid) {
  const col = db.collection('users').doc(uid).collection('agent');
  return {
    // Requests from the last WRITES_WINDOW_DAYS days, oldest first
    async listRecent() {
      const since = new Date(Date.now() - WRITES_WINDOW_DAYS * 86400000).toISOString();
      const qs = await col.where('createdAt', '>=', since).get();
      const out = [];
      qs.forEach(d => { const x = d.data(); if (x.kind === 'write') out.push({ ...x, id: d.id }); });
      return out.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.id.localeCompare(b.id));
    },
    async get(id) {
      const d = await col.doc(id).get();
      return d.exists ? { ...d.data(), id } : null;
    },
    // False when a request with this id is already there
    async create(id, doc) {
      try {
        await col.doc(id).create(doc);
        return true;
      } catch (e) {
        if (e && (e.code === 6 || e.code === 'already-exists' || /ALREADY_EXISTS/.test(e.message || ''))) return false;
        throw e;
      }
    }
  };
}
