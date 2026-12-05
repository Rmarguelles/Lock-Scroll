// Tests for tools/firestore.rules, run against the Firestore emulator:
//   cd tools/rules-test && npm ci && npm test
// (needs Java; the first run downloads the emulator)
import { test, before, after, beforeEach } from 'node:test';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import {
  doc, getDoc, setDoc, updateDoc, deleteDoc, collection, getDocs, query, where, limit, writeBatch, serverTimestamp
} from 'firebase/firestore';

const OWNER = { uid: 'u_owner', email: 'owner@example.com' };
const MEMBER = { uid: 'u_member', email: 'member@example.com' };
const OUTSIDER = { uid: 'u_out', email: 'other.locksmith@example.com' };

let env;
before(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-lockscroll',
    firestore: { rules: readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8') }
  });
});
after(async () => { await env.cleanup(); });
beforeEach(async () => { await env.clearFirestore(); });

// A signed-in user, as Google sign-in gives them (email verified)
const as = (u, verified = true) => env.authenticatedContext(u.uid, { email: u.email, email_verified: verified }).firestore();
const anon = () => env.unauthenticatedContext().firestore();
const seed = fn => env.withSecurityRulesDisabled(ctx => fn(ctx.firestore()));
const team = (extra = []) => ({ ownerEmail: OWNER.email, authorizedUsers: [OWNER.email, ...extra], updatedAt: 'x' });
const sha = t => createHash('sha256').update(t).digest('hex');

// ---- Personal data -----------------------------------------------------
test('personal data: only its owner', async () => {
  await assertSucceeds(setDoc(doc(as(OWNER), 'users/u_owner/stores/stockData'), { json: '{}' }));
  await assertSucceeds(getDoc(doc(as(OWNER), 'users/u_owner/agent/view')));
  await assertFails(getDoc(doc(as(OUTSIDER), 'users/u_owner/stores/stockData')));
  await assertFails(setDoc(doc(as(OUTSIDER), 'users/u_owner'), { x: 1 }));
  await assertFails(getDoc(doc(anon(), 'users/u_owner')));
});

// ---- Team Sharing --------------------------------------------------------
test('no team yet: anyone signed in sees that, and can start one as its owner', async () => {
  const snap = await assertSucceeds(getDoc(doc(as(OUTSIDER), 'shared/config')));
  if (snap.exists()) throw new Error('should not exist');
  await assertFails(getDoc(doc(anon(), 'shared/config')));
  // Not as someone else, not without listing yourself, not unverified
  await assertFails(setDoc(doc(as(OUTSIDER), 'shared/config'), { ownerEmail: OWNER.email, authorizedUsers: [OWNER.email, OUTSIDER.email] }));
  await assertFails(setDoc(doc(as(OWNER), 'shared/config'), { ownerEmail: OWNER.email, authorizedUsers: [] }));
  await assertFails(setDoc(doc(as(OWNER, false), 'shared/config'), { ownerEmail: OWNER.email, authorizedUsers: [OWNER.email] }));
  // As the app does it
  await assertSucceeds(setDoc(doc(as(OWNER), 'shared/config'), { ownerEmail: OWNER.email, authorizedUsers: [OWNER.email], updatedAt: serverTimestamp() }));
});

test('team settings: members read them; only the owner changes or ends the team', async () => {
  await seed(db => setDoc(doc(db, 'shared/config'), team([MEMBER.email])));
  await assertSucceeds(getDoc(doc(as(OWNER), 'shared/config')));
  await assertSucceeds(getDoc(doc(as(MEMBER), 'shared/config')));
  // An outsider cannot see who is on the team, take it over or end it
  await assertFails(getDoc(doc(as(OUTSIDER), 'shared/config')));
  await assertFails(setDoc(doc(as(OUTSIDER), 'shared/config'), { ownerEmail: OUTSIDER.email, authorizedUsers: [OUTSIDER.email] }));
  await assertFails(deleteDoc(doc(as(OUTSIDER), 'shared/config')));
  // A member cannot add people or make themselves owner
  await assertFails(setDoc(doc(as(MEMBER), 'shared/config'), team([MEMBER.email, OUTSIDER.email])));
  await assertFails(updateDoc(doc(as(MEMBER), 'shared/config'), { ownerEmail: MEMBER.email }));
  await assertFails(deleteDoc(doc(as(MEMBER), 'shared/config')));
  // The owner adds and removes members (the app writes the whole document)
  await assertSucceeds(setDoc(doc(as(OWNER), 'shared/config'), { ...team([MEMBER.email, OUTSIDER.email]), updatedAt: serverTimestamp() }));
  await assertSucceeds(getDoc(doc(as(OUTSIDER), 'shared/config')));
  await assertSucceeds(setDoc(doc(as(OWNER), 'shared/config'), team([MEMBER.email])));
  // ...but cannot drop themselves or hand the team away here
  await assertFails(setDoc(doc(as(OWNER), 'shared/config'), { ownerEmail: OWNER.email, authorizedUsers: [MEMBER.email] }));
  await assertFails(setDoc(doc(as(OWNER), 'shared/config'), { ownerEmail: MEMBER.email, authorizedUsers: [OWNER.email, MEMBER.email] }));
  await assertSucceeds(deleteDoc(doc(as(OWNER), 'shared/config')));
});

test('team data: members only', async () => {
  await seed(db => setDoc(doc(db, 'shared/config'), team([MEMBER.email])));
  for (const u of [OWNER, MEMBER]) {
    await assertSucceeds(setDoc(doc(as(u), 'shared/data/stores/jobHistory'), { json: '[]' }));
    await assertSucceeds(getDoc(doc(as(u), 'shared/data/stores/jobHistory')));
    await assertSucceeds(setDoc(doc(as(u), 'shared/data'), { legacy: null }, { merge: true }));
    await assertSucceeds(getDocs(collection(as(u), 'shared/data/stores')));
  }
  await assertFails(getDoc(doc(as(OUTSIDER), 'shared/data/stores/jobHistory')));
  await assertFails(getDocs(collection(as(OUTSIDER), 'shared/data/stores')));
  await assertFails(setDoc(doc(as(OUTSIDER), 'shared/data/stores/customKeys'), { json: '[]' }));
  await assertFails(getDoc(doc(as(OUTSIDER), 'shared/data')));
  await assertFails(getDoc(doc(anon(), 'shared/data/stores/jobHistory')));
  // The member's email not verified by the sign-in provider: not a member
  await assertFails(getDoc(doc(as(MEMBER, false), 'shared/data/stores/jobHistory')));
  // Other documents under shared are closed
  await assertFails(setDoc(doc(as(OWNER), 'shared/other'), { x: 1 }));
});

test('team data: an email with capitals still matches the lower-case list', async () => {
  await seed(db => setDoc(doc(db, 'shared/config'), team([MEMBER.email])));
  const db = env.authenticatedContext('u_m2', { email: 'Member@Example.com', email_verified: true }).firestore();
  await assertSucceeds(getDoc(doc(db, 'shared/data/stores/jobHistory')));
});

test('team data: with the team ended, nobody reaches it through the app', async () => {
  await assertFails(getDoc(doc(as(OWNER), 'shared/data/stores/jobHistory')));
});

test('a sync uploads many stores in one batch: personal and team together', async () => {
  await seed(db => setDoc(doc(db, 'shared/config'), team([MEMBER.email])));
  const db = as(MEMBER);
  const batch = writeBatch(db);
  for (const n of ['stockData', 'stockLocations', 'agentWriteLog']) batch.set(doc(db, 'users/u_member/stores/' + n), { json: '{}' });
  for (let i = 0; i < 60; i++) batch.set(doc(db, 'shared/data/stores/store' + i), { json: '[]' });
  batch.set(doc(db, 'shared/data'), { legacy: null }, { merge: true });
  await assertSucceeds(batch.commit());
  // One team write an outsider slips in fails the whole batch
  const out = as(OUTSIDER);
  const bad = writeBatch(out);
  bad.set(doc(out, 'users/u_out/stores/stockData'), { json: '{}' });
  bad.set(doc(out, 'shared/data/stores/customKeys'), { json: '[]' });
  await assertFails(bad.commit());
});

// ---- Agent access links ------------------------------------------------
test('agent links: owner only', async () => {
  await assertSucceeds(setDoc(doc(as(OWNER), 'agentTokens/h1'), { uid: OWNER.uid, email: OWNER.email, name: 'Grok', canWrite: true, createdAt: 'x' }));
  await assertFails(setDoc(doc(as(OUTSIDER), 'agentTokens/h2'), { uid: OWNER.uid, name: 'Grok', createdAt: 'x' }));
  await assertSucceeds(getDoc(doc(as(OWNER), 'agentTokens/h1')));
  await assertFails(getDoc(doc(as(OUTSIDER), 'agentTokens/h1')));
  await assertFails(updateDoc(doc(as(OWNER), 'agentTokens/h1'), { canWrite: false }));
});

// ---- Import inbox --------------------------------------------------------
const TOKEN = 'lns_inbox_test_' + 'A'.repeat(43);
const batchDoc = (over = {}) => ({ token: TOKEN, owner: OWNER.uid, source: 'Your Car Key Guys', batchLabel: 'b-1', payload: '{"keys":[]}', ...over });

test('inbox tokens: made, seen and revoked by their owner only', async () => {
  await assertSucceeds(setDoc(doc(as(OWNER), 'inboxTokens/' + sha(TOKEN)), { uid: OWNER.uid, name: 'Grok', createdAt: 'x' }));
  await assertFails(setDoc(doc(as(OUTSIDER), 'inboxTokens/' + sha('other')), { uid: OWNER.uid, name: 'x', createdAt: 'x' }));
  await assertFails(setDoc(doc(as(OWNER), 'inboxTokens/' + sha('t2')), { uid: OWNER.uid, name: 'x', createdAt: 'x', token: 'plain' }));
  await assertSucceeds(getDocs(query(collection(as(OWNER), 'inboxTokens'), where('uid', '==', OWNER.uid))));
  await assertFails(getDocs(query(collection(as(OUTSIDER), 'inboxTokens'), where('uid', '==', OWNER.uid))));
  await assertFails(getDocs(collection(as(OUTSIDER), 'inboxTokens')));
  await assertFails(updateDoc(doc(as(OWNER), 'inboxTokens/' + sha(TOKEN)), { name: 'y' }));
  await assertFails(deleteDoc(doc(as(OUTSIDER), 'inboxTokens/' + sha(TOKEN))));
  await assertSucceeds(deleteDoc(doc(as(OWNER), 'inboxTokens/' + sha(TOKEN))));
});

test('inbox: a live token drops a batch off for its owner, nothing else', async () => {
  await seed(db => setDoc(doc(db, 'inboxTokens/' + sha(TOKEN)), { uid: OWNER.uid, name: 'Grok', createdAt: 'x' }));
  // The extractor posts without signing in (Firestore REST)
  await assertSucceeds(setDoc(doc(anon(), 'importInbox/b1'), batchDoc()));
  await assertSucceeds(setDoc(doc(anon(), 'importInbox/b2'), { token: TOKEN, owner: OWNER.uid, payload: '{}' }));
  // Wrong token, the old public token, someone else's inbox, extra fields, too big
  await assertFails(setDoc(doc(anon(), 'importInbox/x1'), batchDoc({ token: 'lns_inbox_wrong' })));
  await assertFails(setDoc(doc(anon(), 'importInbox/x2'), batchDoc({ token: 'lns_inbox_the_old_token_once_written_in_the_rules' })));
  await assertFails(setDoc(doc(anon(), 'importInbox/x3'), batchDoc({ owner: OUTSIDER.uid })));
  await assertFails(setDoc(doc(anon(), 'importInbox/x4'), { token: TOKEN, payload: '{}' }));
  await assertFails(setDoc(doc(anon(), 'importInbox/x5'), batchDoc({ extra: 'x' })));
  await assertFails(setDoc(doc(anon(), 'importInbox/x6'), batchDoc({ payload: 'x'.repeat(900001) })));
  // Batches cannot be changed or read back by the sender
  await assertFails(setDoc(doc(anon(), 'importInbox/b1'), batchDoc({ payload: '{"changed":1}' })));
  await assertFails(getDoc(doc(anon(), 'importInbox/b1')));
  // The owner reads (as the app asks: their own batches) and clears them
  const mine = await assertSucceeds(getDocs(query(collection(as(OWNER), 'importInbox'), where('owner', '==', OWNER.uid), limit(50))));
  if (mine.size !== 2) throw new Error('expected 2 batches, got ' + mine.size);
  await assertSucceeds(deleteDoc(doc(as(OWNER), 'importInbox/b1')));
  // Nobody else reads or clears them, and nobody lists the whole inbox
  await assertFails(getDocs(query(collection(as(OUTSIDER), 'importInbox'), where('owner', '==', OWNER.uid))));
  await assertFails(getDocs(collection(as(OWNER), 'importInbox')));
  await assertFails(getDoc(doc(as(OUTSIDER), 'importInbox/b2')));
  await assertFails(deleteDoc(doc(as(OUTSIDER), 'importInbox/b2')));
  // A revoked token stops new batches
  await seed(db => deleteDoc(doc(db, 'inboxTokens/' + sha(TOKEN))));
  await assertFails(setDoc(doc(anon(), 'importInbox/b3'), batchDoc()));
});

test('everything else is closed', async () => {
  await assertFails(setDoc(doc(as(OWNER), 'misc/x'), { a: 1 }));
  await assertFails(getDoc(doc(as(OWNER), 'misc/x')));
});
