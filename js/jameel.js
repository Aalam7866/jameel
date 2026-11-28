// The "server" of JAMEEL's online pages, now on Firebase (was Code.gs on Google Apps Script).
// Same functions, same answers – Page.html / Order.html / Admin.html work unchanged.
// The shop PC (ShopSync) puts the data here and collects what the pages write.
import { db, sha256, riyadh, workDay } from './fb.js';
import {
  doc, getDoc, getDocs, setDoc, deleteDoc, collection, query, where, orderBy, limit, writeBatch, addDoc, updateDoc, serverTimestamp, runTransaction,
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';

const J = (s, d) => { try { return s ? JSON.parse(s) : d; } catch (e) { return d; } };
const tsStr = (ts) => ts && ts.toDate ? riyadh(ts.toDate()) : riyadh();
const orderKey = (s) => { const d = String(s || '').replace(/\D/g, ''); return d ? String(parseInt(d, 10)) : ''; };
const digits = (s) => String(s || '').replace(/\D/g, '');

// ================================================================ worker page (?t=TOKEN)
const cacheW = {};
// the worker's name as JAMEEL (TailorShop) has it now: renamed there → his link and the admin page show the new name.
// (w.name stays the link's own name: the rules check it on every transfer)
let empNames = null;
function empNameMap() {
  if (!empNames) empNames = dsRows('j_workers').then(rows => { const m = {}; rows.forEach(x => { const n = String(x.name || '').trim(); if (n) m[Number(x.emp_no)] = n; }); return m; }).catch(() => ({}));
  return empNames;
}
function shownName(v, m) {
  const k = String(v.kind || '').split(',').filter(Boolean)[0];
  const n = Number(empFor(v, k)) || 0;
  return (n > 0 && m[n]) || v.name || '';
}
async function worker(token) {
  token = String(token || '');
  if (!/^[0-9a-f]{32}$/.test(token)) return null;
  if (cacheW[token]) return cacheW[token];
  const [s, x] = await Promise.all([getDoc(doc(db, 'wk', token)), getDoc(doc(db, 'wkx', token)).catch(() => null)]);
  if (!s.exists()) return null;
  if (x && x.exists() && x.data().active === false) return null;   // blocked by the admin
  const d = s.data();
  return (cacheW[token] = { token, ...d, shown: shownName(d, await empNameMap()) });
}
export async function pageVars(token) {
  const w = await worker(token);
  const kinds = w ? w.kind.split(',').filter(Boolean) : [];
  return { ok: !!w, token: w ? token : '', name: w ? w.shown : '', kind: w ? kinds[0] : '',
           kinds, needPin: !!(w && w.pin),
           photo: w && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(w.photo || '') ? w.photo : '' };
}

// open orders + every worker's transfers the shop has not collected yet (the shop PC keeps them up to date)
// jdone/{entry id} = {tok, kind, o, q, fit}: a public note of each transfer (written beside wk/{tok}/e/{id}). It counts as
// pending only while that transfer is still 'new' (not taken by TailorShop); taken / deleted ones are cleared away.
async function addDone(pend) {
  let s;
  try { s = await getDocs(collection(db, 'jdone')); } catch (e) { return; }   // rules not published yet: as before
  const todo = [];
  s.forEach(x => { if (!pend[x.id]) todo.push(x); });
  await Promise.all(todo.slice(0, 300).map(async x => {
    const d = x.data();
    if (!/^[0-9a-f]{32}$/.test(String(d.tok || ''))) return deleteDoc(x.ref).catch(() => { });
    const e = await getDoc(doc(db, 'wk', d.tok, 'e', x.id)).catch(() => null);
    if (e && e.exists() && e.data().st === 'new') pend[x.id] = { id: x.id, kind: d.kind, o: d.o, q: d.q, fit: d.fit };
    else if (e) await deleteDoc(x.ref).catch(() => { });
  }));
}
async function space(w) {
  const s = await getDoc(doc(db, 'sp', w.s));
  const d = s.exists() ? s.data() : {};
  const orders = {};
  for (const r of J(d.rows, [])) {
    const n = (i) => Number(r[i]) || 0;
    orders[String(r[0])] = {
      CUT: n(1), STITCH: n(2), HINGE: n(4), MEASURE: n(6), ARRIVE: n(8), EMBROIDERY: n(13),
      total: { CUT: n(3), STITCH: n(3), HINGE: n(5), MEASURE: n(7), ARRIVE: n(9), EMBROIDERY: n(14) },
      fit: n(10) === 1, fitCut: n(11) === 1, fitDone: n(12) === 1,
    };
  }
  // pending: from the PC's list + my own new transfers (the PC may not have seen them yet)
  const pend = {};
  for (const p of J(d.pend, [])) pend[p.id] = p;
  const mine = await getDocs(query(collection(db, 'wk', w.token, 'e'), where('st', '==', 'new')));
  mine.forEach(x => { const e = x.data(); pend[x.id] = { id: x.id, kind: e.kind, o: e.o, q: e.q, fit: e.fit }; });
  // + every worker's finished work the shop has not taken yet (jdone): the next work opens even while the shop PC is off
  await addDone(pend);
  return { orders, pend: Object.values(pend) };
}
function pending(sp, kind) {
  const p = {};
  for (const e of sp.pend) if (e.kind === kind) p[String(e.o)] = (p[String(e.o)] || 0) + Number(e.q);
  return p;
}
function pendingFit(sp, kind) {
  const p = {};
  for (const e of sp.pend) if (e.kind === kind && Number(e.fit) === 1) p[String(e.o)] = true;
  return p;
}
function fitChoice(kind, o, od, fitCutPending, myFitPending) {
  if (!od.fit || myFitPending[o]) return '';
  if (kind === 'CUT') return od.fitCut ? '' : 'cut';
  // the cutter need not tick the fitting piece: once enough pieces are cut (checked by the caller) the tailor may finish it
  if (kind === 'STITCH') return od.fitDone ? '' : 'done';
  return '';
}
function cutAvail(o, od, cutPending, stitchPending) {
  const cut = od.total.CUT - od.CUT + (cutPending[o] || 0);
  const stitched = od.total.STITCH - od.STITCH + (stitchPending[o] || 0);
  return Math.max(0, cut - stitched);
}

function activeKindOf(w, ak) {
  const kinds = w.kind.split(',');
  return ak && kinds.includes(ak) ? ak : kinds[0];
}

async function orderInfo(token, order, ak) {
  const w = await worker(token), o = orderKey(order);
  if (!w || !o) return null;
  const kind = activeKindOf(w, ak);
  const sp = await space(w);
  const od = sp.orders[o];
  if (!od || !(od.total[kind] > 0)) return { order: o, found: false };
  const mine = pending(sp, kind);
  const left = Math.max(0, od[kind] - (mine[o] || 0));
  return {
    order: o, found: true, total: od.total[kind], left,
    cutAvail: kind === 'STITCH' ? cutAvail(o, od, pending(sp, 'CUT'), mine) : left,
    fit: fitChoice(kind, o, od, pendingFit(sp, 'CUT'), pendingFit(sp, kind)),
  };
}

async function today(w) {
  const r = await getDocs(query(collection(db, 'wk', w.token, 'e'), where('d', '==', workDay())));
  const out = [];
  r.forEach(x => { const e = x.data(); if (e.st !== 'deleted') out.push({ ts: e.ts ? e.ts.toMillis() : Date.now(), time: tsStr(e.ts).slice(11, 16), order: e.o, qty: e.q, fit: e.fit === 1 }); });
  out.sort((a, b) => b.ts - a.ts);
  return out.map(({ ts, ...x }) => x);
}
async function myToday(token) { const w = await worker(token); return w ? today(w) : []; }

async function waiting(token, ak) {
  const w = await worker(token);
  if (!w) return [];
  const kind = activeKindOf(w, ak);
  const sp = await space(w), p = pending(sp, kind), out = [];
  for (const o of Object.keys(sp.orders)) {
    const od = sp.orders[o], left = (od[kind] || 0) - (p[o] || 0);
    if (od.total[kind] > 0 && left > 0) out.push({ order: Number(o), left, total: od.total[kind] });
  }
  out.sort((a, b) => a.order - b.order);
  return out.slice(0, 500);
}

async function myStats(token, ak) {
  const w = await worker(token);
  if (!w) return null;
  const kind = activeKindOf(w, ak);
  // try kind-specific stats first (stats_HINGE, stats_EMBROIDERY), fall back to generic stats
  const ks = J(w['stats_' + kind], null);
  if (ks) return ks;
  return J(w.stats, null) || { months: [], work: [], alts: [] };
}

async function submit(token, rows, pin, ak, day) {
  const w = await worker(String(token || '').trim());
  if (!w) return { ok: false, msg: 'الرابط غير صالح – Link not valid' };
  const kind = activeKindOf(w, ak);
  const sp = await space(w);
  const orders = sp.orders, pend = pending(sp, kind), cutPend = pending(sp, 'CUT');
  const fitCutPend = pendingFit(sp, 'CUT'), myFitPend = pendingFit(sp, kind);
  const clean = [], errors = [], want = {}, fits = {};
  (rows || []).forEach(r => {
    const o = orderKey(r.order);
    if (!o) return;
    let fit = r.fit === true || r.fit === 1 || r.fit === 'true';
    // 0.5 = half a piece: two tailors made one piece together, each sends his half (TailorShop counts the piece when both are in)
    const q = Number(r.qty) === 0.5 && kind !== 'CUT' ? 0.5 : Math.floor(Number(r.qty)) || 0;
    if (q === 0.5) fit = false;
    if (q < 0 || q > 999 || (q === 0 && !fit)) { errors.push('طلب ' + o + ': العدد؟ / qty?'); return; }
    if (fit && fits[o]) fit = false;
    if (fit) fits[o] = true;
    const pcs = q + (fit ? 1 : 0);
    if (pcs === 0) return;
    want[o] = (want[o] || 0) + pcs;
    clean.push({ o, q: pcs, fit });
  });
  if (!clean.length && !errors.length) return { ok: false, msg: 'اكتب رقم طلب واحد على الأقل – Enter at least one order number' };
  for (const o of Object.keys(want)) {
    const od = orders[o];
    if (!od || !(od.total[kind] > 0)) { errors.push('طلب ' + o + ': غير موجود أو مكتمل – not found / finished'); continue; }
    const left = od[kind] - (pend[o] || 0);
    if (want[o] > left) errors.push('طلب ' + o + ': المتبقي ' + Math.max(0, left) + ' فقط – only ' + Math.max(0, left) + ' pcs left');
    else if (kind === 'STITCH') {
      const avail = cutAvail(o, od, cutPend, pend);
      if (want[o] > avail) errors.push('طلب ' + o + ': المقصوص ' + avail + ' فقط – only ' + avail + ' pcs cut');
    }
    if (fits[o]) {
      const c = fitChoice(kind, o, od, fitCutPend, myFitPend);
      // no fitting piece left to tick (none, already done, or already sent): the piece counts as a normal piece
      if (c !== 'cut' && c !== 'done') clean.forEach(x => { if (x.o === o) x.fit = false; });
    }
  }
  if (errors.length) return { ok: false, msg: 'لم يتم التحويل – Nothing saved:\n' + errors.join('\n') };
  const ph = w.pin ? await sha256('tspin:' + w.emp + ':' + String(pin || '').trim()) : null;
  const b = writeBatch(db), d = day || workDay(), notes = [];
  for (const c of clean) {
    const e = { emp: empFor(w, kind), name: w.name, kind, o: Number(c.o), q: c.q, fit: c.fit ? 1 : 0, st: 'new', ts: serverTimestamp(), d };
    if (ph) e.ph = ph;
    const ref = doc(collection(db, 'wk', w.token, 'e'));
    b.set(ref, e);
    notes.push([ref.id, { tok: w.token, kind, o: Number(c.o), q: c.q, fit: c.fit ? 1 : 0, at: serverTimestamp() }]);
  }
  try { await b.commit(); }
  catch (x) {
    if (w.pin && String(x.code || x.message).includes('permission')) return { ok: false, msg: 'الرقم السري غير صحيح – Wrong PIN', pin: true };
    throw x;
  }
  // the public note for the other workers' apps (best effort: the transfer itself is already saved)
  await Promise.all(notes.map(([id, n]) => setDoc(doc(db, 'jdone', id), n).catch(() => { })));
  return { ok: true, msg: 'تم التحويل ✔ Saved', today: await today(w) };
}

// ================================================================ karigar page (/karigar/?k=TOKEN) – the Diamond-style worker app
// A piece goes Cutting → Stitching; Embroidery as soon as stitching starts, Hinge once stitching is finished. "Start" keeps it in jwip (so nobody else takes it);
// "Finish" is the same transfer as the old page (wk/{token}/e, st:'new') that the shop PC imports.
export async function kVars(token) {
  const w = await worker(token);
  if (!w) return { ok: false };
  const r = await getDoc(doc(db, 'sys', 'rates')).catch(() => null);
  const rates = r && r.exists() ? r.data() : {};
  return { ok: true, name: w.shown, kinds: String(w.kind || '').split(',').filter(Boolean), needPin: !!w.pin,
           photo: /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(w.photo || '') ? w.photo : '',
           rates: Object.fromEntries(RATE_KINDS.map(k => [k, Number(rates[k]) || 0])) };
}
async function board(w) {
  const [sp, ws] = await Promise.all([space(w), getDocs(collection(db, 'jwip')).catch(() => null)]);
  const wip = {}, mine = [], half = {};
  if (ws) ws.forEach(x => {
    const d = x.data(), k = d.kind + ':' + d.o;
    wip[k] = (wip[k] || 0) + Number(d.q || 0) + (d.fit ? 1 : 0) + (d.half ? 0.5 : 0);
    if (d.token === w.token) mine.push({ id: x.id, kind: d.kind, o: d.o, q: Number(d.q || 0) + (d.half ? 0.5 : 0), half: !!d.half, fit: !!d.fit, at: d.at && d.at.toMillis ? d.at.toMillis() : 0,
      ss: Number(d.ss) || 0, sw: Number(d.sw) || 0 });
  });
  const pend = {};
  for (const e of sp.pend) { const k = e.kind + ':' + e.o; pend[k] = (pend[k] || 0) + Number(e.q); }
  return { sp, wip, pend, mine, half };
}
function availOf(b, kind, o) {
  const od = b.sp.orders[String(o)];
  if (!od || !(od.total[kind] > 0)) return null;
  const done = (k) => od.total[k] - od[k] + (b.pend[k + ':' + o] || 0);
  // a half piece already sent (by another tailor): only its other half is left (left = x.5)
  const hf = (od[kind] - (b.pend[kind + ':' + o] || 0)) % 1 ? 0.5 : 0;
  const left = Math.max(0, od[kind] - (b.pend[kind + ':' + o] || 0));
  let avail = left;
  const taken = (k) => done(k) + (b.wip[k + ':' + o] || 0);   // finished + started
  if (kind === 'STITCH' && od.total.CUT > 0) avail = Math.min(avail, done('CUT') - done('STITCH'));
  // embroidery: as soon as the tailor has started the piece (no need to wait for his Finish)
  if (kind === 'EMBROIDERY' && od.total.STITCH > 0) avail = Math.min(avail, Math.floor(taken('STITCH') + 1e-6) - done('EMBROIDERY'));
  // hinge: once the tailor has finished stitching (a whole piece: both halves of a shared piece)
  if (kind === 'HINGE' && od.total.STITCH > 0) avail = Math.min(avail, Math.floor(done('STITCH') + 1e-6) - done('HINGE'));
  const wip = b.wip[kind + ':' + o] || 0;
  return { o: Number(o), left, wip, half: hf, avail: Math.max(0, avail - wip), total: od.total[kind],
           cut: done('CUT'), cutT: od.total.CUT, sew: done('STITCH'), sewT: od.total.STITCH,
           fit: od.fit && !od.fitDone ? 1 : 0 };
}
export async function kOpen(token, kind) {
  const w = await worker(token);
  if (!w) return null;
  kind = activeKindOf(w, kind);
  const b = await board(w), list = [];
  for (const o of Object.keys(b.sp.orders)) { const a = availOf(b, kind, o); if (a && a.left > 0) list.push(a); }
  // finished on the link, not yet taken by the shop PC (TailorShop closed): shown as "done – waiting for the shop"
  const wait = [];
  try { (await getDocs(query(collection(db, 'wk', w.token, 'e'), where('st', '==', 'new')))).forEach(x => { const e = x.data(); if (e.kind === kind) wait.push({ o: Number(e.o), q: Number(e.q || 0) + (e.fit ? 1 : 0) }); }); } catch (e) { }
  return { kind, list, mine: b.mine.filter(x => x.kind === kind), wait };
}
// a tailor's summer / winter thobes of an order (jsew/{order} {s, w}): what tailors took (Start), less what they gave back
async function addSew(o, ds, dw) {
  if (!(ds || dw)) return;
  const ref = doc(db, 'jsew', String(o));
  let d = {}; try { const x = await getDoc(ref); if (x.exists()) d = x.data(); } catch (e) { }
  const v = { s: Math.max(0, Math.min(999, (Number(d.s) || 0) + ds)), w: Math.max(0, Math.min(999, (Number(d.w) || 0) + dw)), at: serverTimestamp() };
  try { await setDoc(ref, v); } catch (e) { }
}
// season {s, w}: the tailor chose summer / winter thobes (their sum = qty) – kept on his work in progress and in jsew
export async function kStart(token, kind, order, qty, fit, season) {
  const w = await worker(token);
  if (!w) return { ok: false, msg: 'الرابط غير صالح – Link not valid' };
  kind = activeKindOf(w, kind);
  // qty 0.5: half a piece – he makes it together with another tailor (or the half that is left of it)
  const half = Number(qty) === 0.5 && kind !== 'CUT';
  const o = orderKey(order), q = half ? 0 : Math.floor(Number(qty)) || 0;
  if (half) fit = false;
  const a = availOf(await board(w), kind, o);
  if (!a) return { ok: false, msg: 'طلب ' + o + ': غير موجود – not found' };
  const need = half ? 0.5 : q + (fit ? 1 : 0);
  if (q < 0 || need < 0.5) return { ok: false, msg: 'العدد؟ – qty?' };
  if (need > a.avail) return { ok: false, msg: 'طلب ' + o + ': المتاح ' + a.avail + ' فقط – only ' + a.avail + ' pcs free' };
  const ss = !half && season ? Math.max(0, Math.floor(Number(season.s) || 0)) : 0, sw = !half && season ? Math.max(0, Math.floor(Number(season.w) || 0)) : 0;
  const sea = ss + sw > 0 && ss + sw <= q;
  await addDoc(collection(db, 'jwip'), { token, name: String(w.shown || w.name || '').slice(0, 40), kind, o: Number(o), q, fit: fit ? 1 : 0, half: half ? 1 : 0, s: w.s || '', at: serverTimestamp(), ...(sea ? { ss, sw } : {}) });
  if (sea) await addSew(o, ss, sw);
  return { ok: true };
}
// cutting: no start – straight to the shop PC (as before)
export async function kDone(token, kind, order, qty, fit, pin) {
  const w = await worker(token);
  if (!w) return { ok: false, msg: 'الرابط غير صالح – Link not valid' };
  kind = activeKindOf(w, kind);
  const o = orderKey(order), q = Math.floor(Number(qty)) || 0;
  const a = availOf(await board(w), kind, o);
  if (!a) return { ok: false, msg: 'طلب ' + o + ': غير موجود – not found' };
  if (q + (fit ? 1 : 0) > a.avail) return { ok: false, msg: 'طلب ' + o + ': المتاح ' + a.avail + ' فقط – only ' + a.avail + ' pcs free' };
  return submit(token, [{ order: o, qty: q, fit: !!fit }], pin, kind);
}
// Hinge / Embroidery: work done on an earlier day that the worker forgot to send then – saved under that day
export const PAST_KINDS = ['HINGE', 'EMBROIDERY'];
export async function kPast(token, kind, order, qty, day, pin) {
  const w = await worker(token);
  if (!w) return { ok: false, msg: 'الرابط غير صالح – Link not valid' };
  kind = activeKindOf(w, kind);
  if (!PAST_KINDS.includes(kind)) return { ok: false, msg: 'للزرار والتطريز فقط – Hinge and embroidery only' };
  const today = workDay(), min = new Date(Date.parse(today + 'T00:00:00Z') - 60 * 864e5).toISOString().slice(0, 10);
  day = String(day || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day > today || day < min) return { ok: false, msg: 'التاريخ؟ آخر 60 يوماً فقط – Date? Last 60 days only' };
  const q = Math.floor(Number(qty)) || 0;
  if (q < 1) return { ok: false, msg: 'العدد؟ – qty?' };
  return submit(token, [{ order: orderKey(order), qty: q, fit: false }], pin, kind, day);
}
// Hinge / Embroidery: "this work was on another day" – a request the shop PC (ShopSync) applies to TailorShop's work list
export async function kDateFix(token, kind, order, qty, from, to, id) {
  const w = await worker(token);
  if (!w) return { ok: false, msg: 'الرابط غير صالح – Link not valid' };
  if (!PAST_KINDS.includes(kind) || !String(w.kind || '').split(',').includes(kind)) return { ok: false, msg: 'للزرار والتطريز فقط – Hinge and embroidery only' };
  const today = workDay(), min = new Date(Date.parse(today + 'T00:00:00Z') - 60 * 864e5).toISOString().slice(0, 10), re = /^\d{4}-\d{2}-\d{2}$/;
  from = String(from || ''); to = String(to || '');
  if (!re.test(from) || !re.test(to) || to > today || to < min) return { ok: false, msg: 'التاريخ؟ آخر 60 يوماً فقط – Date? Last 60 days only' };
  if (from === to) return { ok: false, msg: 'نفس التاريخ – Same date' };
  const key = 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  await setDoc(doc(db, 'wkx', w.token), { dfn: true, datefix: { [key]: { kind, o: Number(orderKey(order)) || 0, q: Math.floor(Number(qty)) || 0, from, to, id: String(id || ''), at: serverTimestamp() } } }, { merge: true });
  return { ok: true };
}
// "added by mistake": the worker gives back pieces of his own saved work (or of a transfer the shop has not taken yet);
// the shop PC (ShopSync) takes them off TailorShop's work list and writes it in the audit log
export async function kReturn(token, kind, order, qty, day, id) {
  const w = await worker(token);
  if (!w) return { ok: false, msg: 'الرابط غير صالح – Link not valid' };
  kind = String(kind || '').toUpperCase();
  if (!String(w.kind || '').split(',').includes(kind)) return { ok: false, msg: 'ليس عملك – not your work' };
  const o = Number(orderKey(order)) || 0, q = Math.round(Number(qty) * 2) / 2;
  if (!o) return { ok: false, msg: 'رقم الطلب؟ – Order no?' };
  if (!(q > 0) || q > 1000) return { ok: false, msg: 'العدد غير صحيح – wrong number' };
  const today = workDay(), min = new Date(Date.parse(today + 'T00:00:00Z') - 60 * 864e5).toISOString().slice(0, 10);
  day = String(day || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day > today || day < min) return { ok: false, msg: 'آخر 60 يوماً فقط – last 60 days only' };
  const key = 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  await setDoc(doc(db, 'wkx', w.token), { dfn: true, ret: { [key]: { kind, o, q, d: day, id: String(id || ''), at: serverTimestamp() } } }, { merge: true });
  return { ok: true };
}
// ---------------------------------------------------------------- duty time (Admin → Rates) and the time a piece of work took
// sys/duty {shifts: [["09:00","12:00"],["16:00","23:00"]]}; the time from Start to Finish is counted only inside the shifts
const DUTY_DEF = [['09:00', '12:00'], ['16:00', '23:00']];
let dutyCache = null;
async function dutyShifts() {
  if (dutyCache && Date.now() - dutyCache.t < 300000) return dutyCache.v;
  let v = DUTY_DEF;
  try { const s = await getDoc(doc(db, 'sys', 'duty')); const x = s.exists() && J(s.data().shifts, null); if (Array.isArray(x) && x.length) v = x; } catch (e) { }
  dutyCache = { t: Date.now(), v };
  return v;
}
// minutes between two moments that fall inside the duty shifts (Riyadh time, UTC+3, every day)
function dutyMinutes(a, b, shifts) {
  if (!(b > a)) return 0;
  const H = 3 * 3600000, mm = (t) => { const p = String(t).split(':'); return (+p[0] || 0) * 60 + (+p[1] || 0); };
  let tot = 0;
  for (let day = Math.floor((a + H) / 864e5) * 864e5 - H; day < b; day += 864e5) {
    for (const [f, t] of shifts) {
      let s1 = day + mm(f) * 60000, s2 = day + mm(t) * 60000;
      if (s2 <= s1) s2 += 864e5;   // a shift past midnight
      const x = Math.max(a, s1), y = Math.min(b, s2);
      if (y > x) tot += y - x;
    }
  }
  return Math.round(tot / 60000);
}
export async function kFinish(token, id, pin) {
  const w = await worker(token);
  if (!w) return { ok: false, msg: 'الرابط غير صالح – Link not valid' };
  const ref = doc(db, 'jwip', String(id)), s = await getDoc(ref);
  if (!s.exists() || s.data().token !== w.token) return { ok: false, msg: 'غير موجود – not found' };
  const x = s.data();
  const r = await submit(token, [{ order: x.o, qty: x.half ? 0.5 : x.q, fit: !x.half && !!x.fit }], pin, x.kind);
  if (r.ok) {
    // how long it took: Start → Finish, only the duty hours counted (admin → Work log)
    try {
      if (x.at && x.at.toMillis) {
        const st = x.at.toMillis(), en = Date.now();
        await addDoc(collection(db, 'wtime'), { tok: w.token, name: String(w.shown || w.name || '').slice(0, 40), kind: x.kind, o: Number(x.o) || 0,
          q: x.half ? 0.5 : (Number(x.q) || 0) + (x.fit ? 1 : 0), s: x.at, e: serverTimestamp(), m: dutyMinutes(st, en, await dutyShifts()), raw: Math.max(0, Math.round((en - st) / 60000)) });
      }
    } catch (e) { }
    await deleteDoc(ref);
  }
  return r;
}

export async function kGiveBack(token, id) {
  const w = await worker(token);
  if (!w) return { ok: false };
  const ref = doc(db, 'jwip', String(id)), s = await getDoc(ref);
  if (s.exists() && s.data().token === w.token) {
    const x = s.data();
    await deleteDoc(ref);
    if (Number(x.ss) || Number(x.sw)) await addSew(x.o, -(Number(x.ss) || 0), -(Number(x.sw) || 0));   // his summer / winter back
  }
  return { ok: true };
}
// TailorShop's own account of a worker (all his work: typed in the shop + imported from the links), sent by the shop PC:
// months [ym 'YYYY-MM', pcs, orders, alts, …, earned], work [date, order, qty] (last 3 months). stats_KIND = one kind only.
// the TailorShop employee a kind of work is saved under: a worker doing two kinds can be two employees there
// (ABDUL SATTAR = #6 Hinge + #7 Embroidery) – emps {HINGE: 6, EMBROIDERY: 7}; else his one emp
function empFor(w, kind) { const m = w && w.emps; const n = m && Number(m[kind]); return n > 0 ? n : w.emp; }
// a worker made on the admin page has no account of his own from the shop PC: take his employees' (their shop links carry it)
// the account of each kind comes from the TailorShop employee it is saved under: a worker made on the admin page keeps
// only an old copy of it, so his employees' own shop links (updated by the shop PC every sync) win
async function statsOf(v, token) {
  const kinds = String(v.kind || '').split(',').filter(Boolean);
  const emps = [...new Set(kinds.map(k => empFor(v, k)).filter(n => Number(n) > 0))];
  const own = v.stats || Object.keys(v).some(k => k.startsWith('stats_'));
  if (!emps.length) return shopStats(own ? v : {});
  const rows = await dsRows('j_workers').catch(() => []);
  const tokOf = (n) => (rows.find(x => Number(x.emp_no) === Number(n) && /^[0-9a-f]{32}$/.test(String(x.web_token || ''))) || {}).web_token;
  if (own && emps.every(n => !tokOf(n) || tokOf(n) === token)) return shopStats(v);   // his own shop link: already live
  const docs = {};
  await Promise.all(emps.map(async n => { const t = tokOf(n); if (t && t !== token) { const d = await getDoc(doc(db, 'wk', t)).catch(() => null); if (d && d.exists()) docs[n] = d.data(); } }));
  const kstats = {};
  for (const k of kinds) {
    const d = docs[empFor(v, k)];
    const x = (d && (J(d['stats_' + k], null) || J(d.stats, null))) || J(v['stats_' + k], null) || (kinds.length === 1 ? J(v.stats, null) : null);
    if (x) kstats[k] = { months: x.months || [], work: x.work || [] };
  }
  const one = kinds.length === 1 && kstats[kinds[0]];
  return { stats: one || { months: [], work: [] }, kstats: kinds.length > 1 ? kstats : {} };
}
function shopStats(v) {
  const kinds = String(v.kind || '').split(',').filter(Boolean), kstats = {};
  for (const k of kinds) { const x = J(v['stats_' + k], null); if (x) kstats[k] = { months: x.months || [], work: x.work || [] }; }
  const g = J(v.stats, null) || {};
  return { stats: { months: g.months || [], work: g.work || [] }, kstats };
}
const entryOf = (x) => { const e = x.data(); return { id: x.id, kind: e.kind, o: e.o, q: Number(e.q) || 0, fit: e.fit === 1, st: e.st, d: e.d || '', time: tsStr(e.ts).slice(11, 16) }; };
// a deduction, or (type 'paid') money already given to the worker – both lower what he still gets
// type 'bonus': his half of a piece he made with another tailor (that tailor has the same amount as a deduction)
// type 'half': half a piece (two tailors made it together) – q +0.5 (his half; the other half still open) or −0.5 (he finished
// the other half: the whole piece went to TailorShop under his name, the first tailor's half comes off it)
// a worker's pay (Admin → Workers → Salary): basic salary a month, target pieces a month, bonus for every piece over the target
const payOf = (xx) => ({ sal: Math.max(0, Number(xx && xx.sal) || 0), tgt: Math.max(0, Math.floor(Number(xx && xx.tgt) || 0)), bon: Math.max(0, Number(xx && xx.bon) || 0) });
const dedOf = (x) => { const d = x.data(); return { id: x.id, type: ['paid', 'bonus', 'half'].includes(d.type) ? d.type : 'ded', amount: Number(d.amount) || 0, reason: d.reason || '', order: d.order || '', date: d.date || '', ptok: d.ptok || '', pid: d.pid || '', q: Number(d.q) || 0, kind: d.kind || '' }; };
export async function kWork(token) {
  const w = await worker(token);
  if (!w) return null;
  const [a, e, d, xx] = await Promise.all([getDoc(doc(db, 'wk', w.token)), getDocs(query(collection(db, 'wk', w.token, 'e'), where('st', '==', 'new'))),
    getDocs(collection(db, 'wkx', w.token, 'ded')).catch(() => null), getDoc(doc(db, 'wkx', w.token)).catch(() => null)]);
  // date changes asked for, not applied by the shop PC yet
  const fx = xx && xx.exists() ? (xx.data().datefix || {}) : {};
  const fixes = Object.values(fx).map(f => ({ kind: f.kind, o: Number(f.o), from: f.from, to: f.to, id: f.id || '' }));
  // work given back (added by mistake), not applied by the shop PC yet
  const rt = xx && xx.exists() ? (xx.data().ret || {}) : {};
  const rets = Object.values(rt).map(f => ({ kind: f.kind, o: Number(f.o), q: Number(f.q) || 0, d: f.d, id: f.id || '' }));
  const pending = [], ded = [];
  e.forEach(x => pending.push(entryOf(x)));            // sent from the link, not in TailorShop yet
  if (d) d.forEach(x => ded.push(dedOf(x)));
  return { pending, ded, fixes, rets, pay: payOf(xx && xx.exists() ? xx.data() : {}), ...(await statsOf(a.exists() ? a.data() : w, w.token)) };
}

// ================================================================ online new-order page (?o=KEY)
async function pinHash(pin) { pin = String(pin || '').trim(); return pin ? sha256('tsorder:' + pin) : ''; }
async function gateVars(coll, key) {
  key = String(key || '').trim();
  if (!/^[0-9a-f]{32}$/.test(key)) return { ok: false, key: '', needPin: false, shop: '' };
  const s = await getDoc(doc(db, coll, key));
  if (!s.exists()) return { ok: false, key: '', needPin: false, shop: '' };
  return { ok: true, key, needPin: !!s.data().pin, shop: s.data().shop || '' };
}
export const orderVars = (key) => gateVars('okk', key);
export const adminVars = (key) => gateVars('akk', key);

const roots = {};
async function root(kind, key, pin) {   // ok/{R} or ak/{R}: found only with the right key + PIN
  key = String(key || '').trim();
  if (!/^[0-9a-f]{32}$/.test(key)) return null;
  const gate = await getDoc(doc(db, kind === 'ok' ? 'okk' : 'akk', key));
  if (!gate.exists()) return null;
  const ph = gate.data().pin ? await pinHash(pin) : '';
  const id = await sha256(kind + ':' + key + ':' + ph);
  if (roots[id]) return roots[id];
  const s = await getDoc(doc(db, kind, id));
  if (!s.exists()) return null;
  return (roots[id] = { id, ...s.data() });
}

async function oInit(key, pin) {
  const r = await root('ok', key, pin);
  if (!r) return { ok: false };
  const branches = (await branchList()).filter(b => b.k === 'shop' && b.on);
  const [items, emb] = await Promise.all([getDoc(doc(db, 'ok', r.id, 'd', 'items')), getDoc(doc(db, 'ok', r.id, 'd', 'emb'))]);
  const TH = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/;
  return {
    ok: true,
    emb: J(emb.exists() && emb.data().v, []).map(x => [Number(x[0]), String(x[1]), Number(x[2]) || 0, TH.test(String(x[3] || '')) ? String(x[3]) : '']),
    meta: J(r.meta, null), spec: J(r.spec, null),
    items: J(items.exists() && items.data().v, []).map(x => [Number(x[0]), String(x[1]), String(x[2]), String(x[3]), Number(x[4]) || 0, Number(x[5]) || 0]),
    branches,
  };
}
async function oImage(key, pin) {
  const r = await root('ok', key, pin);
  if (!r) return '';
  const n = Number(r.imgParts) || 0, parts = [];
  for (let i = 0; i < n; i++) parts.push(getDoc(doc(db, 'ok', r.id, 'd', 'img_' + i)));
  const s = (await Promise.all(parts)).map(x => x.exists() ? x.data().v : '').join('');
  return /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(s) ? s : '';
}
async function oPics(key, pin) {
  const r = await root('ok', key, pin);
  if (!r) return {};
  const n = Number(r.picParts) || 0, out = {};
  for (let i = 0; i < n; i++) {
    const s = await getDoc(doc(db, 'ok', r.id, 'd', 'pics_' + i));
    for (const [f, img] of J(s.exists() && s.data().v, [])) if (/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(String(img))) out[String(f)] = String(img);
  }
  return out;
}
const custCache = {};
async function customers(r) {
  if (custCache[r.id]) return custCache[r.id];
  const s = await getDocs(collection(db, 'ok', r.id, 'c'));
  const parts = [];
  s.forEach(x => parts.push([Number(x.id), J(x.data().v, [])]));
  parts.sort((a, b) => a[0] - b[0]);
  return (custCache[r.id] = parts.flatMap(p => p[1]));
}
async function oSearch(key, pin, q) {
  const r = await root('ok', key, pin);
  if (!r) return null;
  q = String(q || '').trim();
  const d = digits(q), out = [];
  if (d.length < 3 && q.length < 2) return [];
  const v = await customers(r);
  const byNo = /^#\s*\d+$/.test(q);
  const byMobile = !byNo && d.length >= 3 && /^[\d\s\-+]+$/.test(q);
  const tail = d.replace(/^0+/, '').replace(/^966/, '');
  const lower = q.toLowerCase();
  for (let i = v.length - 1; i >= 0 && out.length < 25; i--) {
    const no = String(v[i][0]), name = String(v[i][1]), mob = String(v[i][2]);
    let hit;
    if (byNo) hit = no === d;
    else if (byMobile) hit = (tail.length >= 3 && digits(mob).indexOf(tail) >= 0) || no === d;
    else hit = name.toLowerCase().indexOf(lower) >= 0;
    if (hit) out.push({ no: Number(no), name, mobile: mob, address: String(v[i][3] || ''), meas: String(v[i][4] || '').length > 2 });
  }
  return out;
}
async function oCustomer(key, pin, no) {
  const r = await root('ok', key, pin);
  if (!r) return null;
  for (const c of await customers(r))
    if (String(c[0]) === String(no))
      return { no: Number(c[0]), name: String(c[1]), mobile: String(c[2]), address: String(c[3] || ''),
               meas: String(c[4] || '').length > 2 ? J(String(c[4]), null) : null };
  return null;
}
async function mineList(r, br) {
  const s = await getDocs(query(collection(db, 'ok', r.id, 'o'), orderBy('ts', 'desc'), limit(120)));
  const day = riyadh().slice(0, 10), out = [];
  br = String(br || '');
  s.forEach(x => {
    const o = x.data(), t = tsStr(o.ts);
    if (String(o.br || '') !== br) return;   // a branch sees its own orders, the main shop its own
    if (out.length >= 40 || (t.slice(0, 10) !== day && o.st !== 'new')) return;
    out.push({ id: x.id, time: t.slice(11, 16), status: o.st, order_no: String(o.order_no || ''), invoice_no: String(o.invoice_no || ''),
               note: String(o.note || ''), by: String(o.by || ''), name: String(o.name || ''), pcs: String(o.pcs), total: String(o.total) });
  });
  return out;
}
async function oMine(key, pin, br) { const r = await root('ok', key, pin); return r ? mineList(r, br) : null; }
async function oSubmit(key, pin, order) {
  const r = await root('ok', key, pin);
  if (!r) return { ok: false, msg: 'الرقم السري غير صحيح – Wrong PIN', pin: true };
  const o = order || {}, c = o.customer || {};
  if (!(Number(c.no) > 0) && !String(c.name || '').trim()) return { ok: false, msg: 'اختر العميل أو اكتب اسمه – choose or add the customer' };
  const lines = (o.lines || []).filter(l => Number(l.qty) > 0);
  if (!lines.length) return { ok: false, msg: 'أضف قماش – add at least one fabric' };
  const json = JSON.stringify(o);
  if (json.length > 45000) return { ok: false, msg: 'الطلب كبير جداً – order too big' };
  const pcs = lines.reduce((a, l) => a + Number(l.qty), 0);
  let br = String(o.branch || '').trim().toUpperCase();
  if (br && !(await branchList()).some(b => b.c === br && b.k === 'shop' && b.on)) return { ok: false, msg: 'الفرع غير موجود – branch ' + br + ' is not in Admin → Branches' };
  const d = { ts: serverTimestamp(), st: 'new', data: json, by: String(o.by || '').slice(0, 40), name: String(c.name || '').slice(0, 60),
              pcs: Math.round(pcs * 100) / 100, total: Number(o.total) || 0 };
  if (br) d.br = br;
  await addDoc(collection(db, 'ok', r.id, 'o'), d);
  return { ok: true, list: await mineList(r, br) };
}
async function oDelete(key, pin, id, by, br) {
  const r = await root('ok', key, pin);
  if (!r) return { ok: false, msg: 'الرقم السري غير صحيح – Wrong PIN', pin: true };
  const ref = doc(db, 'ok', r.id, 'o', String(id));
  const s = await getDoc(ref);
  if (!s.exists()) return { ok: false, msg: 'الطلب غير موجود – not found' };
  const st = s.data().st;
  if (st === 'new' || st === 'error') await updateDoc(ref, { st: 'deleted' });
  else if (st === 'saved') await updateDoc(ref, { st: 'delreq', note: 'del:' + String(by || '').slice(0, 40) });
  return { ok: true, list: await mineList(r, br) };
}

// ================================================================ admin alerts page (?a=KEY)
async function actList(r) {
  const s = await getDocs(query(collection(db, 'ak', r.id, 'act'), orderBy('ts', 'desc'), limit(300)));
  const day = riyadh().slice(0, 10), out = [];
  s.forEach(x => {
    const a = x.data(), t = tsStr(a.ts);
    if (out.length >= 150 || (t.slice(0, 10) !== day && a.st !== 'new')) return;
    out.push({ id: x.id, time: t.slice(11, 16), status: a.st, receipt_no: String(a.receipt_no || ''), note: String(a.note || ''),
               by: String(a.by || ''), order_no: String(a.order_no), kind: a.kind, amount: Number(a.amount) || 0, qty: Number(a.qty) || 0 });
  });
  return out;
}
async function aFeed(key, pin) {
  const r = await root('ak', key, pin);
  if (!r) return null;
  // fresh copy of the alerts root (the PC rewrites "feed" every few seconds)
  const s = await getDoc(doc(db, 'ak', r.id));
  const feed = J(s.exists() && s.data().feed, { work: [], orders: [] });
  // the online orders straight from the order page (do not wait for the PC)
  let orders = feed.orders || [];
  if (r.r) {
    try { orders = await mineListAll(r.r); } catch (e) { }
  }
  const [acts, wip] = await Promise.all([actList(r), wipNow().catch(() => [])]);
  return { now: riyadh().slice(11, 16), work: feed.work || [], orders, acts, wip };
}
// who has which pieces in work right now (worker app: Start pressed, Finish not yet) – Admin → Today, top
async function wipNow() {
  const s = await getDocs(collection(db, 'jwip')), out = [];
  s.forEach(x => {
    const d = x.data(), at = d.at && d.at.toDate ? d.at.toDate() : null;
    out.push({ name: String(d.name || ''), kind: String(d.kind || '').toUpperCase(), o: String(d.o || ''), q: d.half ? 0.5 : (Number(d.q) || 0) + (d.fit ? 1 : 0),
               fit: !!d.fit, half: !!d.half, at: at ? riyadh(at).slice(0, 16) : '', ms: at ? at.getTime() : 0 });
  });
  return out;
}
async function mineListAll(okRoot) {
  const s = await getDocs(query(collection(db, 'ok', okRoot, 'o'), orderBy('ts', 'desc'), limit(300)));
  const day = riyadh().slice(0, 10), out = [];
  s.forEach(x => {
    const o = x.data(), t = tsStr(o.ts);
    if (out.length >= 200 || (t.slice(0, 10) !== day && o.st !== 'new')) return;
    out.push({ id: x.id, time: t.slice(11, 16), status: o.st, order_no: String(o.order_no || ''), invoice_no: String(o.invoice_no || ''),
               note: String(o.note || ''), by: String(o.by || ''), name: String(o.name || ''), pcs: String(o.pcs), total: String(o.total) });
  });
  return out;
}
async function aOrders(key, pin) {
  const r = await root('ak', key, pin);
  if (!r) return null;
  const s = await getDocs(collection(db, 'ak', r.id, 'ao'));
  const parts = [];
  s.forEach(x => parts.push([Number(x.id), J(x.data().v, [])]));
  parts.sort((a, b) => a[0] - b[0]);
  const rows = parts.flatMap(p => p[1]).map(x => x.map(v => String(v ?? '')));
  // a balance under 1 SAR (rounding) is not shown as due
  for (const x of rows) if (x.length > 14 && Math.abs(Number(x[14]) || 0) < 1) x[14] = '0';
  const pend = {};
  if (r.s) {
    const sp = await getDoc(doc(db, 'sp', r.s));
    for (const e of J(sp.exists() && sp.data().pend, [])) {
      const o = String(e.o);
      pend[o] = pend[o] || {};
      pend[o][e.kind] = (pend[o][e.kind] || 0) + (Number(e.q) || 0);
    }
  }
  // fitting pieces (بروفة): which orders have one, and how far it is (from the shop PC)
  const fit = {};
  try { (await dsRows('j_fit')).forEach(f => { fit[String(f.order_no)] = { status: f.status || '', done: f.done || '', sent: f.sent || '', checked: f.checked || '', delivered: f.delivered || '', date: f.date || '', qty: f.qty || '' }; }); } catch (e) { }
  // when the "order ready" WhatsApp went (JAMEEL's orders.ready_sent – also when sent from JAMEEL itself)
  const sent = {};
  // a balance only for orders with a Genix invoice – no invoice (free gift, not billed yet) → 0
  try {
    const noInv = new Set();
    const br = {};
    (await dsRows('j_orders')).forEach(o => { if (o.ready_sent) sent[String(o.order_no)] = String(o.ready_sent); if (!String(o.invoice_no ?? '').trim()) noInv.add(String(o.order_no)); if (o.branch) br[String(o.order_no)] = String(o.branch); });
    for (const x of rows) { if (x.length > 14 && noInv.has(String(x[0]))) x[14] = '0'; while (x.length < 16) x.push(''); x[16] = br[String(x[0])] || ''; }
  } catch (e) { }
  const [branches, fx, sw] = await Promise.all([branchList(), fxMap(), seasonMap(rows)]);
  return { rows, pending: pend, conf: J(r.aconf, null), fit, sent, branches, fx, sw };
}
async function aSearch(key, pin, q) {
  const all = await aOrders(key, pin);
  if (!all) return null;
  q = String(q || '').trim();
  if (!q) return [];
  const d = digits(q), lower = q.toLowerCase(), tail = d.replace(/^0+/, '').replace(/^966/, ''), only = /^[\d\s\-+]+$/.test(q), out = [];
  for (const v of all.rows) {
    if (out.length >= 30) break;
    const no = v[0], name = v[1], mob = v[2];
    const hit = only && no === d ? true : only ? tail.length >= 4 && digits(mob).indexOf(tail) >= 0 : name.toLowerCase().indexOf(lower) >= 0;
    if (!hit) continue;
    const N = (i) => Number(v[i]) || 0;
    out.push({ no, name, mobile: mob, booked: v[3], delivery: v[4], pcs: N(5), cut: N(6), stitched: N(7), hq: N(8), hd: N(9), eq: N(10), ed: N(11),
               delivered: N(12), ready: N(13) === 1, due: N(14), status: v[15], pending: all.pending[no] || {} });
  }
  out.sort((a, b) => (b.no === d) - (a.no === d));
  return out;
}
// one order as InvLink's order window shows it: invoice, total, paid and its payments (JAMEEL's data)
async function aOrderInfo(key, pin, order) {
  const r = await root('ak', key, pin);
  if (!r) return { ok: false, msg: 'الرقم السري غير صحيح – Wrong PIN', pin: true };
  const no = Number(orderKey(order));
  const [os, ps] = await Promise.all([dsRows('j_orders').catch(() => []), dsRows('j_payments').catch(() => [])]);
  const o = os.find(x => Number(x.order_no) === no);
  if (!o) return { ok: false, msg: 'طلب ' + no + ' غير موجود في جميل بعد – not in JAMEEL yet' };
  const pays = ps.filter(p => Number(p.order_no) === no).sort((a, b) => Number(a.id) - Number(b.id)).map(p => ({
    receipt: p.receipt_no || '', date: String(p.date || '').slice(0, 10), amount: Number(p.amount) || 0, method: p.method || '',
    status: p.status || p.kind || '', qty: Number(p.delivered_qty) || 0, after: p.balance_after == null ? '' : Number(p.balance_after) }));
  return { ok: true, invoice: o.invoice_no || '', total: Number(o.total) || 0, paid: Number(o.paid) || 0, pays };
}
async function aAct(key, pin, act) {
  const r = await root('ak', key, pin);
  if (!r) return { ok: false, msg: 'الرقم السري غير صحيح – Wrong PIN', pin: true };
  const a = act || {};
  const order = Number(orderKey(a.order)), kind = a.kind === 'DELIVER' ? 'DELIVER' : a.kind === 'PAY' ? 'PAY' : '';
  const amount = Math.round((Number(a.amount) || 0) * 100) / 100, qty = Math.floor(Number(a.qty) || 0);
  if (!order || !kind) return { ok: false, msg: 'طلب غير صحيح – bad request' };
  if (amount < 0 || amount > 1000000 || qty < 0 || qty > 999) return { ok: false, msg: 'المبلغ أو العدد غير صحيح – check the amount / pieces' };
  if (kind === 'PAY' && !(amount > 0)) return { ok: false, msg: 'اكتب المبلغ – enter the amount' };
  if (kind === 'DELIVER' && !(qty > 0)) return { ok: false, msg: 'اكتب عدد القطع – enter the pieces' };
  const clean = { order, kind, amount, method: String(a.method || '').slice(0, 40), ref: String(a.ref || '').slice(0, 80),
                  qty: kind === 'DELIVER' ? qty : 0, by: String(a.by || '').slice(0, 40), force: a.force === true };
  await addDoc(collection(db, 'ak', r.id, 'act'), {
    ts: serverTimestamp(), st: 'new', data: JSON.stringify(clean), by: clean.by, order_no: order, kind, amount, qty: clean.qty,
  });
  return { ok: true, acts: await actList(r) };
}

// ================================================================ admin: worker management (?a=KEY)
async function aWorkers(key, pin) {
  const r = await root('ak', key, pin);
  if (!r) return null;
  const s = await getDoc(doc(db, 'ak', r.id, 'd', 'workers'));
  const list = J(s.exists() && s.data().v, []);   // [{token, name, kind, active}]
  return list.filter(w => w.active !== false);
}
async function aAddWorker(key, pin, w) {
  const r = await root('ak', key, pin);
  if (!r) return { ok: false, msg: 'الرقم السري غير صحيح – Wrong PIN', pin: true };
  const name = String((w && w.name) || '').trim().slice(0, 40);
  const VALID = ['CUT','STITCH','HINGE','MEASURE','EMBROIDERY'];
  // accept comma-separated kinds (e.g. "HINGE,EMBROIDERY") or single kind
  const kinds = String((w && w.kind) || '').split(',').map(k => k.trim()).filter(Boolean);
  if (!name) return { ok: false, msg: 'اكتب اسم العامل – enter worker name' };
  if (!kinds.length || !kinds.every(k => VALID.includes(k))) return { ok: false, msg: 'اختر نوع العمل – choose work type' };
  const kind = kinds.join(',');
  // the TailorShop employee he is: the shop PC saves his work under this number (without it: "Employee 0 – not saved")
  const emps = {};
  for (const k of kinds) { const n = await shopEmp(w && w.emps ? w.emps[k] : w && w.emp); if (!n) return { ok: false, msg: 'اختر الموظف لكل عمل – choose the TailorShop employee for each work' }; emps[k] = n; }
  const emp = emps[kinds[0]];
  // generate 32-char hex token
  const buf = new Uint8Array(16);
  crypto.getRandomValues(buf);
  const token = [...buf].map(x => x.toString(16).padStart(2, '0')).join('');
  // create wk/{token} doc
  await setDoc(doc(db, 'wk', token), { name, kind, emp, emps, s: r.s });
  // update worker list in admin sub-doc
  const ref = doc(db, 'ak', r.id, 'd', 'workers');
  const s = await getDoc(ref);
  const list = J(s.exists() && s.data().v, []);
  list.push({ token, name, kind, active: true });
  await setDoc(ref, { v: JSON.stringify(list) });
  // return updated list so UI can refresh
  const updated = list.filter(x => x.active !== false);
  return { ok: true, token, list: updated, msg: 'تمت الإضافة ✔ Worker added' };
}
async function aDelWorker(key, pin, token) {
  const r = await root('ak', key, pin);
  if (!r) return { ok: false, msg: 'الرقم السري غير صحيح – Wrong PIN', pin: true };
  token = String(token || '').trim();
  if (!/^[0-9a-f]{32}$/.test(token)) return { ok: false, msg: 'رمز غير صالح – invalid token' };
  const ref = doc(db, 'ak', r.id, 'd', 'workers');
  const s = await getDoc(ref);
  const list = J(s.exists() && s.data().v, []);
  const idx = list.findIndex(w => w.token === token);
  if (idx < 0) return { ok: false, msg: 'العامل غير موجود – worker not found' };
  list[idx].active = false;
  await setDoc(ref, { v: JSON.stringify(list) });
  const updated = list.filter(x => x.active !== false);
  return { ok: true, list: updated, msg: 'تم الحذف ✔ Worker removed' };
}

// ---- admin: every worker (added here + the shop PC's) with phone / block / month work / deductions
// summer / winter pieces of each order: the صيفي / شتوي of its fabric lines in the InvProject order window (ShopSync data set i_osrv)
async function seasonMap(rows) {
  const want = new Set(rows.map(x => String(x[0]))), m = {};
  try {
    (await dsRows('i_osrv')).forEach(v => {
      const o = String(v.OrderId), q = Number(v.qty) || 0, n = String(v.season ?? v.name ?? '');
      if (!want.has(o) || !q) return;
      const k = /صيف|summer/i.test(n) ? 0 : /شت|winter/i.test(n) ? 1 : -1;
      if (k < 0) return;
      (m[o] = m[o] || [0, 0])[k] += q;
    });
  } catch (e) { }
  return m;
}
async function dsRows(name) {
  const s = await getDocs(collection(db, 'ds', name, 'c'));
  let all = []; s.forEach(x => { try { all = all.concat(JSON.parse(x.data().v)); } catch (e) { } });
  return all;
}
// TailorShop's employees (the shop PC sends them): every worker link must belong to one of them
async function shopEmp(v) {
  const n = Math.floor(Number(v)) || 0;
  if (n <= 0) return 0;
  const rows = await dsRows('j_workers').catch(() => []);
  return rows.some(x => Number(x.emp_no) === n) ? n : 0;
}
async function aShopEmployees(key, pin) {
  const r = await root('ak', key, pin);
  if (!r) return null;
  return (await dsRows('j_workers').catch(() => [])).filter(x => Number(x.active) !== 0)
    .map(x => ({ emp: Number(x.emp_no), name: String(x.name || ''), role: String(x.role || '') })).sort((a, b) => a.emp - b.emp);
}
async function aWorkersAll(key, pin, ym) {
  const r = await root('ak', key, pin);
  if (!r) return null;
  ym = /^\d{4}-\d{2}$/.test(String(ym || '')) ? ym : riyadh().slice(0, 7);
  const [s, shop, rt] = await Promise.all([getDoc(doc(db, 'ak', r.id, 'd', 'workers')), dsRows('j_workers').catch(() => []), getDoc(doc(db, 'sys', 'rates'))]);
  const seen = {}, list = [], shopNames = {};
  shop.forEach(x => { const n = String(x.name || '').trim(); if (n) shopNames[Number(x.emp_no)] = n; });
  for (const w of J(s.exists() && s.data().v, [])) if (w.active !== false && /^[0-9a-f]{32}$/.test(w.token || '')) { seen[w.token] = 1; list.push({ token: w.token, src: 'admin' }); }
  for (const w of shop) { const t = String(w.web_token || ''); if (/^[0-9a-f]{32}$/.test(t) && Number(w.active) && !seen[t]) { seen[t] = 1; list.push({ token: t, src: 'shop', role: w.role || '' }); } }
  const out = await Promise.all(list.map(async (w) => {
    const [a, x, e, d] = await Promise.all([getDoc(doc(db, 'wk', w.token)), getDoc(doc(db, 'wkx', w.token)).catch(() => null),
      getDocs(query(collection(db, 'wk', w.token, 'e'), where('st', '==', 'new'))).catch(() => null),
      getDocs(collection(db, 'wkx', w.token, 'ded')).catch(() => null)]);
    if (!a.exists()) return null;
    const v = a.data(), xx = x && x.exists() ? x.data() : {}, work = [], ded = [];
    if (e) e.forEach(y => work.push(entryOf(y)));       // pending: sent from the link, not in TailorShop yet
    if (d) d.forEach(y => ded.push(dedOf(y)));
    const kinds = String(v.kind || '').split(',').filter(Boolean);
    const emps = {}; kinds.forEach(k => { const n = empFor(v, k); if (typeof n === 'number' && n > 0) emps[k] = n; });
    return { token: w.token, src: w.src, name: shownName(v, shopNames), kind: v.kind || '', emp: typeof v.emp === 'number' && v.emp > 0 ? v.emp : 0, emps,
             linked: kinds.length > 0 && kinds.every(k => emps[k]) && (kinds.length === 1 || w.src === 'shop' || (v.emps && kinds.every(k => Number(v.emps[k]) > 0))), phone: xx.phone || '', active: xx.active !== false, hidden: xx.hidden === true, pay: payOf(xx),
             work, ded, ...(await statsOf(v, w.token)) };
  }));
  const rd = rt.exists() ? rt.data() : {};
  return { ym, rates: Object.fromEntries(RATE_KINDS.map(k => [k, Number(rd[k]) || 0])),
           list: out.filter(Boolean).sort((a, b) => a.name.localeCompare(b.name)) };
}
// who has an order's pieces in work right now (Start pressed on the worker app)
async function aOrderWip(key, pin, order) {
  const r = await root('ak', key, pin);
  if (!r) return null;
  const o = Number(orderKey(order));
  if (!o) return [];
  const s = await getDocs(query(collection(db, 'jwip'), where('o', '==', o))).catch(() => null), out = [];
  if (s) s.forEach(x => { const d = x.data(); out.push({ token: d.token, name: d.name || '', kind: d.kind, q: Number(d.q || 0) + (d.fit ? 1 : 0), fit: !!d.fit, d: d.at && d.at.toDate ? riyadh(d.at.toDate()).slice(0, 10) : '' }); });
  return out;
}
// one order: who has pieces in work now (worker app: Start, not finished) + the work done on it (JAMEEL's work log)
async function aOrderWork(key, pin, order) {
  const r = await root('ak', key, pin);
  if (!r) return null;
  const o = Number(orderKey(order));
  if (!o) return { wip: [], log: [] };
  const [wip, log] = await Promise.all([aOrderWip(key, pin, o).catch(() => []), dsRows('j_worklog').catch(() => [])]);
  return { wip: wip || [], log: log.filter(x => Number(x.order_no) === o).map(x => ({ d: String(x.date || '').slice(0, 10), k: String(x.kind || '').toUpperCase(), q: Number(x.qty) || 0, w: String(x.name || ('#' + x.emp_no)) })) };
}
async function aWorkerSave(key, pin, token, patch) {
  const r = await root('ak', key, pin);
  if (!r) return { ok: false, msg: 'الرقم السري غير صحيح – Wrong PIN', pin: true };
  if (!/^[0-9a-f]{32}$/.test(String(token || ''))) return { ok: false, msg: 'رمز غير صالح – invalid token' };
  const clean = {};
  if (patch && patch.phone !== undefined) clean.phone = digits(patch.phone).slice(-12);
  if (patch && patch.active !== undefined) clean.active = !!patch.active;
  if (patch && patch.hidden !== undefined) clean.hidden = !!patch.hidden;
  if (patch && patch.pay) {   // salary a month, target pieces a month, bonus a piece over the target (0 = none)
    const sal = Math.round((Number(patch.pay.sal) || 0) * 100) / 100, tgt = Math.floor(Number(patch.pay.tgt) || 0), bon = Math.round((Number(patch.pay.bon) || 0) * 100) / 100;
    if (sal < 0 || sal > 100000 || tgt < 0 || tgt > 10000 || bon < 0 || bon > 10000) return { ok: false, msg: 'قيمة غير صحيحة – value?' };
    clean.sal = sal; clean.tgt = tgt; clean.bon = bon;
  }
  // the work the worker does (role): on his link document; the admin page's own list follows
  if (patch && patch.kind !== undefined) {
    const VALID = ['CUT', 'STITCH', 'HINGE', 'MEASURE', 'EMBROIDERY'];
    const kinds = [...new Set(String(patch.kind || '').split(',').map(k => k.trim()).filter(Boolean))];
    if (!kinds.length || !kinds.every(k => VALID.includes(k))) return { ok: false, msg: 'اختر نوع العمل – choose work type' };
    await updateDoc(doc(db, 'wk', token), { kind: kinds.join(',') });
    delete cacheW[token];
    const ref = doc(db, 'ak', r.id, 'd', 'workers'), s2 = await getDoc(ref);
    const list = J(s2.exists() && s2.data().v, []);
    const it = list.find(w => w.token === token);
    if (it) { it.kind = kinds.join(','); await setDoc(ref, { v: JSON.stringify(list) }); }
  }
  // link to a TailorShop employee (workers added on this page before the link existed)
  if (patch && (patch.emp !== undefined || patch.emps !== undefined)) {
    const cur = await getDoc(doc(db, 'wk', token));
    const kinds = String(cur.exists() ? cur.data().kind : '').split(',').filter(Boolean);
    const emps = {};
    for (const k of kinds) {
      const n = await shopEmp(patch.emps ? patch.emps[k] : patch.emp);
      if (!n) return { ok: false, msg: 'اختر الموظف لكل عمل – choose the TailorShop employee for each work' };
      emps[k] = n;
    }
    await updateDoc(doc(db, 'wk', token), { emp: emps[kinds[0]], emps });
    delete cacheW[token];
  }
  if (!Object.keys(clean).length) return { ok: true };
  await setDoc(doc(db, 'wkx', token), clean, { merge: true });
  return { ok: true };
}
async function aDedAdd(key, pin, token, d) {
  const r = await root('ak', key, pin);
  if (!r) return { ok: false, msg: 'الرقم السري غير صحيح – Wrong PIN', pin: true };
  const amount = Math.round((Number(d && d.amount) || 0) * 100) / 100, reason = String((d && d.reason) || '').trim().slice(0, 200);
  if (!(amount > 0)) return { ok: false, msg: 'اكتب المبلغ – enter the amount' };
  const paid = d && d.type === 'paid';
  if (!reason && !paid) return { ok: false, msg: 'اكتب السبب – enter the reason' };
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(d.date || '')) ? d.date : riyadh().slice(0, 10);
  await addDoc(collection(db, 'wkx', token, 'ded'), { amount, reason: reason || 'دفعة – Paid', order: orderKey(d.order), date, type: paid ? 'paid' : 'ded', at: serverTimestamp() });
  return { ok: true };
}
// a piece two tailors made together: the one whose account has it (from) gives half its rate to the other (to)
async function aShareAdd(key, pin, d) {
  const r = await root('ak', key, pin);
  if (!r) return { ok: false, msg: 'الرقم السري غير صحيح – Wrong PIN', pin: true };
  const from = String(d && d.from || ''), to = String(d && d.to || ''), kind = String(d && d.kind || 'STITCH');
  const pcs = Math.round(Number(d && d.pcs) || 0), o = orderKey(d && d.order);
  if (!/^[0-9a-f]{32}$/.test(from) || !/^[0-9a-f]{32}$/.test(to) || from === to) return { ok: false, msg: 'اختر خياطين مختلفين – choose two different tailors' };
  if (!(pcs >= 1 && pcs <= 100)) return { ok: false, msg: 'عدد القطع؟ – pieces?' };
  if (!RATE_KINDS.includes(kind)) return { ok: false, msg: 'نوع العمل؟ – work?' };
  const rt = await getDoc(doc(db, 'sys', 'rates')), rate = rt.exists() ? Number(rt.data()[kind]) || 0 : 0;
  if (!(rate > 0)) return { ok: false, msg: 'لا يوجد سعر لهذا العمل – no rate for this work (Admin → Rates)' };
  const amount = Math.round(pcs * rate / 2 * 100) / 100, date = /^\d{4}-\d{2}-\d{2}$/.test(String(d.date || '')) ? d.date : riyadh().slice(0, 10);
  const fn = String(d.fromName || '').slice(0, 40), tn = String(d.toName || '').slice(0, 40), what = pcs + ' × ½';
  const a = doc(collection(db, 'wkx', from, 'ded')), b = doc(collection(db, 'wkx', to, 'ded')), bt = writeBatch(db);
  bt.set(a, { amount, type: 'ded', reason: '🤝 ' + what + ' مشترك مع ' + tn + ' – shared with ' + tn, order: o, date, ptok: to, pid: b.id, at: serverTimestamp() });
  bt.set(b, { amount, type: 'bonus', reason: '🤝 ' + what + ' مشترك مع ' + fn + ' – shared with ' + fn, order: o, date, ptok: from, pid: a.id, at: serverTimestamp() });
  await bt.commit();
  return { ok: true, amount };
}
// "thobe ready" WhatsApp message from the shop PC (ShopSync sends it with the PC's WhatsApp)
async function aWaReady(key, pin, order, by, type) {
  const r = await root('ak', key, pin);
  if (!r) return { ok: false, msg: 'الرقم السري غير صحيح – Wrong PIN', pin: true };
  const o = Number(orderKey(order));
  if (!o) return { ok: false, msg: 'رقم الطلب؟ – order?' };
  const t = ['sample', 'feedback'].includes(type) ? type : 'ready';
  const ref = await addDoc(collection(db, 'jobs'), { kind: 'wa_ready', t, st: 'new', ts: serverTimestamp(), order: o, by: String(by || '').slice(0, 40) });
  return { ok: true, id: ref.id };
}
async function aDueDate(key, pin, order, date, by) {
  const r = await root('ak', key, pin);
  if (!r) return { ok: false, msg: 'الرقم السري غير صحيح – Wrong PIN', pin: true };
  const o = Number(orderKey(order)), d = String(date || '').slice(0, 10);
  if (!o) return { ok: false, msg: 'رقم الطلب؟ – order?' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return { ok: false, msg: 'التاريخ؟ – date?' };
  const ref = await addDoc(collection(db, 'jobs'), { kind: 'due_date', st: 'new', ts: serverTimestamp(), order: o, date: d, by: String(by || '').slice(0, 40) });
  return { ok: true, id: ref.id };
}
async function aFitSet(key, pin, order, qty, date, by) {
  const r = await root('ak', key, pin);
  if (!r) return { ok: false, msg: 'الرقم السري غير صحيح – Wrong PIN', pin: true };
  const o = Number(orderKey(order)), q = Math.round(Number(qty)), d = String(date || '').slice(0, 10);
  if (!o) return { ok: false, msg: 'رقم الطلب؟ – order?' };
  if (!(q >= 0 && q <= 50)) return { ok: false, msg: 'عدد القطع؟ – pcs?' };
  if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) return { ok: false, msg: 'التاريخ؟ – date?' };
  const ref = await addDoc(collection(db, 'jobs'), { kind: 'fit_set', st: 'new', ts: serverTimestamp(), order: o, qty: q, date: d, by: String(by || '').slice(0, 40) });
  return { ok: true, id: ref.id };
}
async function aJob(key, pin, id) {
  const s = await getDoc(doc(db, 'jobs', String(id)));
  if (!s.exists()) return { st: 'gone' };
  const d = s.data();
  return { st: d.st, msg: d.msg || '', error: d.error || '' };
}
async function aDedDel(key, pin, token, id) {
  const r = await root('ak', key, pin);
  if (!r) return { ok: false, msg: 'الرقم السري غير صحيح – Wrong PIN', pin: true };
  // a shared piece: its other half (the other tailor's line) goes too
  const x = await getDoc(doc(db, 'wkx', String(token), 'ded', String(id))).catch(() => null);
  const pt = x && x.exists() ? String(x.data().ptok || '') : '', pi = x && x.exists() ? String(x.data().pid || '') : '';
  if (/^[0-9a-f]{32}$/.test(pt) && pi) await deleteDoc(doc(db, 'wkx', pt, 'ded', pi)).catch(() => { });
  // an open half piece: the piece is free again
  const hid = x && x.exists() ? String(x.data().hid || '') : '';
  if (hid) { const h = await getDoc(doc(db, 'half', hid)).catch(() => null); if (h && h.exists() && h.data().tok === String(token)) await deleteDoc(h.ref).catch(() => { }); }
  await deleteDoc(doc(db, 'wkx', String(token), 'ded', String(id)));
  return { ok: true };
}

// ================================================================ admin: work rates (?a=KEY)
const RATE_KINDS = ['CUT', 'STITCH', 'HINGE', 'MEASURE', 'EMBROIDERY'];
async function aRates(key, pin) {
  const r = await root('ak', key, pin);
  if (!r) return null;
  const s = await getDoc(doc(db, 'sys', 'rates'));
  const d = s.exists() ? s.data() : {};
  const rates = {};
  for (const k of RATE_KINDS) rates[k] = Number(d[k]) || 0;
  return { rates, updated: d.at && d.at.toDate ? riyadh(d.at.toDate()) : '' };
}
async function aSetRates(key, pin, rates) {
  const r = await root('ak', key, pin);
  if (!r) return { ok: false, msg: 'الرقم السري غير صحيح – Wrong PIN', pin: true };
  if (!rates || typeof rates !== 'object') return { ok: false, msg: 'بيانات غير صحيحة – invalid data' };
  const clean = { at: serverTimestamp() };
  for (const k of RATE_KINDS) {
    const v = Math.round((Number(rates[k]) || 0) * 100) / 100;
    if (v < 0 || v > 99999) return { ok: false, msg: k + ': المبلغ غير صحيح – invalid amount' };
    clean[k] = v;
  }
  await setDoc(doc(db, 'sys', 'rates'), clean, { merge: true });
  return { ok: true, msg: 'تم الحفظ ✔ Rates saved' };
}

// ================================================================ admin: workshop capacity (JAMEEL → Settings → Capacity)
// sys/capacity: the PC (ShopSync) publishes JAMEEL's values (src "pc"); a change here is written with src "web" and the
// PC puts it into JAMEEL's settings, then publishes it back (src "pc" = applied).
const CAP_KEYS = ['DailyCapacity', 'MarginDays', 'DayOff', 'DayOffType', 'DeliveryDays', 'DueSoonDays'];
const CAP_DAYS = ['None', 'Saturday', 'Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
const CAP_TYPES = ['Full day', 'Half day'];   // the day off: no work at all, or a half working day (half the capacity)
async function aCapacity(key, pin) {
  const r = await root('ak', key, pin);
  if (!r) return null;
  const s = await getDoc(doc(db, 'sys', 'capacity'));
  if (!s.exists()) return { have: false };
  const d = s.data(), v = {};
  for (const k of CAP_KEYS) v[k] = d[k] == null ? '' : String(d[k]);
  return { have: true, v, src: d.src || '', at: d.at && d.at.toDate ? riyadh(d.at.toDate()) : '' };
}
async function aSetCapacity(key, pin, v) {
  const r = await root('ak', key, pin);
  if (!r) return { ok: false, msg: 'الرقم السري غير صحيح – Wrong PIN', pin: true };
  if (!v || typeof v !== 'object') return { ok: false, msg: 'بيانات غير صحيحة – invalid data' };
  const clean = { src: 'web', at: serverTimestamp() };
  for (const k of CAP_KEYS) {
    if (k === 'DayOff') {
      const dd = String(v[k] || 'None');
      if (!CAP_DAYS.includes(dd)) return { ok: false, msg: 'يوم الإجازة غير صحيح – invalid day off' };
      clean[k] = dd;
      continue;
    }
    if (k === 'DayOffType') {
      const ty = String(v[k] || 'Full day');
      if (!CAP_TYPES.includes(ty)) return { ok: false, msg: 'نوع الإجازة غير صحيح – invalid day off type' };
      clean[k] = ty;
      continue;
    }
    const n = Number(v[k]);
    if (!Number.isInteger(n) || n < 0 || n > 999) return { ok: false, msg: k + ': رقم غير صحيح – invalid number' };
    clean[k] = String(n);
  }
  await setDoc(doc(db, 'sys', 'capacity'), clean);
  return { ok: true, msg: 'تم الحفظ ✔ يُطبق في الكمبيوتر خلال دقيقة – Saved, the shop PC applies it within a minute' };
}

// ================================================================ admin: duty time + work time
async function aDuty(key, pin) {
  const r = await root('ak', key, pin);
  if (!r) return null;
  dutyCache = null;
  return { shifts: await dutyShifts() };
}
// ---- branches: the shops and the factory – sys/branches {list: '[{c, n, ar, k, on}]'}. The main shop has no code (its orders
// have no branch); a branch's orders show as CODE-1250. Orders are booked on the order page opened with ?b=CODE.
const BR_RX = /^[A-Z][A-Z0-9]{0,4}$/;
function cleanBranches(list) {
  const out = [], seen = new Set();
  for (const b of Array.isArray(list) ? list : []) {
    const c = String(b && b.c || '').trim().toUpperCase();
    if (!BR_RX.test(c) || seen.has(c) || c === 'M') continue;
    seen.add(c);
    out.push({ c, n: String(b.n || '').trim().slice(0, 40), ar: String(b.ar || '').trim().slice(0, 40), k: b.k === 'factory' ? 'factory' : 'shop', on: b.on !== false,
               ph: String(b.ph || '').trim().slice(0, 20), ad: String(b.ad || '').trim().slice(0, 80), hr: String(b.hr || '').trim().slice(0, 50),
               cap: Math.max(0, Math.min(5000, Math.round(Number(b.cap) || 0))), pin: /^[0-9a-f]{64}$/.test(String(b.pin || '')) ? String(b.pin) : '',
               // the order taker's and the cashier's own PINs (their links ?r=o / ?r=c); without one they use the branch PIN
               po: /^[0-9a-f]{64}$/.test(String(b.po || '')) ? String(b.po) : '', pc: /^[0-9a-f]{64}$/.test(String(b.pc || '')) ? String(b.pc) : '' });
    if (out.length >= 20) break;
  }
  return out;
}
async function branchList() {
  try { const s = await getDoc(doc(db, 'sys', 'branches')); return cleanBranches(J(s.exists() && s.data().list, [])); } catch (e) { return []; }
}
// Admin → Branches: every shop's and the factory's figures (orders, pieces, ready, at the factory, sales, balance, late)
async function aBranches(key, pin) {
  const r = await root('ak', key, pin);
  if (!r) return null;
  const [list, os, fx] = await Promise.all([branchList(), dsRows('j_orders').catch(() => []), fxMap()]);
  const day = riyadh().slice(0, 10), dAgo = n => riyadh(new Date(Date.now() - n * 864e5)).slice(0, 10), d30 = dAgo(29), d14 = dAgo(13);
  const n = {}, st = {}, fac = { atPcs: 0, atOrders: 0, sentToday: 0, backToday: 0, by: {} };
  const S = c => st[c] || (st[c] = { act: 0, actPcs: 0, ready: 0, atF: 0, atFPcs: 0, today: 0, todayAmt: 0, todayPcs: 0, sales30: 0, orders30: 0, pcs30: 0, fac30: 0, due: 0, late: 0, spark: Array(14).fill(0) });
  for (const o of os) {
    const c = String(o.branch || ''), x = S(c), no = String(o.order_no), pcs = Number(o.pcs) || 0, given = Number(o.delivered_qty) || 0, f = fx[no];
    const bd = String(o.booking_date || '').slice(0, 10), dd = String(o.delivery_date || '').slice(0, 10), tot = Number(o.total) || 0;
    n[c] = (n[c] || 0) + 1;
    if (given < pcs) {
      x.act++; x.actPcs += pcs - given;
      if (Number(o.ready) === 1) x.ready++;
      if (dd && dd < day) x.late++;
      if (f && f.st === 'sent') { x.atF++; x.atFPcs += pcs - given; fac.atPcs += pcs - given; fac.atOrders++; fac.by[c] = (fac.by[c] || 0) + pcs - given; }
    }
    if (f && f.s && f.s.slice(0, 10) === day) fac.sentToday += pcs;
    if (f && f.st === 'back' && f.b && f.b.slice(0, 10) === day) fac.backToday += pcs;
    if (bd === day) { x.today++; x.todayAmt += tot; x.todayPcs += pcs; }
    if (bd >= d30 && bd <= day) { x.sales30 += tot; x.orders30++; x.pcs30 += pcs; if (f) x.fac30 += pcs; }
    if (bd >= d14 && bd <= day) x.spark[Math.round((Date.parse(bd) - Date.parse(d14)) / 864e5)] += tot;
    if (String(o.invoice_no ?? '').trim() && tot - (Number(o.paid) || 0) >= 1) x.due += tot - (Number(o.paid) || 0);
  }
  try { (await dsRows('j_alts')).forEach(a => { if (String(a.status || '') !== 'Delivered') { const x = S(String(a.branch || '')); x.alt = (x.alt || 0) + 1; if (String(a.ready_date || '').slice(0, 10) < day) x.altLate = (x.altLate || 0) + 1; } }); } catch (e) { }
  for (const c of Object.keys(st)) { st[c].sales30 = Math.round(st[c].sales30); st[c].due = Math.round(st[c].due); st[c].spark = st[c].spark.map(Math.round); }
  let okey = ''; try { okey = String(((await dsRows('j_links'))[0] || {}).OnlineOrderKey || ''); } catch (e) { }
  return { list, count: n, stats: st, factory: fac, today: day, okey: /^[0-9a-f]{32}$/.test(okey) ? okey : '' };
}
async function aSetBranches(key, pin, list) {
  const r = await root('ak', key, pin);
  if (!r) return { ok: false, msg: 'الرقم السري غير صحيح – Wrong PIN', pin: true };
  // a new branch PIN arrives as pinNew (digits) and is kept only as a hash; pinClear removes it
  const old = await branchList();
  for (const b of Array.isArray(list) ? list : []) {
    const c = String(b && b.c || '').trim().toUpperCase();
    if (b && b.pinClear) b.pin = '';
    else if (b && /^[0-9]{4,8}$/.test(String(b.pinNew || ''))) b.pin = await sha256('tsbranch:' + c + ':' + String(b.pinNew));
    else { const o = old.find(x => x.c === c); b.pin = o ? o.pin : ''; }
    for (const r of ['o', 'c']) {   // role PINs: pinNewO / pinNewC, pinClearO / pinClearC
      const R = r.toUpperCase(), f = 'p' + r;
      if (b && b['pinClear' + R]) b[f] = '';
      else if (b && /^[0-9]{4,8}$/.test(String(b['pinNew' + R] || ''))) b[f] = await sha256('tsbranch:' + c + ':' + r + ':' + String(b['pinNew' + R]));
      else if (b) { const o = old.find(x => x.c === c); b[f] = o ? o[f] : ''; }
    }
  }
  const v = cleanBranches(list);
  await setDoc(doc(db, 'sys', 'branches'), { list: JSON.stringify(v), at: serverTimestamp() });
  return { ok: true, list: v };
}
// ---- factory: where the thobes of an order are – jfx/{order_no} {st: 'sent' (at the factory) | 'back' (back at the shop) | 'none',
// s / sb: sent when, by whom · b / bb: back when, by whom · br: the order's branch}
async function fxMap() {
  const m = {};
  try {
    const s = await getDocs(query(collection(db, 'jfx'), where('at', '>=', new Date(Date.now() - 120 * 864e5))));
    s.forEach(x => { const d = x.data(); if (d.st === 'sent' || d.st === 'back') m[x.id] = { st: d.st, s: d.s ? riyadh(d.s.toDate()).slice(0, 16) : '', sb: d.sb || '', b: d.b ? riyadh(d.b.toDate()).slice(0, 16) : '', bb: d.bb || '' }; });
  } catch (e) { }
  return m;
}
async function fxSet(nos, st, by, brOf) {
  if (!['sent', 'back', 'none'].includes(st)) return { ok: false, msg: 'bad status' };
  const list = [...new Set((Array.isArray(nos) ? nos : [nos]).map(x => String(x).replace(/\D/g, '')).filter(Boolean))].slice(0, 200);
  if (!list.length) return { ok: false, msg: 'no order' };
  const b = writeBatch(db), who = String(by || '').slice(0, 40);
  for (const no of list) {
    const d = { st, at: serverTimestamp(), br: String(brOf[no] || '').slice(0, 6) };
    if (st === 'sent') { d.s = serverTimestamp(); d.sb = who; d.bb = ''; }
    if (st === 'back') { d.b = serverTimestamp(); d.bb = who; }
    b.set(doc(db, 'jfx', no), d, { merge: true });
  }
  await b.commit();
  return { ok: true, n: list.length, fx: await fxMap() };
}
async function brOfOrders() { const m = {}; try { (await dsRows('j_orders')).forEach(o => { m[String(o.order_no)] = String(o.branch || ''); }); } catch (e) { } return m; }
async function aFactory(key, pin, nos, st, by) {
  const r = await root('ak', key, pin);
  if (!r) return { ok: false, msg: 'الرقم السري غير صحيح – Wrong PIN', pin: true };
  return fxSet(nos, st, by || 'Admin', await brOfOrders());
}
// Admin → Deliveries → Fabric: every order that has a fabric (its barcode = InvProject TextCode, or a part of its name):
// InvProject's fabric lines (i_fabrics + i_textures), Jameel's order lines for orders made only in Jameel; customer from Jameel / InvProject
async function aFabric(key, pin, code, ord) {
  const r = await root('ak', key, pin);
  if (!r) return { ok: false, msg: 'الرقم السري غير صحيح – Wrong PIN', pin: true };
  // ord: search by order number instead (B2-1250 → 1250): that order with all its fabrics
  const on = ord ? String(code || '').trim().replace(/^.*-/, '').replace(/\D/g, '').replace(/^0+/, '') : '';
  if (ord && !on) return { ok: false, msg: 'اكتب رقم الطلب – Type the order number' };
  const q = ord ? '\u0000' : String(code || '').trim().toLowerCase(), digits = /^\d+$/.test(q);
  if (!q) return { ok: false, msg: 'اكتب الباركود – Type the barcode' };
  const [tx, fb, jl, jo, io, sv] = await Promise.all(['i_textures', 'i_fabrics', 'j_lines', 'j_orders', 'i_orders', 'i_osrv'].map(n => dsRows(n).catch(() => [])));
  const ids = new Map();   // TextId → fabric name
  tx.forEach(t => { if (String(t.TextCode ?? '').trim().toLowerCase() === q) ids.set(String(t.TextId), String(t.DescAr || '')); });
  let byName = false;
  if (!ids.size && !digits && q.length >= 3) { byName = true; tx.forEach(t => { if (String(t.DescAr || '').toLowerCase().includes(q)) ids.set(String(t.TextId), String(t.DescAr || '')); }); }
  const codeOf = new Map(tx.map(t => [String(t.TextId), String(t.TextCode ?? '').trim()]));
  const by = {};
  fb.forEach(f => { const t = String(f.TextId); if (ord ? String(f.OrderId) !== on : !ids.has(t)) return; const o = String(f.OrderId);
    const x = by[o] = by[o] || { o, qty: 0, fabric: String(f.name || ids.get(t)), code: codeOf.get(t) || '', t: new Set() }; x.qty += Number(f.qty) || 0; x.t.add(t); });
  jl.forEach(l => { if (String(l.source) !== 'IN') return; const c = String(l.code ?? '').trim().toLowerCase(), it = String(l.item || '');
    if (ord ? String(l.order_no) !== on : !(c === q || (byName && it.toLowerCase().includes(q)))) return; const o = String(l.order_no); if (by[o] && !by[o].j) return;
    const x = by[o] = by[o] || { o, qty: 0, fabric: it, code: String(l.code ?? ''), t: new Set(), j: true }; x.qty += Number(l.qty) || 0; });
  const seas = {}, sOf = {}; sv.forEach(v => { const o = String(v.OrderId); if (!by[o]) return; const n = String(v.season ?? ''), k = /صيف/.test(n) ? 's' : /شت/.test(n) ? 'w' : '';
    if (k) sOf[o + ':' + v.TextId] = k;
    if (k && by[o].t.has(String(v.TextId))) (seas[o] = seas[o] || { s: 0, w: 0 })[k] += Number(v.qty) || 0; });
  // every fabric of each order found (click on the order): name, barcode, thobes, summer / winter, customer's own fabric
  const allF = {};
  fb.forEach(f => { const o = String(f.OrderId); if (!by[o] || by[o].j) return; const t = String(f.TextId);
    (allF[o] = allF[o] || []).push({ name: String(f.name || ''), code: codeOf.get(t) || '', qty: Number(f.qty) || 0, season: sOf[o + ':' + t] || '', own: Number(f.Source) === 2, hit: ids.has(t) }); });
  jl.forEach(l => { const o = String(l.order_no); if (!by[o] || !by[o].j || !['IN', 'OUT'].includes(String(l.source))) return; const c = String(l.code ?? '').trim();
    (allF[o] = allF[o] || []).push({ name: String(l.item || ''), code: String(l.source) === 'IN' ? c : '', qty: Number(l.qty) || 0, season: '', own: String(l.source) === 'OUT', hit: c.toLowerCase() === q }); });
  const JO = new Map(jo.map(x => [String(x.order_no), x])), IO = new Map(io.map(x => [String(x.OrderId), x])), d10 = (v) => String(v || '').slice(0, 10);
  const list = Object.values(by).map(x => { const j = JO.get(x.o), i = IO.get(x.o);
    return { o: x.o, qty: x.qty, fabric: x.fabric, code: x.code, season: seas[x.o] || null, all: allF[x.o] || [], name: j ? j.customer_name : i ? i.CustomerNameAr : '', mobile: j ? j.mobile : i ? i.Mobile1 : '',
             booked: d10(j ? j.booking_date : i && i.OrderDate), delivery: d10(j ? j.delivery_date : i && i.ApptDate), pcs: j ? Number(j.pcs) || 0 : 0, given: j ? Number(j.delivered_qty) || 0 : 0,
             ready: j ? Number(j.ready) || 0 : 0, branch: j ? String(j.branch || '') : '', jameel: !!j }; });
  const names = [...new Set([...ids.values()].filter(Boolean))];
  if (ord) { const x = list[0] || null; if (x) { x.fabric = x.all.map(f => f.name).filter(Boolean).join(' · '); x.code = ''; }
    return { ok: true, byOrder: on, code: '', fabric: '', fabrics: x ? x.all.length : 0, list }; }
  return { ok: true, code: String(code || '').trim(), byName, fabric: names.slice(0, 3).join(' · ') || (list[0] && list[0].fabric) || '', fabrics: names.length, list };
}
// Admin → Deliveries → New customers: every month of InvProject – new customers (their first order that month), customers
// added (InsertDate), orders, customers who ordered, returning ones; and who the new ones were (name, mobile, first order)
async function aNewCustomers(key, pin) {
  const r = await root('ak', key, pin);
  if (!r) return { ok: false, msg: 'الرقم السري غير صحيح – Wrong PIN', pin: true };
  const [cu, io] = await Promise.all(['i_customers', 'i_orders'].map(n => dsRows(n).catch(() => [])));
  const mo = (d) => String(d || '').slice(0, 7), M = {}, first = {}, cnt = {}, per = {};   // per: customer → his orders
  const month = (m) => M[m] = M[m] || { m, nw: 0, reg: 0, orders: 0, act: new Set(), sales: 0 };
  io.forEach(o => {
    const c = String(o.CustomerID ?? '').trim(), d = String(o.OrderDate || '').slice(0, 10);
    if (!c || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return;
    cnt[c] = (cnt[c] || 0) + 1;
    (per[c] = per[c] || []).push([String(o.OrderId), d, Number(o.NetTotal) || 0]);
    const f = first[c]; if (!f || d < f.d || (d === f.d && Number(o.OrderId) < Number(f.o))) first[c] = { d, o: o.OrderId };
    const x = month(mo(d)); x.orders++; x.act.add(c); x.sales += Number(o.NetTotal) || 0;
  });
  Object.values(first).forEach(f => { month(mo(f.d)).nw++; });
  cu.forEach(c => { const d = String(c.InsertDate || '').slice(0, 10); if (/^\d{4}-\d{2}-\d{2}$/.test(d)) month(mo(d)).reg++; });
  const months = Object.values(M).sort((a, b) => b.m.localeCompare(a.m))
    .map(x => ({ m: x.m, nw: x.nw, reg: x.reg, orders: x.orders, act: x.act.size, ret: Math.max(0, x.act.size - x.nw), sales: Math.round(x.sales) }));
  const CU = new Map(cu.map(c => [String(c.CustomerID), c])), list = {};
  Object.keys(first).forEach(c => { const f = first[c], k = CU.get(c) || {};
    (list[mo(f.d)] = list[mo(f.d)] || []).push([c, String(k.CustomerNameAr || ''), String(k.Mobile1 || ''), String(f.o), f.d, cnt[c]]); });
  Object.values(list).forEach(a => a.sort((x, y) => x[4].localeCompare(y[4]) || Number(x[3]) - Number(y[3])));
  // the customers who came back most (2 orders or more): orders, money, first / last, orders per year, their orders (newest 40)
  const rep = Object.keys(per).filter(c => per[c].length >= 2).map(c => { const a = per[c].sort((x, y) => y[1].localeCompare(x[1]) || Number(y[0]) - Number(x[0])), k = CU.get(c) || {}, yr = {};
    a.forEach(x => { const y = x[1].slice(0, 4); yr[y] = (yr[y] || 0) + 1; });
    return [c, String(k.CustomerNameAr || ''), String(k.Mobile1 || ''), a.length, a[a.length - 1][1], a[0][1], Math.round(a.reduce((t, x) => t + x[2], 0)), yr, a.slice(0, 40).map(x => [x[0], x[1]])]; })
    .sort((x, y) => y[3] - x[3] || y[6] - x[6]).slice(0, 500);
  return { ok: true, months, list, rep, customers: cu.length, buyers: Object.keys(first).length };
}
// a shop's order page: its open orders (not all delivered) with where they are
async function oFactory(key, pin, br) {
  const r = await root('ok', key, pin);
  if (!r) return null;
  br = String(br || ''); const fx = await fxMap(), out = [];
  (await dsRows('j_orders')).forEach(o => {
    if (String(o.branch || '') !== br || !(Number(o.open) === 1 || (Number(o.delivered_qty) || 0) < (Number(o.pcs) || 0))) return;
    out.push({ no: String(o.order_no), name: String(o.customer_name || ''), pcs: Number(o.pcs) || 0, given: Number(o.delivered_qty) || 0, due: String(o.delivery_date || '').slice(0, 10), ready: Number(o.ready) || 0, fx: fx[String(o.order_no)] || null });
  });
  out.sort((a, b) => (a.due || '9').localeCompare(b.due || '9') || Number(a.no) - Number(b.no));
  return out.slice(0, 300);
}
async function oFactorySet(key, pin, nos, st, by, br) {
  const r = await root('ok', key, pin);
  if (!r) return { ok: false, msg: 'الرقم السري غير صحيح – Wrong PIN', pin: true };
  const brOf = await brOfOrders(); br = String(br || '');
  const mine = (Array.isArray(nos) ? nos : [nos]).filter(n => (brOf[String(n)] || '') === br);   // only this shop's orders
  if (!mine.length) return { ok: false, msg: 'ليس من طلبات هذا الفرع – not this shop\'s order' };
  const x = await fxSet(mine, st, by || (br ? 'Branch ' + br : 'Main shop'), brOf);
  return x.ok ? { ok: true, n: x.n, list: await oFactory(key, pin, br) } : x;
}
// Admin → Deliveries: the order in which orders are worked (↑ ↓), read by the worker app – sys/prio {o:'1242,1279,…'}
async function aPrio(key, pin) {
  const r = await root('ak', key, pin);
  if (!r) return null;
  const s = await getDoc(doc(db, 'sys', 'prio'));
  return { o: s.exists() ? String(s.data().o || '') : '' };
}
async function aSetPrio(key, pin, list) {
  const r = await root('ak', key, pin);
  if (!r) return { ok: false, msg: 'الرقم السري غير صحيح – Wrong PIN', pin: true };
  const v = (Array.isArray(list) ? list : []).map(x => String(x).replace(/\D/g, '')).filter(Boolean);
  const o = [...new Set(v)].slice(-700).join(',');
  await setDoc(doc(db, 'sys', 'prio'), { o, at: serverTimestamp() });
  return { ok: true };
}
async function aSetDuty(key, pin, shifts) {
  const r = await root('ak', key, pin);
  if (!r) return { ok: false, msg: 'الرقم السري غير صحيح – Wrong PIN', pin: true };
  const re = /^([01]\d|2[0-3]):[0-5]\d$/;
  const v = (Array.isArray(shifts) ? shifts : []).filter(x => Array.isArray(x) && x[0] && x[1]).map(x => [String(x[0]), String(x[1])]);
  if (!v.length || v.length > 4 || !v.every(x => re.test(x[0]) && re.test(x[1]) && x[0] !== x[1])) return { ok: false, msg: 'الوقت غير صحيح – invalid times' };
  await setDoc(doc(db, 'sys', 'duty'), { shifts: JSON.stringify(v), at: serverTimestamp() });
  dutyCache = null;
  return { ok: true, msg: 'تم الحفظ ✔ – Saved' };
}
async function aWorkTime(key, pin) {
  const r = await root('ak', key, pin);
  if (!r) return null;
  const s = await getDocs(query(collection(db, 'wtime'), orderBy('e', 'desc'), limit(3000))).catch(() => null), out = [];
  if (s) s.forEach(x => { const d = x.data(), st = d.s && d.s.toDate ? d.s.toDate() : null, en = d.e && d.e.toDate ? d.e.toDate() : null;
    out.push({ w: d.name || '', k: d.kind || '', o: String(d.o || ''), q: Number(d.q) || 0, s: st ? riyadh(st) : '', e: en ? riyadh(en) : '', m: Number(d.m) || 0, raw: Number(d.raw) || 0 }); });
  return out;
}

// ================================================================ admin: work log (who cut / stitched how many, when)
// ds/j_worklog = JAMEEL's work_log with the employee's name (ShopSync), ds/j_orders for the customer and the pieces
async function aWorkLog(key, pin) {
  const r = await root('ak', key, pin);
  if (!r) return null;
  const [log, orders] = await Promise.all([dsRows('j_worklog').catch(() => null), dsRows('j_orders').catch(() => [])]);
  const o = {};
  for (const x of orders) o[String(x.order_no)] = { n: String(x.customer_name || ''), p: Number(x.pcs) || 0, b: String(x.booking_date || '').slice(0, 10), d: String(x.delivery_date || '').slice(0, 10) };
  return { ok: !!log, log: (log || []).map(x => ({ d: String(x.date || '').slice(0, 10), o: String(x.order_no), k: String(x.kind || '').toUpperCase(), q: Number(x.qty) || 0, w: String(x.name || ('#' + x.emp_no)) })), o };
}

export const SERVER = {
  orderInfo, myToday, waiting, myStats, submit,
  oInit, oImage, oPics, oSearch, oCustomer, oMine, oSubmit, oDelete,
  aFeed, aOrders, aSearch, aAct, aRates, aSetRates, aCapacity, aSetCapacity, aWorkLog, aDuty, aSetDuty, aPrio, aSetPrio, aBranches, aSetBranches, aFactory, aFabric, aNewCustomers, oFactory, oFactorySet, aWorkTime,
  aWorkers, aAddWorker, aDelWorker, aWorkersAll, aWorkerSave, aDedAdd, aDedDel, aWaReady, aDueDate, aFitSet, aOrderInfo, aShareAdd, aJob, aOrderWip, aOrderWork, aShopEmployees,
};
