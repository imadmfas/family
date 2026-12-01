// ضع هنا إعدادات مشروع Firebase الخاص بالسلة العراقية
// (من: إعدادات المشروع ← تطبيقاتك ← تطبيق الويب ← SDK setup and configuration)
export const firebaseConfig = {
  apiKey: 'PUT_API_KEY_HERE',
  authDomain: 'PUT_PROJECT_ID.firebaseapp.com',
  projectId: 'PUT_PROJECT_ID',
  storageBucket: 'PUT_PROJECT_ID.firebasestorage.app',
  messagingSenderId: '000000000000',
  appId: 'PUT_APP_ID',
};

export const isConfigured = !firebaseConfig.apiKey.startsWith('PUT_');
