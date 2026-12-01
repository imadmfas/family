// السلة العراقية — قائمة مشتريات مشتركة لعائلة واحدة
import { Capacitor } from '@capacitor/core';
import { FirebaseAuthentication } from '@capacitor-firebase/authentication';
import { FirebaseMessaging } from '@capacitor-firebase/messaging';
import { initializeApp } from 'firebase/app';
import {
  getAuth, initializeAuth, indexedDBLocalPersistence, browserPopupRedirectResolver,
  GoogleAuthProvider, signInWithPopup, signInWithCredential, onAuthStateChanged, signOut, connectAuthEmulator,
  reauthenticateWithCredential, reauthenticateWithPopup, deleteUser,
} from 'firebase/auth';
import {
  initializeFirestore, persistentLocalCache, persistentSingleTabManager,
  doc, collection, getDoc, setDoc, updateDoc, deleteDoc, addDoc, onSnapshot,
  query, orderBy, limit, where, writeBatch, getDocs, serverTimestamp, arrayUnion, arrayRemove, deleteField, connectFirestoreEmulator,
} from 'firebase/firestore';
import { firebaseConfig, isConfigured, notifyUrl } from './firebase-config.js';
import { CATEGORIES, ROLES, MAX_MEMBERS, categoryById, itemIcon } from './catalog.js';

const native = Capacitor.isNativePlatform();
const $app = document.getElementById('app');

// ───────────────────────── أدوات عامة ─────────────────────────
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const timeFmt = new Intl.DateTimeFormat('ar-IQ', { hour: 'numeric', minute: '2-digit' });
const dayFmt = new Intl.DateTimeFormat('ar-IQ', { weekday: 'long', day: 'numeric', month: 'long' });
const fullFmt = new Intl.DateTimeFormat('ar-IQ', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

function toDate(ts) {
  if (!ts) return new Date();
  if (ts.toDate) return ts.toDate();
  return new Date(ts);
}

function when(ts) {
  const d = toDate(ts);
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diffDays = Math.floor((start - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000);
  if (diffDays === 0) return `اليوم، ${timeFmt.format(d)}`;
  if (diffDays === 1) return `أمس، ${timeFmt.format(d)}`;
  return `${dayFmt.format(d)}، ${timeFmt.format(d)}`;
}

function toast(text, kind = '') {
  const t = document.createElement('div');
  t.className = `toast ${kind}`;
  t.textContent = text;
  document.body.appendChild(t);
  requestAnimationFrame(() => t.classList.add('show'));
  setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 400); }, 3200);
}

function sheet(html, onMount, onClose) {
  const wrap = document.createElement('div');
  wrap.className = 'sheet-wrap';
  wrap.innerHTML = `<div class="sheet" role="dialog">${html}</div>`;
  document.body.appendChild(wrap);
  requestAnimationFrame(() => wrap.classList.add('open'));
  let closed = false;
  const close = () => {
    if (closed) return; closed = true;
    wrap.classList.remove('open'); setTimeout(() => wrap.remove(), 250); onClose?.();
  };
  wrap.addEventListener('click', (e) => { if (e.target === wrap || e.target.closest('[data-close]')) close(); });
  onMount?.(wrap.querySelector('.sheet'), close);
  return close;
}

function ask(title, text, okLabel = 'نعم', danger = false) {
  return new Promise((resolve) => {
    let ok = false;
    sheet(`
      <h3>${esc(title)}</h3>
      <p class="muted">${esc(text)}</p>
      <div class="row gap">
        <button class="btn ${danger ? 'danger' : 'primary'} grow" data-ok>${esc(okLabel)}</button>
        <button class="btn ghost grow" data-close>إلغاء</button>
      </div>`, (el, close) => {
      el.querySelector('[data-ok]').onclick = () => { ok = true; close(); };
    }, () => resolve(ok));
  });
}

function randomCode() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const arr = new Uint32Array(6);
  crypto.getRandomValues(arr);
  return Array.from(arr, (n) => abc[n % abc.length]).join('');
}
const prettyCode = (c) => (c ? `${c.slice(0, 3)}-${c.slice(3)}` : '');
const cleanCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function roleOptions(selected) {
  return ROLES.map((r) => `<option ${r === selected ? 'selected' : ''}>${esc(r)}</option>`).join('');
}

// ───────────────────────── الإعداد ─────────────────────────
if (!isConfigured) {
  $app.innerHTML = `
    <div class="center-screen">
      <div class="logo-big">🧺</div>
      <h1>السلة العراقية</h1>
      <p class="muted">لم تُضبط إعدادات Firebase بعد. ضع إعدادات المشروع في الملف <b>src/firebase-config.js</b> ثم أعد البناء.</p>
    </div>`;
  throw new Error('Firebase config missing');
}

const fbApp = initializeApp(firebaseConfig);
const auth = native
  ? initializeAuth(fbApp, { persistence: indexedDBLocalPersistence })
  : getAuth(fbApp);
const db = initializeFirestore(fbApp, {
  localCache: persistentLocalCache({ tabManager: persistentSingleTabManager() }),
});


// وضع الاختبار المحلي فقط (مشاريع demo- على المحاكي)
if (firebaseConfig.projectId.startsWith('demo-')) {
  connectAuthEmulator(auth, 'http://localhost:9099', { disableWarnings: true });
  connectFirestoreEmulator(db, 'localhost', 8080);
  window.__testLogin = (sub, email, name) => signInWithCredential(auth, GoogleAuthProvider.credential(JSON.stringify({ sub, email, name, email_verified: true })));
}

// ───────────────────────── الحالة ─────────────────────────
const S = {
  user: null,          // مستخدم Firebase
  profile: null,       // users/{uid}
  family: null,        // families/{fid}
  items: [],
  custom: [],
  events: [],
  requests: [],
  tab: localStorage.getItem('tab') || 'list',
  addCat: CATEGORIES[0].id,
  sessionStart: Date.now(),
  pushToken: null,
};
let unsubs = [];
let profileUnsub = null;
let requestUnsub = null;

function clearFamilySubs() { unsubs.forEach((u) => u()); unsubs = []; S.watchingRequests = false; S.requests = []; }

const isAdmin = () => !!S.family?.members?.[S.user?.uid]?.admin;
const memberCount = () => Object.keys(S.family?.members || {}).length;
const myName = () => S.family?.members?.[S.user.uid]?.name || S.profile?.name || 'أحد أفراد العائلة';
const FEM = ['الأم', 'بنت', 'الجدة'];
const fem = () => FEM.includes(S.family?.members?.[S.user?.uid]?.role);
const v = (m, f) => (fem() ? f : m);
const fref = (...p) => doc(db, 'families', S.profile.familyId, ...p);
const fcol = (...p) => collection(db, 'families', S.profile.familyId, ...p);

// ───────────────────────── الدخول ─────────────────────────
async function googleSignIn() {
  try {
    if (native) {
      const r = await FirebaseAuthentication.signInWithGoogle();
      const cred = GoogleAuthProvider.credential(r.credential?.idToken, r.credential?.accessToken);
      await signInWithCredential(auth, cred);
    } else {
      await signInWithPopup(auth, new GoogleAuthProvider(), browserPopupRedirectResolver);
    }
  } catch (e) {
    console.error(e);
    toast('تعذّر الدخول بحساب جوجل، حاول مرة أخرى', 'err');
  }
}

async function logout() {
  if (!(await ask('تسجيل الخروج', 'ستتوقف إشعارات السلة على هذا الجهاز حتى تدخل مجددًا.', 'خروج'))) return;
  try {
    if (S.pushToken) await updateDoc(doc(db, 'users', S.user.uid), { tokens: arrayRemove(S.pushToken) });
  } catch (e) { /* لا شيء */ }
  clearFamilySubs();
  if (native) { try { await FirebaseAuthentication.signOut(); } catch (e) { /* لا شيء */ } }
  await signOut(auth);
}

onAuthStateChanged(auth, (user) => {
  S.user = user;
  profileUnsub?.(); profileUnsub = null;
  requestUnsub?.(); requestUnsub = null;
  clearFamilySubs();
  S.family = null; S.profile = null;
  if (!user) return renderLogin();
  renderLoading();
  profileUnsub = onSnapshot(doc(db, 'users', user.uid), { includeMetadataChanges: true }, (snap) => {
    if (snap.metadata.hasPendingWrites) return; // ننتظر تأكيد الخادم
    const prev = S.profile;
    S.profile = snap.exists() ? snap.data() : { name: user.displayName || '', familyId: null };
    if (S.profile.familyId) {
      if (prev?.familyId !== S.profile.familyId) startFamily(S.profile.familyId);
    } else if (S.profile.pendingFamilyId) {
      clearFamilySubs(); S.family = null;
      watchRequest(S.profile.pendingFamilyId);
    } else {
      clearFamilySubs(); S.family = null;
      renderOnboarding();
    }
  }, (e) => { console.error(e); renderOnboarding(); });
});

// ───────────────────────── إنشاء العائلة والانضمام ─────────────────────────
async function createFamily(familyName, name, role) {
  const uid = S.user.uid;
  const fid = doc(collection(db, 'families')).id;
  let code = randomCode();
  for (let i = 0; i < 5; i++) {
    const c = await getDoc(doc(db, 'codes', code));
    if (!c.exists()) break;
    code = randomCode();
  }
  const b = writeBatch(db);
  b.set(doc(db, 'families', fid), {
    name: familyName, ownerId: uid, code, createdAt: serverTimestamp(),
    members: { [uid]: { name, role, admin: true, joinedAt: Date.now() } },
  });
  b.set(doc(db, 'codes', code), { familyId: fid });
  b.set(doc(db, 'users', uid), {
    name, role, familyId: fid, pendingFamilyId: null, email: S.user.email || '', tokens: S.profile?.tokens || [],
  }, { merge: true });
  await b.commit();
}

async function requestJoin(code, name, role) {
  const c = await getDoc(doc(db, 'codes', cleanCode(code)));
  if (!c.exists()) throw new Error('الكود غير صحيح، تأكّد منه من رب العائلة');
  const fid = c.data().familyId;
  const uid = S.user.uid;
  try { await deleteDoc(doc(db, 'families', fid, 'requests', uid)); } catch (e) { /* لا طلب سابق */ }
  await setDoc(doc(db, 'families', fid, 'requests', uid), {
    uid, name, role, email: S.user.email || '', status: 'pending', createdAt: serverTimestamp(),
  });
  await setDoc(doc(db, 'users', uid), { name, role, pendingFamilyId: fid, familyId: null, email: S.user.email || '' }, { merge: true });
  ping('/request', { familyId: fid });
}

function watchRequest(fid) {
  requestUnsub?.();
  renderPending();
  requestUnsub = onSnapshot(doc(db, 'families', fid, 'requests', S.user.uid), async (snap) => {
    const r = snap.data();
    if (!snap.exists() || r?.status === 'rejected') {
      requestUnsub?.(); requestUnsub = null;
      if (snap.exists()) { try { await deleteDoc(snap.ref); } catch (e) { /* لا شيء */ } }
      await updateDoc(doc(db, 'users', S.user.uid), { pendingFamilyId: null });
      toast(r?.status === 'rejected' ? 'لم يوافق رب العائلة على الطلب' : 'أُلغي طلب الانضمام', 'err');
    } else if (r.status === 'approved') {
      requestUnsub?.(); requestUnsub = null;
      await updateDoc(doc(db, 'users', S.user.uid), { familyId: fid, pendingFamilyId: null });
      try { await deleteDoc(doc(db, 'families', fid, 'requests', S.user.uid)); } catch (e) { /* لا شيء */ }
      toast('أهلًا بك في سلة العائلة 🌴', 'ok');
    }
  }, (e) => console.error(e));
}

async function cancelRequest() {
  const fid = S.profile.pendingFamilyId;
  try { await deleteDoc(doc(db, 'families', fid, 'requests', S.user.uid)); } catch (e) { /* لا شيء */ }
  await updateDoc(doc(db, 'users', S.user.uid), { pendingFamilyId: null });
}

// ───────────────────────── بيانات العائلة ─────────────────────────
function startFamily(fid) {
  clearFamilySubs();
  renderLoading();
  let first = true;
  unsubs.push(onSnapshot(doc(db, 'families', fid), (snap) => {
    if (!snap.exists() || !snap.data().members?.[S.user.uid]) {
      if (snap.metadata.fromCache) return;
      return kicked();
    }
    S.family = { id: fid, ...snap.data() };
    if (first) { first = false; startLists(fid); setupPush(); }
    if (isAdmin() && !S.watchingRequests) watchRequests(fid);
    if (!isAdmin()) S.requests = [];
    render();
  }, () => confirmKicked(fid)));
}

async function confirmKicked(fid) {
  // خطأ الصلاحية قد يكون مؤقتًا؛ نتحقق مرة ثانية قبل اعتبار العضو خارج العائلة
  await new Promise((r) => setTimeout(r, 1500));
  try {
    const s = await getDoc(doc(db, 'families', fid));
    if (s.exists() && s.data().members?.[S.user.uid]) return startFamily(fid);
  } catch (e) { /* ما زال مرفوضًا */ }
  kicked();
}

async function kicked() {
  clearFamilySubs();
  S.family = null;
  try { await updateDoc(doc(db, 'users', S.user.uid), { familyId: null }); } catch (e) { /* لا شيء */ }
  toast('لم تعد عضوًا في هذه العائلة', 'err');
}

function startLists(fid) {
  const opts = { serverTimestamps: 'estimate' };
  unsubs.push(onSnapshot(query(collection(db, 'families', fid, 'items'), orderBy('addedAt', 'desc'), limit(400)), (s) => {
    S.items = s.docs.map((d) => ({ id: d.id, ...d.data(opts) }));
    render();
  }));
  unsubs.push(onSnapshot(collection(db, 'families', fid, 'custom'), (s) => {
    S.custom = s.docs.map((d) => ({ id: d.id, ...d.data() }));
    render();
  }));
  unsubs.push(onSnapshot(query(collection(db, 'families', fid, 'events'), orderBy('at', 'desc'), limit(80)), (s) => {
    s.docChanges().forEach((ch) => {
      const e = ch.doc.data(opts);
      if (ch.type === 'added' && e.byUid !== S.user.uid && toDate(e.at).getTime() > S.sessionStart && !ch.doc.metadata.hasPendingWrites) {
        toast(e.text);
      }
    });
    S.events = s.docs.map((d) => ({ id: d.id, ...d.data(opts) }));
    render();
  }));
}

function watchRequests(fid) {
  S.watchingRequests = true;
  unsubs.push(onSnapshot(query(collection(db, 'families', fid, 'requests'), where('status', '==', 'pending')), (s) => {
    S.requests = s.docs.map((d) => ({ id: d.id, ...d.data() }));
    render();
  }, () => { S.requests = []; }));
}

function eventDoc(b, type, text, extra = {}) {
  const ref = doc(fcol('events'));
  b.set(ref, {
    type, text, byUid: S.user.uid, byName: myName(), at: serverTimestamp(), ...extra,
  });
  return ref.id;
}

// يطلب من خادم الإشعارات إبلاغ بقية الأفراد (لا يعطّل التطبيق إن فشل)
async function ping(path, body) {
  if (!notifyUrl || !S.user) return;
  try {
    const idToken = await S.user.getIdToken();
    await fetch(`${notifyUrl}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${idToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (e) { console.warn('notify', e); }
}
const notify = (eventId) => ping('/notify', { familyId: S.profile.familyId, eventId });

// ───────────────────────── الإشعارات ─────────────────────────
async function setupPush() {
  if (!native) return;
  try {
    let perm = await FirebaseMessaging.checkPermissions();
    if (perm.receive !== 'granted') perm = await FirebaseMessaging.requestPermissions();
    if (perm.receive !== 'granted') return;
    try {
      await FirebaseMessaging.createChannel({ id: 'basket', name: 'السلة العراقية', description: 'حاجيات البيت', importance: 4, vibration: true });
    } catch (e) { /* القناة موجودة */ }
    const { token } = await FirebaseMessaging.getToken();
    S.pushToken = token;
    await updateDoc(doc(db, 'users', S.user.uid), { tokens: arrayUnion(token) });
    FirebaseMessaging.addListener('tokenReceived', async ({ token: t }) => {
      S.pushToken = t;
      await updateDoc(doc(db, 'users', S.user.uid), { tokens: arrayUnion(t) });
    });
    FirebaseMessaging.addListener('notificationActionPerformed', () => { S.tab = 'list'; render(); });
  } catch (e) {
    console.error('push', e);
  }
}

// ───────────────────────── عمليات القائمة ─────────────────────────
const neededItems = () => S.items.filter((i) => i.status === 'needed');
const boughtItems = () => S.items.filter((i) => i.status === 'bought');

async function addItem(name, cat, qty = '', note = '') {
  name = name.trim();
  if (!name) return;
  const dup = neededItems().find((i) => i.name === name && i.cat === cat);
  if (dup) { toast(`«${name}» موجودة في القائمة`); return; }
  const b = writeBatch(db);
  const ref = doc(fcol('items'));
  b.set(ref, {
    name, cat, qty: qty.trim(), note: note.trim(), status: 'needed',
    addedBy: S.user.uid, addedByName: myName(), addedAt: serverTimestamp(),
    boughtBy: null, boughtByName: null, boughtAt: null,
  });
  const c = categoryById(cat);
  const ev = eventDoc(b, 'add', `${myName()} ${v('أضاف', 'أضافت')} «${name}»${qty ? ` (${qty.trim()})` : ''} إلى ${c.name}`, { itemId: ref.id, itemName: name, cat });
  await b.commit();
  notify(ev);
  toast(`أُضيفت «${name}» ✓`, 'ok');
}

async function markBought(item) {
  const b = writeBatch(db);
  b.update(fref('items', item.id), {
    status: 'bought', boughtBy: S.user.uid, boughtByName: myName(), boughtAt: serverTimestamp(),
  });
  const ev = eventDoc(b, 'bought', `${myName()} ${v('اشترى', 'اشترت')} «${item.name}» ✓`, { itemId: item.id, itemName: item.name, cat: item.cat });
  await b.commit();
  notify(ev);
}

async function markNeeded(item) {
  const b = writeBatch(db);
  b.update(fref('items', item.id), { status: 'needed', boughtBy: null, boughtByName: null, boughtAt: null });
  const ev = eventDoc(b, 'unbought', `${myName()} ${v('أعاد', 'أعادت')} «${item.name}» إلى قائمة المطلوب`, { itemId: item.id, itemName: item.name, cat: item.cat });
  await b.commit();
  notify(ev);
}

async function removeItem(item) {
  if (!(await ask('حذف من القائمة', `هل تريد حذف «${item.name}»؟`, 'حذف', true))) return;
  await deleteDoc(fref('items', item.id));
}

async function clearBought() {
  const list = boughtItems();
  if (!list.length) return;
  if (!(await ask('تنظيف المشتريات', `سيُحذف ${list.length} من الأغراض المشتراة من السجل.`, 'تنظيف', true))) return;
  for (let i = 0; i < list.length; i += 400) {
    const b = writeBatch(db);
    list.slice(i, i + 400).forEach((it) => b.delete(fref('items', it.id)));
    await b.commit();
  }
  toast('نُظّف سجل المشتريات', 'ok');
}

async function addCustom(name, cat) {
  name = name.trim();
  if (!name) return;
  const exists = categoryById(cat).items.includes(name) || S.custom.some((c) => c.cat === cat && c.name === name);
  if (!exists) await addDoc(fcol('custom'), { name, cat, createdBy: S.user.uid });
}

// ───────────────────────── إدارة العائلة ─────────────────────────
async function approve(req) {
  if (memberCount() >= MAX_MEMBERS) { toast(`العائلة اكتملت (${MAX_MEMBERS} أفراد). أزِل فردًا أولًا.`, 'err'); return; }
  const b = writeBatch(db);
  b.update(fref(), { [`members.${req.uid}`]: { name: req.name, role: req.role, admin: false, joinedAt: Date.now() } });
  b.update(fref('requests', req.uid), { status: 'approved' });
  const ev = eventDoc(b, 'join', `${FEM.includes(req.role) ? 'انضمت' : 'انضم'} ${req.name} (${req.role}) إلى سلة العائلة`);
  await b.commit();
  notify(ev);
}

async function reject(req) {
  await updateDoc(fref('requests', req.uid), { status: 'rejected' });
}

async function removeMember(uid) {
  const m = S.family.members[uid];
  if (!(await ask('إزالة فرد', `ستُزال صلاحية ${m.name} من سلة العائلة وتتوقف إشعاراته.`, 'إزالة', true))) return;
  await updateDoc(fref(), { [`members.${uid}`]: deleteField() });
  toast(`أُزيل ${m.name}`);
}

async function toggleAdmin(uid) {
  const m = S.family.members[uid];
  await updateDoc(fref(), { [`members.${uid}.admin`]: !m.admin });
}

async function newCode() {
  if (!(await ask('تغيير كود العائلة', 'الكود القديم سيتوقف عن العمل فورًا، والأفراد الحاليون يبقون كما هم.', 'تغيير'))) return;
  const old = S.family.code;
  let code = randomCode();
  for (let i = 0; i < 5; i++) {
    const c = await getDoc(doc(db, 'codes', code));
    if (!c.exists()) break;
    code = randomCode();
  }
  const b = writeBatch(db);
  if (old) b.delete(doc(db, 'codes', old));
  b.set(doc(db, 'codes', code), { familyId: S.family.id });
  b.update(fref(), { code });
  await b.commit();
  toast('صُنع كود جديد', 'ok');
}

async function shareCode() {
  const text = `انضم إلى سلة عائلتنا «${S.family.name}» في تطبيق السلة العراقية 🧺\nكود العائلة: ${prettyCode(S.family.code)}\nالتطبيق: https://salla.murshiduk.com`;
  try {
    if (navigator.share) { await navigator.share({ title: 'السلة العراقية', text }); return; }
  } catch (e) { /* أُلغيت المشاركة */ return; }
  try { await navigator.clipboard.writeText(text); toast('نُسخ الكود', 'ok'); } catch (e) {
    window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank');
  }
}

async function leaveFamily() {
  if (S.family.ownerId === S.user.uid) { toast('أنت منشئ العائلة؛ أزِل الأفراد بدل المغادرة', 'err'); return; }
  if (!(await ask('مغادرة العائلة', 'لن ترى قائمة العائلة بعد المغادرة إلا بطلب انضمام جديد.', 'مغادرة', true))) return;
  await updateDoc(fref(), { [`members.${S.user.uid}`]: deleteField() });
}

async function deleteAccount() {
  const owner = S.family?.ownerId === S.user.uid;
  const msg = owner
    ? 'سيُحذف حسابك وسلة العائلة كاملة (القائمة والتنبيهات وأفرادها) نهائيًّا، ولا يمكن التراجع.'
    : 'سيُحذف حسابك وتخرج من سلة العائلة نهائيًّا، ولا يمكن التراجع.';
  if (!(await ask('حذف حسابي', msg, 'احذف نهائيًّا', true))) return;
  try {
    // تأكيد الهوية بجوجل (شرط لحذف الحساب)
    if (firebaseConfig.projectId.startsWith('demo-')) {
      // محاكي الاختبار المحلي: لا حاجة لتأكيد الهوية
    } else if (native) {
      const r = await FirebaseAuthentication.signInWithGoogle();
      await reauthenticateWithCredential(S.user, GoogleAuthProvider.credential(r.credential?.idToken, r.credential?.accessToken));
    } else {
      await reauthenticateWithPopup(S.user, new GoogleAuthProvider(), browserPopupRedirectResolver);
    }
    const uid = S.user.uid;
    const fid = S.profile?.familyId;
    clearFamilySubs();
    if (fid && owner) {
      for (const sub of ['items', 'events', 'custom', 'requests']) {
        const snap = await getDocs(collection(db, 'families', fid, sub));
        for (let i = 0; i < snap.docs.length; i += 400) {
          const b = writeBatch(db);
          snap.docs.slice(i, i + 400).forEach((d) => b.delete(d.ref));
          await b.commit();
        }
      }
      if (S.family?.code) await deleteDoc(doc(db, 'codes', S.family.code));
      await deleteDoc(doc(db, 'families', fid));
    } else if (fid) {
      await updateDoc(doc(db, 'families', fid), { [`members.${uid}`]: deleteField() });
    }
    if (S.profile?.pendingFamilyId) {
      try { await deleteDoc(doc(db, 'families', S.profile.pendingFamilyId, 'requests', uid)); } catch (e) { /* لا شيء */ }
    }
    profileUnsub?.(); profileUnsub = null;
    await deleteDoc(doc(db, 'users', uid));
    await deleteUser(S.user);
    if (native) { try { await FirebaseAuthentication.signOut(); } catch (e) { /* لا شيء */ } }
    toast('حُذف حسابك وبياناتك نهائيًّا', 'ok');
  } catch (e) {
    console.error(e);
    toast('تعذّر حذف الحساب، حاول مرة أخرى', 'err');
  }
}

async function renameFamily() {
  sheet(`
    <h3>اسم العائلة</h3>
    <input class="input" id="fn" value="${esc(S.family.name)}" maxlength="40">
    <button class="btn primary block" id="ok">حفظ</button>`, (el, close) => {
    el.querySelector('#ok').onclick = async () => {
      const v = el.querySelector('#fn').value.trim();
      if (v) await updateDoc(fref(), { name: v });
      close();
    };
  });
}

// ───────────────────────── الشاشات ─────────────────────────
function renderLoading() {
  $app.innerHTML = `<div class="center-screen"><div class="logo-big pulse">🧺</div><p class="muted">جارٍ التحميل…</p></div>`;
}

function renderLogin() {
  $app.innerHTML = `
    <div class="center-screen login">
      <div class="palms" aria-hidden="true">🌴</div>
      <div class="logo-big">🧺</div>
      <h1>السلة العراقية</h1>
      <p class="lead">قائمة حاجيات البيت، مشتركة بين أفراد العائلة فقط</p>
      <ul class="features">
        <li>🛒 أي فرد يضيف ما يحتاجه البيت</li>
        <li>🔔 يصل إشعار لكل العائلة مع التاريخ والوقت</li>
        <li>✅ من يشتري الغرض ينقر عليه فيعرف الجميع</li>
        <li>🔒 العائلة لا يدخلها إلا من يوافق عليه رب البيت</li>
      </ul>
      <button class="btn google" id="g">
        <svg viewBox="0 0 48 48" width="22" height="22"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>
        الدخول بحساب جوجل
      </button>
      <p class="tiny muted">لكل فرد جيميله الخاص، ويجمعكم كود العائلة.</p>
      <a class="tiny" href="https://salla.murshiduk.com/privacy.html" target="_blank" rel="noopener">سياسة الخصوصية</a>
    </div>`;
  document.getElementById('g').onclick = googleSignIn;
}

function renderOnboarding() {
  const nm = esc(S.profile?.name || S.user?.displayName || '');
  $app.innerHTML = `
    <div class="page onboarding">
      <header class="hello">
        <div class="logo-mid">🧺</div>
        <div>
          <h2>أهلًا ${nm || 'بك'}</h2>
          <p class="muted">هل أنت أول من يبدأ سلة العائلة، أم عندك كود من أحد أفرادها؟</p>
        </div>
      </header>

      <section class="card">
        <h3>🏡 إنشاء سلة عائلة جديدة</h3>
        <p class="muted small">يصير صاحبها مسؤولًا عن قبول الأفراد (حتى ${MAX_MEMBERS} أفراد).</p>
        <label>اسم العائلة</label>
        <input class="input" id="cfam" placeholder="مثل: بيت أبو أحمد" maxlength="40">
        <label>اسمك كما يظهر للعائلة</label>
        <input class="input" id="cname" value="${nm}" maxlength="30">
        <label>صفتك في البيت</label>
        <select class="input" id="crole">${roleOptions('الأب')}</select>
        <button class="btn primary block" id="create">إنشاء السلة</button>
      </section>

      <div class="or"><span>أو</span></div>

      <section class="card">
        <h3>🔑 الانضمام إلى عائلتي</h3>
        <p class="muted small">اطلب الكود من رب العائلة، وبعد إرسال الطلب يوافق عليه من جهازه.</p>
        <label>كود العائلة</label>
        <input class="input code-input" id="jcode" placeholder="ABC-123" maxlength="7" autocapitalize="characters" dir="ltr">
        <label>اسمك</label>
        <input class="input" id="jname" value="${nm}" maxlength="30">
        <label>صفتك في البيت</label>
        <select class="input" id="jrole">${roleOptions('ابن')}</select>
        <button class="btn primary block" id="join">إرسال طلب الانضمام</button>
      </section>

      <button class="btn link" id="out">تسجيل الخروج (${esc(S.user?.email || '')})</button>
      <div class="row gap links center-row">
        <a href="https://salla.murshiduk.com/privacy.html" target="_blank" rel="noopener">سياسة الخصوصية</a>
        <button class="btn link danger-link" id="delacc">حذف حسابي</button>
      </div>
    </div>`;
  const busy = (btn, on) => { btn.disabled = on; btn.classList.toggle('busy', on); };
  document.getElementById('create').onclick = async (e) => {
    const f = document.getElementById('cfam').value.trim();
    const n = document.getElementById('cname').value.trim();
    if (!f || !n) return toast('اكتب اسم العائلة واسمك', 'err');
    busy(e.target, true);
    try { await createFamily(f, n, document.getElementById('crole').value); } catch (err) { console.error(err); toast('تعذّر إنشاء السلة، تحقق من الاتصال', 'err'); busy(e.target, false); }
  };
  document.getElementById('join').onclick = async (e) => {
    const c = cleanCode(document.getElementById('jcode').value);
    const n = document.getElementById('jname').value.trim();
    if (c.length !== 6 || !n) return toast('اكتب الكود (٦ رموز) واسمك', 'err');
    busy(e.target, true);
    try { await requestJoin(c, n, document.getElementById('jrole').value); } catch (err) { console.error(err); toast(err.message?.startsWith('الكود') ? err.message : 'تعذّر إرسال الطلب', 'err'); busy(e.target, false); }
  };
  document.getElementById('out').onclick = logout;
  document.getElementById('delacc').onclick = deleteAccount;
}

function renderPending() {
  $app.innerHTML = `
    <div class="center-screen">
      <div class="logo-big pulse">⏳</div>
      <h2>بانتظار موافقة رب العائلة</h2>
      <p class="muted">أُرسل طلبك. حين يوافق عليه من جهازه تفتح لك سلة العائلة هنا تلقائيًا.</p>
      <button class="btn ghost" id="cancel">إلغاء الطلب</button>
      <button class="btn link" id="out">تسجيل الخروج</button>
    </div>`;
  document.getElementById('cancel').onclick = cancelRequest;
  document.getElementById('out').onclick = logout;
}

// ───────────────────────── الواجهة الرئيسية ─────────────────────────
function render() {
  if (!S.family || !S.profile?.familyId) return;
  const lastSeen = Number(localStorage.getItem('eventsSeen') || 0);
  const unseen = S.events.filter((e) => e.byUid !== S.user.uid && toDate(e.at).getTime() > lastSeen).length;
  if (S.tab === 'events') localStorage.setItem('eventsSeen', String(Date.now()));
  const needCount = neededItems().length;
  const reqCount = S.requests.length;

  const scrollY = document.querySelector('.content')?.scrollTop || 0;
  $app.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <div class="brand"><span class="logo-sm">🧺</span><div><b>السلة العراقية</b><small>${esc(S.family.name)}</small></div></div>
        <div class="me">${esc(myName())}</div>
      </header>
      <main class="content">${tabHtml()}</main>
      <nav class="bottomnav">
        ${navBtn('list', '🛒', 'المطلوب', needCount)}
        ${navBtn('add', '➕', 'أضف')}
        ${navBtn('events', '🔔', 'التنبيهات', S.tab === 'events' ? 0 : unseen)}
        ${navBtn('family', '👨‍👩‍👧‍👦', 'العائلة', reqCount)}
      </nav>
    </div>`;
  const content = document.querySelector('.content');
  if (content && S._keepScroll) content.scrollTop = scrollY;
  S._keepScroll = true;
  bindTab();
  document.querySelectorAll('.bottomnav button').forEach((b) => {
    b.onclick = () => { S.tab = b.dataset.tab; localStorage.setItem('tab', S.tab); S._keepScroll = false; render(); };
  });
}

function navBtn(id, icon, label, badge = 0) {
  return `<button data-tab="${id}" class="${S.tab === id ? 'active' : ''}">
    <span class="ni">${icon}${badge ? `<i class="badge">${badge > 99 ? '99+' : badge}</i>` : ''}</span><span>${label}</span></button>`;
}

function tabHtml() {
  switch (S.tab) {
    case 'add': return addTab();
    case 'events': return eventsTab();
    case 'family': return familyTab();
    default: return listTab();
  }
}

function listTab() {
  const need = neededItems();
  const bought = boughtItems().sort((a, b) => toDate(b.boughtAt) - toDate(a.boughtAt));
  if (!need.length && !bought.length) {
    return `<div class="empty"><div class="logo-big">🧺</div><h3>السلة فارغة</h3><p class="muted">أضف ما يحتاجه البيت من تبويب «أضف».</p>
      <button class="btn primary" data-go="add">➕ أضف حاجة</button></div>`;
  }
  const groups = {};
  need.forEach((i) => { (groups[i.cat] ||= []).push(i); });
  const order = [...CATEGORIES.map((c) => c.id), 'other'];
  let html = need.length
    ? `<div class="summary">في السلة <b>${need.length}</b> ${need.length === 1 ? 'حاجة' : 'حاجات'} تنتظر الشراء</div>`
    : `<div class="summary done">✅ اشتُريت كل الحاجات المطلوبة</div>`;
  order.filter((id) => groups[id]).forEach((id) => {
    const c = categoryById(id);
    html += `<h4 class="group">${c.icon} ${esc(c.name)} <small>${groups[id].length}</small></h4>`;
    html += groups[id].map((i) => `
      <div class="item" data-id="${i.id}">
        <button class="check" data-buy="${i.id}" aria-label="تم الشراء"></button>
        <div class="thumb" data-buy="${i.id}">${itemIcon(i.name, i.cat)}</div>
        <div class="info" data-buy="${i.id}">
          <div class="name">${esc(i.name)}${i.qty ? ` <span class="qty">${esc(i.qty)}</span>` : ''}</div>
          ${i.note ? `<div class="note">${esc(i.note)}</div>` : ''}
          <div class="meta">أُضيفت بواسطة ${esc(i.addedByName)} · ${when(i.addedAt)}</div>
        </div>
        <button class="icon-btn" data-del="${i.id}" aria-label="حذف">✕</button>
      </div>`).join('');
  });
  if (bought.length) {
    html += `<details class="bought" ${need.length ? '' : 'open'}><summary>تم شراؤها (${bought.length})</summary>
      ${bought.slice(0, 60).map((i) => `
        <div class="item done">
          <button class="check on" data-undo="${i.id}" aria-label="إعادة إلى المطلوب"></button>
          <div class="thumb">${itemIcon(i.name, i.cat)}</div>
          <div class="info">
            <div class="name">${esc(i.name)}${i.qty ? ` <span class="qty">${esc(i.qty)}</span>` : ''}</div>
            <div class="meta">اشتُريت بواسطة ${esc(i.boughtByName)} · ${when(i.boughtAt)}</div>
          </div>
        </div>`).join('')}
      ${isAdmin() ? '<button class="btn ghost block" id="clear">🧹 تنظيف سجل المشتريات</button>' : ''}
    </details>`;
  }
  return html;
}

function addTab() {
  const cat = categoryById(S.addCat);
  const needNames = new Set(neededItems().filter((i) => i.cat === cat.id).map((i) => i.name));
  const custom = S.custom.filter((c) => c.cat === cat.id).map((c) => c.name);
  const names = [...cat.items, ...custom.filter((n) => !cat.items.includes(n))];
  return `
    <div class="cats">${CATEGORIES.map((c) => `<button class="chip ${c.id === cat.id ? 'on' : ''}" data-cat="${c.id}">${c.icon} ${esc(c.name)}</button>`).join('')}</div>
    <p class="hint">انقر على الحاجة لإضافتها، أو اضغط عليها مطوّلًا لتحديد الكمية والملاحظة.</p>
    <div class="grid">
      ${names.map((n) => `<button class="tile ${needNames.has(n) ? 'in' : ''}" data-add="${esc(n)}"><span class="ti">${itemIcon(n, cat.id)}</span>${esc(n)}${needNames.has(n) ? '<i>✓ في السلة</i>' : ''}</button>`).join('')}
      <button class="tile plus" id="plus">＋<i>حاجة أخرى</i></button>
    </div>`;
}

function eventsTab() {
  if (!S.events.length) return `<div class="empty"><div class="logo-big">🔔</div><h3>لا تنبيهات بعد</h3><p class="muted">هنا يظهر كل ما يُضاف ويُشترى، مع التاريخ والوقت.</p></div>`;
  let lastDay = '';
  return S.events.map((e) => {
    const d = toDate(e.at);
    const day = fullFmt.format(d);
    const head = day !== lastDay ? `<h4 class="group">${esc(day)}</h4>` : '';
    lastDay = day;
    const icon = e.itemName ? itemIcon(e.itemName, e.cat) : ({ add: '🛒', bought: '✅', unbought: '↩️', join: '👋' }[e.type] || '🔔');
    return `${head}<div class="event ${e.type}"><span class="ei">${icon}</span><div><div>${esc(e.text)}</div><div class="meta">${timeFmt.format(d)}</div></div></div>`;
  }).join('');
}

function familyTab() {
  const f = S.family;
  const admin = isAdmin();
  const members = Object.entries(f.members || {}).sort((a, b) => (a[1].joinedAt || 0) - (b[1].joinedAt || 0));
  return `
    <section class="card fam-head">
      <div class="row between"><h3>🏡 ${esc(f.name)}</h3>${admin ? '<button class="btn link" id="rename">تعديل</button>' : ''}</div>
      <div class="count">${members.length} من ${MAX_MEMBERS} أفراد</div>
      <div class="bar"><i style="width:${(members.length / MAX_MEMBERS) * 100}%"></i></div>
    </section>

    ${admin && S.requests.length ? `<section class="card warn"><h3>طلبات الانضمام</h3>
      ${S.requests.map((r) => `<div class="member">
        <div class="avatar">${esc(r.name.slice(0, 1))}</div>
        <div class="grow"><b>${esc(r.name)}</b> <small>${esc(r.role)}</small><div class="meta" dir="ltr">${esc(r.email || '')}</div></div>
        <button class="btn primary sm" data-approve="${r.uid}">قبول</button>
        <button class="btn ghost sm" data-reject="${r.uid}">رفض</button></div>`).join('')}
    </section>` : ''}

    <section class="card">
      <h3>أفراد العائلة</h3>
      ${members.map(([uid, m]) => `<div class="member">
        <div class="avatar">${esc((m.name || '?').slice(0, 1))}</div>
        <div class="grow"><b>${esc(m.name)}</b> <small>${esc(m.role)}</small>
          ${uid === f.ownerId ? '<span class="tag">المنشئ</span>' : m.admin ? '<span class="tag">مسؤول</span>' : ''}
          ${uid === S.user.uid ? '<span class="tag me">أنت</span>' : ''}</div>
        ${admin && uid !== S.user.uid && uid !== f.ownerId ? `
          <button class="btn ghost sm" data-admin="${uid}">${m.admin ? 'سحب الإدارة' : 'مسؤول'}</button>
          <button class="icon-btn" data-remove="${uid}" aria-label="إزالة">✕</button>` : ''}
      </div>`).join('')}
    </section>

    ${admin ? `<section class="card code-card">
      <h3>🔑 كود العائلة</h3>
      <div class="code" dir="ltr">${esc(prettyCode(f.code))}</div>
      <p class="muted small">يدخل الفرد الجديد بجيميله، ويكتب هذا الكود، ثم توافق أنت على طلبه هنا. لا يدخل أحد دون موافقتك.</p>
      <div class="row gap">
        <button class="btn primary grow" id="share">مشاركة الكود</button>
        <button class="btn ghost grow" id="newcode">تغيير الكود</button>
      </div>
    </section>` : `<section class="card"><p class="muted small">لإضافة فرد جديد اطلب الكود من ${esc(f.members[f.ownerId]?.name || 'رب العائلة')}.</p></section>`}

    <section class="card">
      <div class="meta">مسجّل باسم <span dir="ltr">${esc(S.user.email || '')}</span></div>
      <div class="row gap">
        ${f.ownerId !== S.user.uid ? '<button class="btn ghost grow" id="leave">مغادرة العائلة</button>' : ''}
        <button class="btn ghost grow" id="logout">تسجيل الخروج</button>
      </div>
      <div class="row gap links">
        <a href="https://salla.murshiduk.com/privacy.html" target="_blank" rel="noopener">سياسة الخصوصية</a>
        <button class="btn link danger-link" id="delacc">حذف حسابي</button>
      </div>
    </section>
    <p class="tiny muted center">السلة العراقية · الإصدار 1.0</p>`;
}

function bindTab() {
  const root = document.querySelector('.content');
  const byId = (id) => S.items.find((i) => i.id === id);
  root.querySelectorAll('[data-go]').forEach((b) => { b.onclick = () => { S.tab = b.dataset.go; render(); }; });
  root.querySelectorAll('[data-buy]').forEach((b) => {
    b.onclick = async () => {
      const it = byId(b.dataset.buy); if (!it) return;
      b.closest('.item')?.classList.add('leaving');
      try { await markBought(it); toast(`اشتُريت «${it.name}» ✓`, 'ok'); } catch (e) { console.error(e); toast('تعذّر الحفظ', 'err'); }
    };
  });
  root.querySelectorAll('[data-undo]').forEach((b) => { b.onclick = () => { const it = byId(b.dataset.undo); if (it) markNeeded(it); }; });
  root.querySelectorAll('[data-del]').forEach((b) => { b.onclick = (e) => { e.stopPropagation(); const it = byId(b.dataset.del); if (it) removeItem(it); }; });
  root.querySelector('#clear')?.addEventListener('click', clearBought);

  root.querySelectorAll('[data-cat]').forEach((b) => { b.onclick = () => { S.addCat = b.dataset.cat; S._keepScroll = false; render(); }; });
  root.querySelectorAll('[data-add]').forEach((b) => {
    let timer = null; let long = false;
    const start = () => { long = false; timer = setTimeout(() => { long = true; detailSheet(b.dataset.add, S.addCat); }, 450); };
    const cancel = () => clearTimeout(timer);
    b.addEventListener('touchstart', start, { passive: true });
    b.addEventListener('touchend', cancel); b.addEventListener('touchmove', cancel);
    b.addEventListener('contextmenu', (e) => { e.preventDefault(); if (!long) { long = true; detailSheet(b.dataset.add, S.addCat); } });
    b.onclick = () => { if (long) return; if (b.classList.contains('in')) { toast(`«${b.dataset.add}» موجودة في السلة`); return; } addItem(b.dataset.add, S.addCat); };
  });
  root.querySelector('#plus')?.addEventListener('click', () => detailSheet('', S.addCat, true));

  root.querySelectorAll('[data-approve]').forEach((b) => { b.onclick = () => approve(S.requests.find((r) => r.uid === b.dataset.approve)); });
  root.querySelectorAll('[data-reject]').forEach((b) => { b.onclick = () => reject(S.requests.find((r) => r.uid === b.dataset.reject)); });
  root.querySelectorAll('[data-remove]').forEach((b) => { b.onclick = () => removeMember(b.dataset.remove); });
  root.querySelectorAll('[data-admin]').forEach((b) => { b.onclick = () => toggleAdmin(b.dataset.admin); });
  root.querySelector('#share')?.addEventListener('click', shareCode);
  root.querySelector('#newcode')?.addEventListener('click', newCode);
  root.querySelector('#rename')?.addEventListener('click', renameFamily);
  root.querySelector('#leave')?.addEventListener('click', leaveFamily);
  root.querySelector('#logout')?.addEventListener('click', logout);
  root.querySelector('#delacc')?.addEventListener('click', deleteAccount);
}

function detailSheet(name, cat, isNew = false) {
  sheet(`
    <h3>${isNew ? '＋ حاجة غير موجودة في القائمة' : `🛒 ${esc(name)}`}</h3>
    ${isNew ? `<label>اسم الحاجة</label><input class="input" id="dn" maxlength="40" placeholder="اكتب اسمها">` : ''}
    <label>القسم</label>
    <select class="input" id="dc">${CATEGORIES.map((c) => `<option value="${c.id}" ${c.id === cat ? 'selected' : ''}>${c.icon} ${esc(c.name)}</option>`).join('')}</select>
    <label>الكمية (اختياري)</label>
    <input class="input" id="dq" maxlength="30" placeholder="مثل: ٢ كيلو، طبقة، كارتون">
    <label>ملاحظة (اختياري)</label>
    <input class="input" id="dno" maxlength="80" placeholder="مثل: نوع معيّن، لون، مقاس">
    ${isNew ? '<label class="check-line"><input type="checkbox" id="ds" checked> احفظها في القسم لتظهر في المرات القادمة</label>' : ''}
    <div class="row gap">
      <button class="btn primary grow" id="ok">إضافة إلى السلة</button>
      <button class="btn ghost grow" data-close>إلغاء</button>
    </div>`, (el, close) => {
    el.querySelector('#dn')?.focus();
    el.querySelector('#ok').onclick = async () => {
      const n = isNew ? el.querySelector('#dn').value.trim() : name;
      const c = el.querySelector('#dc').value;
      if (!n) return toast('اكتب اسم الحاجة', 'err');
      close();
      try {
        if (isNew && el.querySelector('#ds').checked) await addCustom(n, c);
        await addItem(n, c, el.querySelector('#dq').value, el.querySelector('#dno').value);
      } catch (e) { console.error(e); toast('تعذّر الحفظ', 'err'); }
    };
  });
}
