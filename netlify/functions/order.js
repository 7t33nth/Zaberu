// POST /.netlify/functions/order: { action: 'place' | 'promo' | 'cancel', ... }
// Нужна переменная окружения FIREBASE_SERVICE_ACCOUNT: JSON сервисного ключа целиком.
// Без префикса VITE_, иначе ключ попадёт в код страницы.
import { cert, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { createHandler, createOrderService } from '../../server/orders.js';

let service;

function getService() {
  if (!service) {
    const account = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || 'null');
    if (!account) throw new Error('FIREBASE_SERVICE_ACCOUNT is not set');
    const app = initializeApp({ credential: cert(account) });
    service = createOrderService({
      db: getFirestore(app),
      auth: getAuth(app),
      secret: account.private_key
    });
  }
  return service;
}

export default createHandler(getService);
