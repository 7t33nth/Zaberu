// Тесты на сами правила безопасности Firestore — против настоящего эмулятора, а не
// пересказ правил в комментариях. Запускать через `npm run test:rules` (поднимает
// эмулятор через `firebase emulators:exec`); в обычный `npm test` не входит, так как
// требует запущенного эмулятора (Java) и работает заметно медленнее.
import { after, before, beforeEach, test } from 'node:test';
import fs from 'node:fs';
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails
} from '@firebase/rules-unit-testing';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  setDoc,
  updateDoc,
  where
} from 'firebase/firestore';

let testEnv;

const soon = () => Date.now() + 10 * 60000;

async function seed(fn) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => fn(ctx.firestore()));
}

before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: 'express-pickup-rules-test',
    firestore: { rules: fs.readFileSync('firestore.rules', 'utf8') }
  });
});

after(async () => {
  await testEnv?.cleanup();
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await seed(async (db) => {
    await setDoc(doc(db, 'staff', 'staffa@example.com'), { restaurantIds: ['r01'] });
    await setDoc(doc(db, 'staff', 'admin@example.com'), { restaurantIds: ['*'] });
    await setDoc(doc(db, 'orders', 'o1'), {
      restaurantId: 'r01',
      status: 'pending',
      units: 2,
      pickupAt: soon(),
      createdAt: Date.now()
    });
    await setDoc(doc(db, 'orders', 'o2'), {
      restaurantId: 'r02',
      status: 'pending',
      units: 2,
      pickupAt: soon(),
      createdAt: Date.now()
    });
  });
});

function ctxFor(email) {
  return testEnv.authenticatedContext(email, { email }).firestore();
}

// --- orders: cross-tenant scoping (regression test for the leak this session fixed) ---

test('staff for r01 can list r01 orders', async () => {
  const db = ctxFor('staffA@example.com');
  const q = query(collection(db, 'orders'), where('restaurantId', 'in', ['r01']));
  await assertSucceeds(getDocs(q));
});

test('staff for r01 cannot list r02 orders', async () => {
  const db = ctxFor('staffA@example.com');
  const q = query(collection(db, 'orders'), where('restaurantId', 'in', ['r02']));
  await assertFails(getDocs(q));
});

test('unauthenticated cannot list orders at all', async () => {
  const db = testEnv.unauthenticatedContext().firestore();
  const q = query(collection(db, 'orders'), where('restaurantId', 'in', ['r01']));
  await assertFails(getDocs(q));
});

test('staff for r01 can mark their own order ready', async () => {
  const db = ctxFor('staffA@example.com');
  await assertSucceeds(
    updateDoc(doc(db, 'orders', 'o1'), { status: 'ready', readyAt: Date.now() })
  );
});

test("staff for r01 cannot touch another restaurant's order", async () => {
  const db = ctxFor('staffA@example.com');
  await assertFails(updateDoc(doc(db, 'orders', 'o2'), { status: 'ready', readyAt: Date.now() }));
});

test('wildcard staff can list and update any restaurant', async () => {
  const db = ctxFor('admin@example.com');
  const q = query(collection(db, 'orders'), where('restaurantId', 'in', ['r01', 'r02']));
  await assertSucceeds(getDocs(q));
  await assertSucceeds(
    updateDoc(doc(db, 'orders', 'o2'), { status: 'ready', readyAt: Date.now() })
  );
});

// Кухня с доступом "*" подписывается сразу на все заведения каталога. Проверено на
// эмуляторе: оператор `in` принимает до 30 значений, так что 18 заведений проходят.
// Если заведений станет больше 30, запрос придётся разбивать на части.
test('wildcard staff can list all 18 restaurants in one query', async () => {
  const db = ctxFor('admin@example.com');
  const ids = Array.from({ length: 18 }, (_, i) => `r${String(i + 1).padStart(2, '0')}`);
  const q = query(collection(db, 'orders'), where('restaurantId', 'in', ids));
  await assertSucceeds(getDocs(q));
});

// «Активные» заказы читаются двумя запросами: `in` по 18 заведениям и `==` по статусу.
// Два фильтра `in` дали бы 36 дизъюнкций и были бы отклонены (лимит 30).
test('wildcard staff can list pending and ready orders across 18 restaurants', async () => {
  const db = ctxFor('admin@example.com');
  const ids = Array.from({ length: 18 }, (_, i) => `r${String(i + 1).padStart(2, '0')}`);
  for (const status of ['pending', 'ready']) {
    const q = query(
      collection(db, 'orders'),
      where('restaurantId', 'in', ids),
      where('status', '==', status)
    );
    await assertSucceeds(getDocs(q));
  }
});

// --- orders: create ---

// Заказ оформляет только сервер (tests/orderServer.test.js), напрямую его не создать никому:
// ни с правильными полями, ни с ценой 1 ₸, ни с отрицательным количеством.
const directOrder = (over = {}) => ({
  restaurantId: 'r01',
  status: 'pending',
  items: [{ id: 'r01-001', name: 'Роял Криспи Бокс', qty: 1, price: 4190 }],
  units: 1,
  total: 4190,
  pickupAt: soon(),
  createdAt: Date.now(),
  ...over
});

test('nobody can create an order directly, even a well-formed one', async () => {
  for (const db of [
    testEnv.unauthenticatedContext().firestore(),
    ctxFor('staffA@example.com'),
    ctxFor('admin@example.com')
  ]) {
    await assertFails(setDoc(doc(db, 'orders', 'new1'), directOrder()));
    await assertFails(setDoc(doc(db, 'orders', 'new2'), directOrder({ total: 1 })));
    await assertFails(setDoc(doc(db, 'orders', 'new3'), directOrder({ units: -1 })));
  }
});

test('nobody can change the price or contents of an existing order', async () => {
  for (const db of [testEnv.unauthenticatedContext().firestore(), ctxFor('admin@example.com')]) {
    await assertFails(updateDoc(doc(db, 'orders', 'o1'), { total: 1 }));
    await assertFails(updateDoc(doc(db, 'orders', 'o1'), { items: [] }));
    await assertFails(updateDoc(doc(db, 'orders', 'o1'), { promo: { code: 'X', percent: 100 } }));
  }
});

// --- orders: unauthenticated update paths (arrival) ---

test('unauthenticated can mark arrivedAt with a numeric timestamp', async () => {
  const db = testEnv.unauthenticatedContext().firestore();
  await assertSucceeds(updateDoc(doc(db, 'orders', 'o1'), { arrivedAt: Date.now() }));
});

test('unauthenticated cannot set arrivedAt to a non-number', async () => {
  const db = testEnv.unauthenticatedContext().firestore();
  await assertFails(updateDoc(doc(db, 'orders', 'o1'), { arrivedAt: 'now' }));
});

test('unauthenticated cannot change status directly to ready/done', async () => {
  const db = testEnv.unauthenticatedContext().firestore();
  await assertFails(updateDoc(doc(db, 'orders', 'o1'), { status: 'done' }));
});

// --- orders: подтверждение получения и запрет «выдано» в одностороннем порядке ---

const readyOrder = (overrides = {}) => ({
  restaurantId: 'r01',
  status: 'ready',
  units: 1,
  pickupAt: soon(),
  readyAt: Date.now(),
  createdAt: Date.now(),
  ...overrides
});

test('unauthenticated can confirm receipt of a ready order', async () => {
  await seed(async (db) => setDoc(doc(db, 'orders', 'rc1'), readyOrder()));
  const db = testEnv.unauthenticatedContext().firestore();
  await assertSucceeds(updateDoc(doc(db, 'orders', 'rc1'), { receivedAt: Date.now() }));
});

test('unauthenticated cannot confirm receipt of an order that is not ready yet', async () => {
  const db = testEnv.unauthenticatedContext().firestore();
  await assertFails(updateDoc(doc(db, 'orders', 'o1'), { receivedAt: Date.now() }));
});

test('confirming receipt closes the order atomically (receivedAt + issuedAt + done)', async () => {
  await seed(async (db) => setDoc(doc(db, 'orders', 'rc2'), readyOrder()));
  const db = testEnv.unauthenticatedContext().firestore();
  await assertSucceeds(
    updateDoc(doc(db, 'orders', 'rc2'), {
      receivedAt: Date.now(),
      issuedAt: Date.now(),
      status: 'done'
    })
  );
});

test('confirming receipt without issuedAt cannot sneak the status to done', async () => {
  await seed(async (db) => setDoc(doc(db, 'orders', 'rc2b'), readyOrder()));
  const db = testEnv.unauthenticatedContext().firestore();
  await assertFails(
    updateDoc(doc(db, 'orders', 'rc2b'), { receivedAt: Date.now(), status: 'done' })
  );
});

test('staff cannot mark an order done before the customer confirms', async () => {
  await seed(async (db) => setDoc(doc(db, 'orders', 'rc3'), readyOrder()));
  const db = ctxFor('staffA@example.com');
  await assertFails(updateDoc(doc(db, 'orders', 'rc3'), { status: 'done', issuedAt: Date.now() }));
});

test('staff can mark an order done once the customer confirmed', async () => {
  await seed(async (db) =>
    setDoc(doc(db, 'orders', 'rc4'), readyOrder({ receivedAt: Date.now() }))
  );
  const db = ctxFor('staffA@example.com');
  await assertSucceeds(
    updateDoc(doc(db, 'orders', 'rc4'), { status: 'done', issuedAt: Date.now() })
  );
});

test('staff can close an unconfirmed order 3 hours after the pickup time', async () => {
  await seed(async (db) =>
    setDoc(doc(db, 'orders', 'rc5'), readyOrder({ pickupAt: Date.now() - 4 * 60 * 60 * 1000 }))
  );
  const db = ctxFor('staffA@example.com');
  await assertSucceeds(
    updateDoc(doc(db, 'orders', 'rc5'), { status: 'done', issuedAt: Date.now() })
  );
});

// --- orders: отмена идёт только через сервер, иначе слот остался бы занятым ---

test('orders cannot be cancelled directly by the customer or the kitchen', async () => {
  await seed(async (db) => setDoc(doc(db, 'orders', 'ready1'), readyOrder()));
  for (const db of [
    testEnv.unauthenticatedContext().firestore(),
    ctxFor('staffA@example.com'),
    ctxFor('admin@example.com')
  ]) {
    await assertFails(updateDoc(doc(db, 'orders', 'o1'), { status: 'cancelled' }));
    await assertFails(updateDoc(doc(db, 'orders', 'ready1'), { status: 'cancelled' }));
    await assertFails(
      updateDoc(doc(db, 'orders', 'o1'), {
        status: 'cancelled',
        cancelledBy: 'customer',
        cancelledAt: Date.now(),
        cancelledFrom: 'pending'
      })
    );
  }
});

test('staff cannot revive a cancelled order', async () => {
  await seed(async (db) =>
    setDoc(doc(db, 'orders', 'dead'), readyOrder({ status: 'cancelled', cancelledBy: 'customer' }))
  );
  const db = ctxFor('staffA@example.com');
  await assertFails(updateDoc(doc(db, 'orders', 'dead'), { status: 'ready' }));
});

// --- staff/{email} ---

test('staff can read their own staff doc', async () => {
  const db = ctxFor('staffA@example.com');
  await assertSucceeds(getDoc(doc(db, 'staff', 'staffa@example.com')));
});

test("staff cannot read someone else's staff doc", async () => {
  const db = ctxFor('staffA@example.com');
  await assertFails(getDoc(doc(db, 'staff', 'admin@example.com')));
});

test('email lookup is case-insensitive against the lowercase doc id', async () => {
  const db = ctxFor('StaffA@Example.com');
  await assertSucceeds(getDoc(doc(db, 'staff', 'staffa@example.com')));
});

test('clients can never write to the staff collection, even their own doc', async () => {
  const db = ctxFor('staffA@example.com');
  await assertFails(setDoc(doc(db, 'staff', 'staffa@example.com'), { restaurantIds: ['*'] }));
});

test('a signed-in user without a staff doc gets nothing', async () => {
  const db = ctxFor('stranger@example.com');
  await assertFails(getDocs(query(collection(db, 'orders'), where('restaurantId', '==', 'r01'))));
  await assertFails(updateDoc(doc(db, 'orders', 'o1'), { status: 'cooking' }));
});

// --- days/{dayId} ---

test('slot load is readable by everyone and writable by nobody', async () => {
  await seed(async (db) => setDoc(doc(db, 'days', 'r01_20260501'), { seq: 3, slots: { 111: 2 } }));
  for (const db of [
    testEnv.unauthenticatedContext().firestore(),
    ctxFor('staffA@example.com'),
    ctxFor('admin@example.com')
  ]) {
    const ref = doc(db, 'days', 'r01_20260501');
    await assertSucceeds(getDoc(ref));
    await assertFails(setDoc(ref, { slots: { 111: 9999 } }, { merge: true }));
    await assertFails(setDoc(ref, { slots: { 111: -100 } }, { merge: true }));
    await assertFails(deleteDoc(ref));
    await assertFails(setDoc(doc(db, 'days', 'r01_20260502'), { seq: 1, slots: { 1: 1 } }));
  }
});

// --- служебные коллекции сервера ---

test('promo counters and rate limits are closed to clients', async () => {
  const paths = ['promoUses/3ABERUISHERE', 'orderPromos/o1', 'limits/orders_x'];
  await seed(async (db) => Promise.all(paths.map((p) => setDoc(doc(db, p), { used: 1 }))));
  for (const db of [testEnv.unauthenticatedContext().firestore(), ctxFor('admin@example.com')]) {
    for (const path of paths) {
      await assertFails(getDoc(doc(db, path)));
      await assertFails(setDoc(doc(db, path), { used: 0 }));
    }
  }
});
