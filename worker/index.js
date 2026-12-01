// خادم إشعارات «السلة العراقية» على Cloudflare Workers (بديل مجاني لـ Cloud Functions)
// يستقبل طلبًا من التطبيق بعد كل إضافة أو شراء، يتحقق من هوية المرسل وعضويته،
// ثم يرسل إشعار FCM لبقية أفراد العائلة.
// السر المطلوب: FIREBASE_SERVICE_ACCOUNT (محتوى ملف مفتاح حساب الخدمة JSON كاملًا)

const PROJECT = 'iraqi-basket';
const FS = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
const MAX_AGE_MS = 3 * 60 * 1000; // لا يُرسل إشعار لحدث أقدم من ٣ دقائق

const TITLES = {
  add: '🛒 حاجة جديدة للبيت',
  bought: '✅ تم الشراء',
  unbought: '↩️ رجعت إلى القائمة',
  join: '👋 فرد جديد في السلة',
};

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400',
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...CORS } });

// ───────── أدوات التشفير ─────────
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlStr = (s) => b64url(new TextEncoder().encode(s));
const fromB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

let jwkCache = { keys: null, exp: 0 };
async function googleKeys() {
  if (jwkCache.keys && Date.now() < jwkCache.exp) return jwkCache.keys;
  const r = await fetch('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com');
  const data = await r.json();
  jwkCache = { keys: data.keys, exp: Date.now() + 3600 * 1000 };
  return data.keys;
}

async function verifyIdToken(token) {
  const [h, p, s] = token.split('.');
  if (!h || !p || !s) throw new Error('bad token');
  const header = JSON.parse(new TextDecoder().decode(fromB64url(h)));
  const payload = JSON.parse(new TextDecoder().decode(fromB64url(p)));
  const jwk = (await googleKeys()).find((k) => k.kid === header.kid);
  if (!jwk || header.alg !== 'RS256') throw new Error('unknown key');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, fromB64url(s), new TextEncoder().encode(`${h}.${p}`));
  const now = Math.floor(Date.now() / 1000);
  if (!ok || payload.aud !== PROJECT || payload.iss !== `https://securetoken.google.com/${PROJECT}`
      || payload.exp < now || !payload.sub) throw new Error('invalid token');
  return payload.sub;
}

let accessCache = { token: null, exp: 0 };
async function accessToken(env) {
  if (accessCache.token && Date.now() < accessCache.exp) return accessCache.token;
  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now, exp: now + 3600,
  };
  const unsigned = `${b64urlStr(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64urlStr(JSON.stringify(claims))}`;
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const key = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(pem), (c) => c.charCodeAt(0)),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${unsigned}.${b64url(sig)}`,
  });
  const data = await r.json();
  if (!data.access_token) throw new Error('token exchange failed');
  accessCache = { token: data.access_token, exp: Date.now() + (data.expires_in - 120) * 1000 };
  return data.access_token;
}

// ───────── Firestore REST ─────────
function plain(v) {
  if (!v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(plain);
  if ('mapValue' in v) return fields(v.mapValue.fields || {});
  return null;
}
const fields = (f) => Object.fromEntries(Object.entries(f || {}).map(([k, v]) => [k, plain(v)]));

async function getDoc(token, path) {
  const r = await fetch(`${FS}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`firestore ${r.status}`);
  return fields((await r.json()).fields);
}

async function getUsers(token, uids) {
  if (!uids.length) return [];
  const base = `projects/${PROJECT}/databases/(default)/documents`;
  const r = await fetch(`${FS}:batchGet`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ documents: uids.map((u) => `${base}/users/${u}`) }),
  });
  const list = await r.json();
  return list.filter((x) => x.found).map((x) => ({ uid: x.found.name.split('/').pop(), ...fields(x.found.fields) }));
}

async function removeToken(token, uid, fcmToken) {
  await fetch(`${FS}:commit`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      writes: [{
        transform: {
          document: `projects/${PROJECT}/databases/(default)/documents/users/${uid}`,
          fieldTransforms: [{ fieldPath: 'tokens', removeAllFromArray: { values: [{ stringValue: fcmToken }] } }],
        },
      }],
    }),
  });
}

// ───────── الإرسال ─────────
async function sendTo(token, uids, title, body, data) {
  const users = await getUsers(token, uids);
  let sent = 0;
  await Promise.all(users.flatMap((u) => (u.tokens || []).map(async (t) => {
    const r = await fetch(`https://fcm.googleapis.com/v1/projects/${PROJECT}/messages:send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: {
          token: t,
          notification: { title, body },
          data,
          android: {
            priority: 'HIGH',
            notification: { channel_id: 'basket', icon: 'ic_stat_basket', color: '#1A5A3E', sound: 'default' },
          },
          apns: { payload: { aps: { sound: 'default' } } },
        },
      }),
    });
    if (r.ok) { sent++; return; }
    const err = await r.text();
    if (r.status === 404 || err.includes('UNREGISTERED') || err.includes('INVALID_ARGUMENT')) await removeToken(token, u.uid, t);
  })));
  return sent;
}

const recent = (ts) => ts && Date.now() - Date.parse(ts) < MAX_AGE_MS;

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const url = new URL(req.url);
    if (req.method !== 'POST') return json({ ok: true, service: 'iraqi-basket-notify' });
    if (!env.FIREBASE_SERVICE_ACCOUNT) return json({ error: 'not configured' }, 503);

    try {
      const auth = req.headers.get('Authorization') || '';
      const uid = await verifyIdToken(auth.replace(/^Bearer\s+/i, ''));
      const { familyId, eventId } = await req.json();
      if (!/^[A-Za-z0-9]{10,40}$/.test(familyId || '')) return json({ error: 'bad family' }, 400);
      const token = await accessToken(env);
      const fam = await getDoc(token, `families/${familyId}`);
      if (!fam) return json({ error: 'no family' }, 404);
      const members = fam.members || {};

      if (url.pathname === '/notify') {
        if (!members[uid]) return json({ error: 'not a member' }, 403);
        if (!/^[A-Za-z0-9]{10,40}$/.test(eventId || '')) return json({ error: 'bad event' }, 400);
        const ev = await getDoc(token, `families/${familyId}/events/${eventId}`);
        if (!ev || ev.byUid !== uid || !recent(ev.at)) return json({ error: 'event rejected' }, 403);
        const to = Object.keys(members).filter((m) => m !== uid);
        const sent = await sendTo(token, to, TITLES[ev.type] || 'السلة العراقية', ev.text, { familyId, type: ev.type || '' });
        return json({ ok: true, sent });
      }

      if (url.pathname === '/request') {
        const rq = await getDoc(token, `families/${familyId}/requests/${uid}`);
        if (!rq || rq.status !== 'pending' || !recent(rq.createdAt)) return json({ error: 'request rejected' }, 403);
        const admins = Object.keys(members).filter((m) => members[m]?.admin);
        const sent = await sendTo(token, admins, '🔑 طلب انضمام إلى العائلة',
          `${rq.name} (${rq.role}) يطلب الانضمام إلى سلة «${fam.name}». افتح تبويب العائلة للموافقة.`,
          { familyId, type: 'request' });
        return json({ ok: true, sent });
      }

      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: String(e.message || e) }, 401);
    }
  },
};

