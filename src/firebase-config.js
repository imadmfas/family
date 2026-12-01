// إعدادات مشروع Firebase الخاص بالسلة العراقية (iraqi-basket)
// هذه المفاتيح عامة بطبيعتها؛ الحماية الفعلية في قواعد Firestore
export const firebaseConfig = {
  apiKey: 'AIzaSyBYKInaKYIVEwDRfCR-7A7UUsV6lW_1QPU',
  authDomain: 'iraqi-basket.firebaseapp.com',
  projectId: 'iraqi-basket',
  storageBucket: 'iraqi-basket.firebasestorage.app',
  messagingSenderId: '169075883274',
  appId: '1:169075883274:web:87624e746e4584ddaa4ef3',
};

export const isConfigured = !firebaseConfig.apiKey.startsWith('PUT_');

// خادم الإشعارات المجاني على Cloudflare Workers (مجلد worker/)
export const notifyUrl = 'https://iraqi-basket-notify.imad982.workers.dev';
