// Firebase for saudithobe.best (JAMEEL AL HINDAM's own project)
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import { getFirestore, connectFirestoreEmulator, doc, getDoc, getDocs, collection } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';
import { getAuth, connectAuthEmulator } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
import { FIREBASE_CONFIG } from './config.js';

export const app = initializeApp(FIREBASE_CONFIG);
export const db = getFirestore(app);
export const auth = getAuth(app);
// local tests only (never on the real site)
if (location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
  connectFirestoreEmulator(db, '127.0.0.1', 8080);
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
}

export async function sha256(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}

// Riyadh time (UTC+3, no summer time); the shop's work day runs 05:00 → 05:00
export function riyadh(d = new Date()) { return new Date(d.getTime() + 3 * 3600e3).toISOString().replace('T', ' ').slice(0, 19); }
export function workDay(d = new Date()) { return new Date(d.getTime() + 3 * 3600e3 - 5 * 3600e3).toISOString().slice(0, 10); }

// ---------------------------------------------------------------- the shop PC's data sets (ds/NAME/c/*), downloaded only when they changed
// ShopSync writes ds/NAME { at } in the same batch as the changed pieces: the same "at" = the same rows. The rows are kept in memory
// and on the phone (IndexedDB), so a page opens with one small read per data set instead of the whole set every time.
const DSM = {}, DSP = {};
let idbP = null;
function idb() {
  if (!idbP) idbP = new Promise((res) => {
    try {
      const q = indexedDB.open('jameel-ds', 1);
      q.onupgradeneeded = () => q.result.createObjectStore('ds');
      q.onsuccess = () => res(q.result);
      q.onerror = () => res(null);
      q.onblocked = () => res(null);
    } catch (e) { res(null); }
  });
  return idbP;
}
async function idbGet(k) {
  const d = await idb(); if (!d) return null;
  return new Promise((res) => { try { const r = d.transaction('ds').objectStore('ds').get(k); r.onsuccess = () => res(r.result || null); r.onerror = () => res(null); } catch (e) { res(null); } });
}
async function idbPut(k, v) {
  const d = await idb(); if (!d) return;
  try { d.transaction('ds', 'readwrite').objectStore('ds').put(v, k); } catch (e) { }
}
// { rows, meta, at } – the same rows object while the set has not changed (read it, do not change it)
export function dsCached(name, fresh = 15000) {
  const m = DSM[name];
  if (m && Date.now() - m.t < fresh) return Promise.resolve(m);
  if (DSP[name]) return DSP[name];
  const p = (async () => {
    const meta = await getDoc(doc(db, 'ds', name));
    const md = meta.exists() ? meta.data() : {};
    const at = md.at && md.at.toMillis ? md.at.toMillis() : 0;
    if (at && m && m.at === at) { m.t = Date.now(); m.meta = md; return m; }
    if (at && !m) {
      const c = await idbGet(name);
      if (c && c.at === at && Array.isArray(c.rows)) return (DSM[name] = { at, rows: c.rows, meta: md, t: Date.now() });
    }
    const s = await getDocs(collection(db, 'ds', name, 'c'));
    let rows = [];
    s.forEach(x => { try { rows = rows.concat(JSON.parse(x.data().v)); } catch (e) { } });
    if (at) idbPut(name, { at, rows });
    return (DSM[name] = { at, rows, meta: md, t: Date.now() });
  })();
  DSP[name] = p;
  p.then(() => { delete DSP[name]; }, () => { delete DSP[name]; });
  return p;
}
