// Серверная часть заказа: единственное место, которое пишет заказы и занятость слотов.
// Браузеру прямая запись запрещена в firestore.rules.
import { createHmac } from 'node:crypto';
import { dishById, restaurantById } from '../src/data/index.js';
import {
  assertPickupTime,
  buildOrder,
  findPromo,
  priceLines,
  resolveLines
} from '../src/lib/checkout.js';
import { OrderError } from '../src/lib/errors.js';
import { CANCEL_WINDOW_MS, RECEIVE_GRACE_MS, dayKey } from '../src/lib/time.js';
import { promos as defaultPromos } from './promos.js';

const LIMIT_WINDOW_MS = 10 * 60 * 1000;
const MAX_ORDERS = 20; // заказов с одного IP за LIMIT_WINDOW_MS
const MAX_PROMO_CHECKS = 30; // проверок промокода с одного IP за то же время
const ORDER_ID = /^[A-Za-z0-9]{20}$/;

const usedUnits = (daySnap, slotKey) => {
  const used = daySnap.data()?.slots?.[slotKey];
  return Number.isInteger(used) && used > 0 ? used : 0;
};

/**
 * db и auth: Firestore и Auth из firebase-admin; secret: ключ для хеша IP (сам адрес
 * в базу не попадает); promos и now подменяются в тестах.
 */
export function createOrderService({ db, auth, secret, promos = defaultPromos, now = Date.now }) {
  const clientKey = (ip) =>
    createHmac('sha256', secret)
      .update(String(ip || 'unknown'))
      .digest('hex')
      .slice(0, 32);
  const limitRef = (kind, client) => db.doc(`limits/${kind}_${client}`);

  // Окно считается от первого запроса; старый документ просто перезаписывается.
  function nextLimit(snap, max) {
    const at = now();
    const { since = 0, count = 0 } = snap.data() || {};
    if (at - since >= LIMIT_WINDOW_MS) return { since: at, count: 1 };
    if (count >= max) throw new OrderError('too_many');
    return { since, count: count + 1 };
  }

  // Считаем каждую проверку, а не только неудачную: иначе коды можно подбирать перебором.
  async function takePromo(rawCode, client) {
    if (!rawCode) return null;
    const ref = limitRef('promo', client);
    await db.runTransaction(async (tx) => {
      tx.set(ref, nextLimit(await tx.get(ref), MAX_PROMO_CHECKS));
    });
    return findPromo(promos, rawCode);
  }

  const promoRefs = (code, client, at) => [
    db.doc(`promoUses/${code}`),
    db.doc(`promoUses/${code}/clients/${dayKey(at)}_${client}`)
  ];

  function assertPromoLeft(promo, [total, mine]) {
    if ((total.data()?.used || 0) >= promo.maxUses) throw new OrderError('promo_limit');
    if ((mine.data()?.used || 0) >= promo.perClientPerDay) throw new OrderError('promo_limit');
  }

  async function checkPromo(input, ip) {
    const client = clientKey(ip);
    const { lines } = resolveLines(input, { restaurantById, dishById });
    const promo = await takePromo(input.promo || ' ', client);
    const { discount, total } = priceLines(lines, promo);
    assertPromoLeft(promo, await db.getAll(...promoRefs(promo.code, client, now())));
    return { code: promo.code, percent: promo.percent, discount, total };
  }

  async function place(input, ip) {
    if (!ORDER_ID.test(input.id)) throw new OrderError('invalid_order');
    const client = clientKey(ip);
    const resolved = resolveLines(input, { restaurantById, dishById });
    const promo = await takePromo(input.promo, client);
    const order = buildOrder(input, resolved, promo);
    // До чтения базы: из этого времени строится путь к документу дня
    if (!Number.isSafeInteger(order.pickupAt)) throw new OrderError('invalid_order');

    const at = now();
    const slotKey = String(order.pickupAt);
    const orderRef = db.doc(`orders/${input.id}`);
    const dayRef = db.doc(`days/${order.restaurantId}_${dayKey(order.pickupAt)}`);
    const limit = limitRef('orders', client);
    const usesRefs = promo ? promoRefs(promo.code, client, at) : [];

    return db.runTransaction(async (tx) => {
      const [existing, daySnap, limitSnap, ...uses] = await tx.getAll(
        orderRef,
        dayRef,
        limit,
        ...usesRefs
      );
      // Повтор того же запроса (обрыв связи, двойное нажатие) не создаёт второй заказ
      if (existing.exists) return { id: existing.id, ...existing.data() };

      const nextCount = nextLimit(limitSnap, MAX_ORDERS);
      const used = usedUnits(daySnap, slotKey);
      assertPickupTime({ ...resolved, pickupAt: order.pickupAt, used, now: at });
      if (promo) assertPromoLeft(promo, uses);

      const seq = (daySnap.data()?.seq || 0) + 1;
      const saved = {
        ...order,
        code: `${resolved.restaurant.code}-${String(seq).padStart(3, '0')}`,
        status: 'pending',
        createdAt: at
      };
      tx.set(orderRef, saved);
      tx.set(dayRef, { seq, slots: { [slotKey]: used + order.units } }, { merge: true });
      tx.set(limit, nextCount);
      if (promo) {
        uses.forEach((snap) => tx.set(snap.ref, { used: (snap.data()?.used || 0) + 1 }));
        // Заказ читают по ссылке без входа, поэтому данные для возврата промокода лежат отдельно
        tx.set(db.doc(`orderPromos/${orderRef.id}`), { refs: usesRefs.map((ref) => ref.path) });
      }
      return { id: orderRef.id, ...saved };
    });
  }

  async function staffRestaurants(token) {
    if (!token) return [];
    try {
      const { email } = await auth.verifyIdToken(token);
      const snap = email ? await db.doc(`staff/${email.toLowerCase()}`).get() : null;
      const ids = snap?.data()?.restaurantIds;
      return Array.isArray(ids) ? ids : [];
    } catch {
      return [];
    }
  }

  // by: 'customer' (свежий заказ), 'system' (готовый заказ не забрали) или 'staff' (нужен вход).
  // Возвращает false, если отменять уже нечего.
  async function cancel({ id, by, reason }, token) {
    if (typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id)) throw new OrderError('invalid_order');
    if (!['customer', 'system', 'staff'].includes(by)) throw new OrderError('invalid_order');
    const allowed = by === 'staff' ? await staffRestaurants(token) : [];
    const orderRef = db.doc(`orders/${id}`);
    const promoRef = db.doc(`orderPromos/${id}`);

    return db.runTransaction(async (tx) => {
      const [snap, promoSnap] = await tx.getAll(orderRef, promoRef);
      if (!snap.exists) return false;
      const order = snap.data();
      const { status } = order;
      const at = now();

      if (by === 'staff') {
        if (!allowed.includes('*') && !allowed.includes(order.restaurantId)) {
          throw new OrderError('forbidden');
        }
        if (!['pending', 'cooking', 'ready'].includes(status)) return false;
      } else if (by === 'customer') {
        if (status !== 'pending' || at >= order.createdAt + CANCEL_WINDOW_MS) return false;
      } else if (
        status !== 'ready' ||
        at < (order.readyAt || order.pickupAt || 0) + RECEIVE_GRACE_MS
      ) {
        return false;
      }

      const slotKey = String(order.pickupAt);
      const dayRef = db.doc(`days/${order.restaurantId}_${dayKey(order.pickupAt)}`);
      const daySnap = await tx.get(dayRef);
      // Промокод возвращается, если еду ещё не приготовили
      const usesRefs = promoSnap.exists && status !== 'ready' ? promoSnap.data().refs : [];
      const uses = usesRefs.length ? await tx.getAll(...usesRefs.map((path) => db.doc(path))) : [];

      const patch = {
        status: 'cancelled',
        cancelledBy: by,
        cancelledAt: at,
        cancelledFrom: status
      };
      if (by === 'staff') {
        patch.cancelReason = (typeof reason === 'string' ? reason : '').trim().slice(0, 200);
      }
      tx.update(orderRef, patch);
      if (daySnap.exists) {
        const left = Math.max(0, usedUnits(daySnap, slotKey) - (order.units || 0));
        tx.set(dayRef, { slots: { [slotKey]: left } }, { merge: true });
      }
      uses.forEach((s) => tx.set(s.ref, { used: Math.max(0, (s.data()?.used || 0) - 1) }));
      return true;
    });
  }

  return { place, checkPromo, cancel };
}

const STATUS = { forbidden: 403, too_many: 429, slot_full: 409, slot_unavailable: 409 };

/** HTTP-обёртка: Request -> Response. */
export function createHandler(getService) {
  const json = (body, status = 200) =>
    Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

  return async (req, context) => {
    if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    try {
      const raw = await req.text();
      if (raw.length > 10_000) return json({ error: 'invalid_order' }, 400);
      let input = null;
      try {
        input = JSON.parse(raw);
      } catch {
        /* ниже ответим invalid_order */
      }
      if (!input || typeof input !== 'object') return json({ error: 'invalid_order' }, 400);

      const service = getService();
      const token = /^Bearer (.+)$/.exec(req.headers.get('authorization') || '')?.[1];
      if (input.action === 'place') return json({ order: await service.place(input, context?.ip) });
      if (input.action === 'promo') {
        return json({ promo: await service.checkPromo(input, context?.ip) });
      }
      if (input.action === 'cancel') return json({ ok: await service.cancel(input, token) });
      return json({ error: 'invalid_order' }, 400);
    } catch (err) {
      // У SlotFullError код лежит в message, у OrderError в code
      const code =
        err.name === 'SlotFullError' ? 'slot_full' : err.name === 'OrderError' && err.code;
      if (code) return json({ error: code }, STATUS[code] || 400);
      console.error('order function failed', err);
      return json({ error: 'server_error' }, 500);
    }
  };
}
