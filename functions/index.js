// يرسل إشعارًا فوريًّا لبقية أفراد العائلة عند كل إضافة أو شراء
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { setGlobalOptions } from 'firebase-functions/v2';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';

// يجب أن تطابق المنطقة موقع قاعدة Firestore
setGlobalOptions({ region: process.env.FUNCTION_REGION || 'europe-west3', maxInstances: 5 });

initializeApp();
const db = getFirestore();

const TITLES = {
  add: '🛒 حاجة جديدة للبيت',
  bought: '✅ تم الشراء',
  unbought: '↩️ رجعت إلى القائمة',
  join: '👋 فرد جديد في السلة',
};

async function sendTo(uids, title, body, data = {}) {
  if (!uids.length) return;
  const snaps = await db.getAll(...uids.map((u) => db.doc(`users/${u}`)));
  const owners = [];
  const tokens = [];
  snaps.forEach((s) => (s.get('tokens') || []).forEach((t) => { tokens.push(t); owners.push(s.ref); }));
  if (!tokens.length) return;

  const res = await getMessaging().sendEachForMulticast({
    tokens,
    notification: { title, body },
    data,
    android: {
      priority: 'high',
      notification: { channelId: 'basket', sound: 'default', icon: 'ic_stat_basket', color: '#1A5A3E' },
    },
    apns: { payload: { aps: { sound: 'default' } } },
  });

  // حذف الرموز المنتهية
  const cleanups = [];
  res.responses.forEach((r, i) => {
    const code = r.error?.code || '';
    if (code.includes('registration-token-not-registered') || code.includes('invalid-registration-token') || code.includes('invalid-argument')) {
      cleanups.push(owners[i].update({ tokens: FieldValue.arrayRemove(tokens[i]) }));
    }
  });
  await Promise.allSettled(cleanups);
}

export const notifyFamily = onDocumentCreated('families/{fid}/events/{eid}', async (event) => {
  const e = event.data?.data();
  if (!e) return;
  const fam = await db.doc(`families/${event.params.fid}`).get();
  if (!fam.exists) return;
  const uids = Object.keys(fam.get('members') || {}).filter((u) => u !== e.byUid);
  await sendTo(uids, TITLES[e.type] || 'السلة العراقية', e.text, { familyId: event.params.fid, type: e.type || '' });
});

export const notifyJoinRequest = onDocumentCreated('families/{fid}/requests/{uid}', async (event) => {
  const r = event.data?.data();
  if (!r || r.status !== 'pending') return;
  const fam = await db.doc(`families/${event.params.fid}`).get();
  if (!fam.exists) return;
  const members = fam.get('members') || {};
  const admins = Object.keys(members).filter((u) => members[u].admin);
  await sendTo(admins, '🔑 طلب انضمام إلى العائلة', `${r.name} (${r.role}) يطلب الانضمام إلى سلة «${fam.get('name')}». افتح تبويب العائلة للموافقة.`, { familyId: event.params.fid, type: 'request' });
});
