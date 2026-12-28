// Проверка и расчёт заказа. Один и тот же код работает на сервере и в demo-режиме.
// От клиента берём только id блюд и количество: цены, названия и скидка считаются здесь.
import { SlotFullError, OrderError } from './errors.js';
import { SLOT_MS, buildSlots, estimatePrepMinutes } from './time.js';

export const MAX_PER_DISH = 10;
const PAY_METHODS = ['online', 'kaspi'];

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

export const normalizePromoCode = (code) => text(code, 32).toUpperCase();

export function findPromo(promos, rawCode) {
  const code = normalizePromoCode(rawCode);
  if (!code || !Object.hasOwn(promos, code)) throw new OrderError('promo_invalid');
  return { code, ...promos[code] };
}

/** Блюда и количество из запроса -> строки с данными меню. Бросает invalid_order. */
export function resolveLines({ restaurantId, items }, { restaurantById, dishById }) {
  const restaurant =
    typeof restaurantId === 'string' && Object.hasOwn(restaurantById, restaurantId)
      ? restaurantById[restaurantId]
      : null;
  if (!restaurant || !Array.isArray(items) || !items.length) throw new OrderError('invalid_order');

  const seen = new Set();
  const lines = items.map((item) => {
    const id = item?.id;
    const qty = item?.qty;
    const dish = typeof id === 'string' && Object.hasOwn(dishById, id) ? dishById[id] : null;
    if (
      !dish ||
      !dish.available ||
      dish.restaurantId !== restaurant.id ||
      seen.has(id) ||
      !Number.isInteger(qty) ||
      qty < 1 ||
      qty > MAX_PER_DISH
    ) {
      throw new OrderError('invalid_order');
    }
    seen.add(id);
    return { dish, qty };
  });

  const units = lines.reduce((s, l) => s + l.qty, 0);
  if (units > restaurant.slotCapacity) throw new OrderError('invalid_order');
  return { restaurant, lines, units };
}

/** Сумма заказа. Скидка действует только на позиции из promo.dishIds. */
export function priceLines(lines, promo = null) {
  const items = lines.map(({ dish, qty }) => {
    const item = { id: dish.id, name: dish.name, qty, price: dish.price };
    if (promo?.dishIds.includes(dish.id)) {
      item.discount = Math.round((qty * dish.price * promo.percent) / 100);
    }
    return item;
  });
  const discount = items.reduce((s, i) => s + (i.discount || 0), 0);
  if (promo && !discount) throw new OrderError('promo_no_items');
  return { items, discount, total: items.reduce((s, i) => s + i.qty * i.price, 0) - discount };
}

// Пока человек заполняет имя, первый слот может уйти в прошлое, а часы устройства могут
// немного врать: даём один слот запаса.
const SLOT_GRACE_MS = SLOT_MS;

/** Время выдачи должно совпадать с одним из слотов, которые приложение показало бы само. */
export function assertPickupTime({ restaurant, lines, units, pickupAt, used, now }) {
  const prepMinutes = estimatePrepMinutes(lines, restaurant.slotCapacity);
  const offered = [now, now - SLOT_GRACE_MS].some((at) =>
    buildSlots({
      hours: restaurant.hours,
      prepMinutes,
      capacity: restaurant.slotCapacity,
      units,
      now: at
    }).some((slot) => slot.start === pickupAt)
  );
  if (!offered) throw new OrderError('slot_unavailable');
  if (used + units > restaurant.slotCapacity) throw new SlotFullError();
}

/** Поля заказа, которые не зависят от хранилища. */
export function buildOrder(input, { restaurant, lines, units }, promo = null) {
  const { items, discount, total } = priceLines(lines, promo);
  const order = {
    restaurantId: restaurant.id,
    items,
    units,
    total,
    pickupAt: input.pickupAt,
    name: text(input.name, 40),
    comment: text(input.comment, 140),
    pay: PAY_METHODS.includes(input.pay) ? input.pay : PAY_METHODS[0]
  };
  if (promo)
    Object.assign(order, { discount, promo: { code: promo.code, percent: promo.percent } });
  return order;
}

const str = (value) => (typeof value === 'string' ? value : '');

/**
 * Заказ из общей базы перед показом. Раньше записать туда можно было что угодно, и один
 * повреждённый документ ронял весь экран кухни: приводим поля к ожидаемым типам.
 */
export function sanitizeOrder(order) {
  return {
    ...order,
    code: str(order.code) || '—',
    name: str(order.name),
    comment: str(order.comment),
    cancelReason: str(order.cancelReason),
    total: Number(order.total) || 0,
    items: (Array.isArray(order.items) ? order.items : [])
      .filter((i) => i && typeof i === 'object')
      .map((i) => ({
        id: str(i.id),
        name: str(i.name),
        qty: Number(i.qty) || 0,
        price: Number(i.price) || 0,
        discount: Number(i.discount) || 0
      }))
  };
}
