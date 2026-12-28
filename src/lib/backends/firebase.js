// Общая база Firestore: клиенты и кухня на разных устройствах.
// Включается, когда заданы VITE_FIREBASE_* (см. .env.example).
// Занятость слотов хранится в документе days/{restaurantId}_{yyyymmdd}; меняет её только
// сервер в транзакции, поэтому два клиента не смогут занять один слот сверх лимита.
import {
  collection,
  doc,
  getFirestore,
  onSnapshot,
  query,
  runTransaction,
  updateDoc,
  where
} from 'firebase/firestore';
import { getAuth } from 'firebase/auth';
import { firebaseApp } from '../firebaseApp.js';
import { sanitizeOrder } from '../checkout.js';
import { errorFromCode } from '../errors.js';
import { dayKey, startOfDay, DAY_MS } from '../time.js';
import { subscribeWithDayRollover } from '../dayRollover.js';

const db = getFirestore(firebaseApp);
const ORDER_API = '/.netlify/functions/order';

export const name = 'firebase';

const dayRef = (restaurantId, ms = Date.now()) => doc(db, 'days', `${restaurantId}_${dayKey(ms)}`);

// restaurantIds — список заведений, доступных вошедшему сотруднику (см. firestore.rules:
// allow list требует, чтобы запрос был ограничен по restaurantId, иначе Firestore его отклонит).
// Ограничение оператора `in` — 30 значений (проверено на эмуляторе); заведений в каталоге 18.
// ВАЖНО: два фильтра `in` перемножаются в дизъюнкции (18 заведений × 2 статуса = 36 > 30),
// поэтому «активные» заказы читаются отдельными запросами по одному статусу.
export function subscribeOrders(restaurantIds, cb) {
  return subscribeWithDayRollover(() => {
    // Кухне нужны две разные выборки:
    //  1) незавершённые заказы — независимо от даты создания. Фильтр «createdAt >= начало
    //     сегодняшнего дня» иначе уносит с экрана заказ, оформленный в 23:59 и ещё не выданный;
    //  2) всё, что создано сегодня — для истории выдач и метрик.
    const queries = [
      query(
        collection(db, 'orders'),
        where('createdAt', '>=', startOfDay()),
        where('restaurantId', 'in', restaurantIds)
      ),
      query(
        collection(db, 'orders'),
        where('restaurantId', 'in', restaurantIds),
        where('status', '==', 'pending')
      ),
      query(
        collection(db, 'orders'),
        where('restaurantId', 'in', restaurantIds),
        where('status', '==', 'cooking')
      ),
      query(
        collection(db, 'orders'),
        where('restaurantId', 'in', restaurantIds),
        where('status', '==', 'ready')
      )
    ];

    const lists = queries.map(() => []);
    let reported = 0;

    // Отдаём данные только когда ответили все запросы: иначе экран на секунду показывает
    // неполный список (сначала «сегодня», потом активные) и колонки прыгают.
    const emit = () => {
      const merged = new Map();
      for (const list of lists) for (const order of list) merged.set(order.id, order);
      cb([...merged.values()]);
    };

    const stops = queries.map((q, i) => {
      let first = true;
      const settle = () => {
        if (first) {
          first = false;
          reported += 1;
        }
        if (reported === queries.length) emit();
      };
      return onSnapshot(
        q,
        (snap) => {
          lists[i] = snap.docs.map((d) => sanitizeOrder({ ...d.data(), id: d.id }));
          settle();
        },
        (err) => {
          // Без индекса или при отказе правил показываем то, что успели получить,
          // вместо пустого экрана.
          console.error('orders subscription failed', err);
          settle();
        }
      );
    });

    return () => stops.forEach((stop) => stop());
  });
}

export function subscribeOrder(id, cb) {
  return onSnapshot(
    doc(db, 'orders', id),
    (snap) => cb(snap.exists() ? sanitizeOrder({ ...snap.data(), id: snap.id }) : null),
    (err) => {
      console.error('order subscription failed', err);
      cb(null);
    }
  );
}

export function subscribeSlots(restaurantId, cb) {
  // Смотрим сегодняшний и завтрашний день: после закрытия чекаут предлагает предзаказ
  // на следующий рабочий день, и занятость этих слотов тоже должна быть видна.
  // dayRef()/startOfDay() пересчитываются при пересоздании подписки после полуночи.
  return subscribeWithDayRollover(() => {
    const refs = [dayRef(restaurantId), dayRef(restaurantId, startOfDay() + DAY_MS)];
    const loads = [{}, {}];
    const toLoads = (snap) => {
      const raw = snap.exists() ? snap.data().slots || {} : {};
      const out = {};
      for (const [k, v] of Object.entries(raw)) out[Number(k)] = v;
      return out;
    };
    const emit = () => cb({ ...loads[0], ...loads[1] });
    const stops = refs.map((ref, i) =>
      onSnapshot(
        ref,
        (snap) => {
          loads[i] = toLoads(snap);
          emit();
        },
        (err) => console.error('slots subscription failed', err)
      )
    );
    return () => stops.forEach((stop) => stop());
  });
}

// Заказ, промокод и отмена идут через серверную функцию (server/orders.js): она сама берёт
// цены из меню и ведёт занятость слотов. Прямая запись закрыта в firestore.rules.
async function callServer(body, token) {
  const res = await fetch(ORDER_API, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify(body)
  });
  const data = await res.json();
  if (!res.ok) throw errorFromCode(data.error || 'server_error');
  return data;
}

export const newOrderId = () => doc(collection(db, 'orders')).id;

export const submitOrder = (input) =>
  callServer({ ...input, action: 'place' }).then((r) => r.order);

export const checkPromo = (input) => callServer({ ...input, action: 'promo' }).then((r) => r.promo);

export async function updateOrder(id, patch) {
  await updateDoc(doc(db, 'orders', id), patch);
}

// by: 'customer' (первые три минуты), 'system' (готовый заказ не забрали) или 'staff'.
// Кто отменяет, сервер проверяет сам: сотрудник подтверждает себя токеном входа.
export async function cancelOrder(id, { by = 'customer', reason = '' } = {}) {
  const token = by === 'staff' ? await getAuth(firebaseApp).currentUser?.getIdToken() : null;
  return (await callServer({ action: 'cancel', id, by, reason }, token)).ok;
}

// Переход статуса только из ожидаемого состояния. Без этого кухня могла «воскресить»
// отменённый заказ: markReady перезаписал бы cancelled на ready, а слот уже освобождён.
export async function transitionOrder(id, from, patch) {
  return runTransaction(db, async (tx) => {
    const ref = doc(db, 'orders', id);
    const snap = await tx.get(ref);
    if (!snap.exists() || snap.data().status !== from) return false;
    tx.update(ref, patch);
    return true;
  });
}

export async function resetAll() {
  throw new Error('Сброс недоступен для общей базы');
}

export async function clearDoneOrders() {
  throw new Error('Сброс недоступен для общей базы');
}
