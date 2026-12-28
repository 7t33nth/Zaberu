// Серверная функция заказа против эмулятора Firestore: цены, количество, слоты, лимиты,
// промокод и отмена. Запускается вместе с тестами правил: `npm run test:rules`.
import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { createHandler, createOrderService } from '../server/orders.js';
import { promos } from '../server/promos.js';
import { dishById } from '../src/data/index.js';
import { dayKey, startOfDay } from '../src/lib/time.js';

const PROJECT = 'order-server-test';
const app = initializeApp({ projectId: PROJECT });
const db = getFirestore(app);
after(() => deleteApp(app));

const PROMO = '3ABERUISHERE';
// Полдень в Алматы: NAVAT (r03) работает круглосуточно, лимит слота 3 порции
let clock;
const PICKUP = startOfDay() + 13 * 60 * 60 * 1000;
const IP = '203.0.113.7';

// Токен в тестах: просто email
const auth = { verifyIdToken: async (token) => ({ email: token }) };
const service = (over = {}) =>
  createOrderService({ db, auth, secret: 'test', now: () => clock, ...over });

let n = 0;
const orderInput = (over = {}) => ({
  id: `test${String(++n).padStart(16, '0')}`,
  restaurantId: 'r03',
  items: [{ id: 'r03-001', qty: 1 }],
  pickupAt: PICKUP,
  name: 'Айдар',
  comment: '',
  pay: 'online',
  ...over
});
const code = (expected) => (err) => (err.code || err.message) === expected;
const slotUsed = async (pickupAt = PICKUP) =>
  (await db.doc(`days/r03_${dayKey(pickupAt)}`).get()).data()?.slots?.[String(pickupAt)];
const promoUsed = async () => (await db.doc(`promoUses/${PROMO}`).get()).data()?.used;

beforeEach(async () => {
  clock = startOfDay() + 12 * 60 * 60 * 1000;
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  await fetch(`http://${host}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, {
    method: 'DELETE'
  });
  await db.doc('staff/navat@example.com').set({ restaurantIds: ['r03'] });
  await db.doc('staff/other@example.com').set({ restaurantIds: ['r01'] });
});

test('цена берётся из меню, что бы ни прислал клиент', async () => {
  const order = await service().place(
    orderInput({
      items: [{ id: 'r03-001', qty: 2, price: 1, name: 'Даром' }],
      total: 1,
      status: 'done',
      createdAt: clock + 1e10
    }),
    IP
  );
  assert.equal(order.total, 2 * dishById['r03-001'].price);
  assert.equal(order.items[0].name, dishById['r03-001'].name);
  assert.equal(order.status, 'pending');
  assert.equal(order.createdAt, clock);
  assert.equal(order.code, 'N-001');
  assert.equal(await slotUsed(), 2);
});

test('неверные количество и блюда отклоняются', async () => {
  const s = service();
  const bad = [
    [{ id: 'r03-001', qty: -1 }],
    [{ id: 'r03-001', qty: 0 }],
    [{ id: 'r03-001', qty: 1.5 }],
    [{ id: 'r03-001', qty: '1' }],
    [{ id: 'r03-001', qty: 4 }], // больше вместимости слота
    [
      { id: 'r03-001', qty: 2 },
      { id: 'r03-002', qty: -1 }
    ],
    [
      { id: 'r03-001', qty: 1 },
      { id: 'r03-001', qty: 1 }
    ],
    [{ id: 'r01-001', qty: 1 }], // чужое заведение
    [{ id: '__proto__', qty: 1 }],
    [null],
    [],
    5
  ];
  for (const items of bad) {
    await assert.rejects(s.place(orderInput({ items }), IP), code('invalid_order'));
  }
  for (const over of [{ restaurantId: 'nope' }, { id: '../days/x' }, { pickupAt: 'now' }]) {
    await assert.rejects(s.place(orderInput(over), IP), code('invalid_order'));
  }
  assert.equal((await db.collection('orders').get()).size, 0);
});

test('время выдачи: только слот, который приложение показало бы само', async () => {
  const s = service();
  for (const pickupAt of [clock - 60 * 60000, PICKUP + 1000, clock + 10 * 60 * 60000]) {
    await assert.rejects(s.place(orderInput({ pickupAt }), IP), code('slot_unavailable'));
  }
});

test('одновременные заказы не переполняют слот', async () => {
  const s = service();
  const results = await Promise.allSettled(
    Array.from({ length: 6 }, (_, i) => s.place(orderInput(), `10.0.0.${i}`))
  );
  const ok = results.filter((r) => r.status === 'fulfilled');
  assert.equal(ok.length, 3);
  assert.equal(new Set(ok.map((r) => r.value.code)).size, 3);
  assert.ok(results.filter((r) => r.reason).every((r) => code('slot_full')(r.reason)));
  assert.equal(await slotUsed(), 3);
});

test('повтор того же запроса не создаёт второй заказ', async () => {
  const s = service();
  const input = orderInput({ promo: PROMO });
  const [a, b] = [await s.place(input, IP), await s.place(input, IP)];
  assert.equal(a.code, b.code);
  assert.equal(await slotUsed(), 1);
  assert.equal(await promoUsed(), 1);
});

test('частота заказов с одного адреса ограничена', async () => {
  const s = service();
  await db.doc('days/x').set({});
  let placed = 0;
  const run = async () => {
    for (let i = 0; i < 25; i++) {
      const pickupAt = PICKUP + Math.floor(i / 3) * 5 * 60000;
      await s.place(orderInput({ pickupAt }), IP);
      placed++;
    }
  };
  await assert.rejects(run(), code('too_many'));
  assert.equal(placed, 20);
  clock += 10 * 60000; // окно прошло
  await s.place(orderInput({ pickupAt: PICKUP + 60 * 60000 }), IP);
});

test('промокод: 10% только на блюда акции, регистр и пробелы не важны', async () => {
  const s = service();
  assert.ok(promos[PROMO].dishIds.includes('r03-001'));
  assert.ok(!promos[PROMO].dishIds.includes('r03-005'));
  const items = [
    { id: 'r03-001', qty: 2 },
    { id: 'r03-005', qty: 1 }
  ];
  const sum = 2 * dishById['r03-001'].price + dishById['r03-005'].price;
  const discount = Math.round((2 * dishById['r03-001'].price) / 10);

  const preview = await s.checkPromo({ restaurantId: 'r03', items, promo: ' 3aberuishere ' }, IP);
  assert.deepEqual(preview, { code: PROMO, percent: 10, discount, total: sum - discount });
  assert.equal(await promoUsed(), undefined); // проверка лимит не тратит

  const order = await s.place(orderInput({ items, promo: PROMO }), IP);
  assert.equal(order.total, sum - discount);
  assert.deepEqual(order.promo, { code: PROMO, percent: 10 });
});

test('промокод: неизвестный код и заказ без блюд акции', async () => {
  const s = service();
  for (const promo of ['NOPE', '__proto__', 'constructor']) {
    await assert.rejects(s.place(orderInput({ promo }), IP), code('promo_invalid'));
  }
  await assert.rejects(
    s.place(orderInput({ items: [{ id: 'r03-005', qty: 1 }], promo: PROMO }), IP),
    code('promo_no_items')
  );
  await assert.rejects(s.checkPromo(orderInput(), IP), code('promo_invalid'));
});

test('промокод нельзя применить больше лимита на клиента, даже 10 запросами сразу', async () => {
  const s = service();
  const results = await Promise.allSettled(
    Array.from({ length: 10 }, (_, i) =>
      s.place(orderInput({ promo: PROMO, pickupAt: PICKUP + i * 5 * 60000 }), IP)
    )
  );
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 3);
  assert.ok(results.filter((r) => r.reason).every((r) => code('promo_limit')(r.reason)));
  assert.equal(await promoUsed(), 3);
});

test('общий лимит промокода не превышают и разные клиенты', async () => {
  const s = service({ promos: { [PROMO]: { ...promos[PROMO], maxUses: 2 } } });
  const results = await Promise.allSettled(
    Array.from({ length: 5 }, (_, i) =>
      s.place(orderInput({ promo: PROMO, pickupAt: PICKUP + i * 5 * 60000 }), `10.0.1.${i}`)
    )
  );
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 2);
  assert.equal(await promoUsed(), 2);
});

test('подбор промокодов упирается в лимит проверок', async () => {
  const s = service();
  const guess = () => s.checkPromo(orderInput({ promo: 'GUESS' }), IP);
  for (let i = 0; i < 30; i++) await assert.rejects(guess(), code('promo_invalid'));
  await assert.rejects(guess(), code('too_many'));
  // и правильный код после этого не раскрывается
  await assert.rejects(s.checkPromo(orderInput({ promo: PROMO }), IP), code('too_many'));
});

test('отмена клиентом: слот и промокод возвращаются ровно один раз', async () => {
  const s = service();
  const { id } = await s.place(orderInput({ promo: PROMO }), IP);
  await s.place(orderInput({ promo: PROMO }), IP);
  assert.equal(await s.cancel({ id, by: 'customer' }), true);
  assert.equal(await s.cancel({ id, by: 'customer' }), false);
  assert.equal(await slotUsed(), 1);
  assert.equal(await promoUsed(), 1);
  const order = (await db.doc(`orders/${id}`).get()).data();
  assert.equal(order.cancelledBy, 'customer');
  assert.equal(order.cancelledFrom, 'pending');
});

test('клиент не отменяет заказ после трёх минут и чужой готовый заказ', async () => {
  const s = service();
  const { id } = await s.place(orderInput(), IP);
  clock += 3 * 60000;
  assert.equal(await s.cancel({ id, by: 'customer' }), false);
  await db.doc(`orders/${id}`).update({ status: 'ready', readyAt: clock });
  assert.equal(await s.cancel({ id, by: 'system' }), false);
  clock += 3 * 60 * 60000;
  assert.equal(await s.cancel({ id, by: 'system' }), true); // не забрали за 3 часа
  assert.equal(await s.cancel({ id: 'nope', by: 'customer' }), false);
});

test('от имени кухни отменяет только сотрудник этого заведения', async () => {
  const s = service();
  const { id } = await s.place(orderInput(), IP);
  await db.doc(`orders/${id}`).update({ status: 'cooking' });
  const cancel = (token) => s.cancel({ id, by: 'staff', reason: 'Нет яиц' }, token);
  for (const token of [undefined, 'other@example.com', 'stranger@example.com']) {
    await assert.rejects(cancel(token), code('forbidden'));
  }
  assert.equal(await cancel('NAVAT@example.com'), true);
  const order = (await db.doc(`orders/${id}`).get()).data();
  assert.equal(order.cancelReason, 'Нет яиц');
  assert.equal(order.cancelledFrom, 'cooking');
  assert.equal(await slotUsed(), 0);
});

test('HTTP: коды ответов и мусор на входе', async () => {
  const handler = createHandler(() => service());
  const post = async (body, headers = {}) => {
    const res = await handler(new Request('http://x/', { method: 'POST', body, headers }), {
      ip: IP
    });
    return [res.status, await res.json()];
  };
  assert.equal((await handler(new Request('http://x/'), {})).status, 405);
  for (const body of ['', 'null', '[]', '{', '{"action":"nope"}', 'x'.repeat(10_001)]) {
    assert.deepEqual(await post(body), [400, { error: 'invalid_order' }]);
  }
  const [status, { order }] = await post(JSON.stringify({ action: 'place', ...orderInput() }));
  assert.equal(status, 200);
  assert.equal(order.code, 'N-001');
  const cancel = JSON.stringify({ action: 'cancel', id: order.id, by: 'staff' });
  assert.deepEqual(await post(cancel), [403, { error: 'forbidden' }]);
  assert.deepEqual(await post(cancel, { authorization: 'Bearer navat@example.com' }), [
    200,
    { ok: true }
  ]);
});

// Среда функций Netlify не умеет require() ES-модулей, а обычный Node 22+ умеет и такую ошибку
// прячет. Поэтому test:rules запускается с флагом --no-experimental-require-module.
test('функция Netlify загружается в условиях хостинга', async () => {
  assert.equal(process.features.require_module, false);
  const { default: handler } = await import('../netlify/functions/order.js');
  assert.equal((await handler(new Request('http://x/'), {})).status, 405);
});
