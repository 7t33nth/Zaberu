import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeOrder } from '../src/lib/checkout.js';
import { promos } from '../server/promos.js';
import { dishById, restaurants } from '../src/data/index.js';

test('повреждённый заказ приводится к виду, который экран кухни может показать', () => {
  const broken = sanitizeOrder({ id: 'x', items: 5, name: { a: 1 }, comment: [], total: 'NaN' });
  assert.deepEqual(broken.items, []);
  assert.equal(broken.name, '');
  assert.equal(broken.comment, '');
  assert.equal(broken.total, 0);
  assert.deepEqual(sanitizeOrder({ items: [null, { name: {}, qty: 'x' }] }).items, [
    { id: '', name: '', qty: 0, price: 0, discount: 0 }
  ]);
});

test('блюда акции есть в меню, доступны и представлены в каждом заведении', () => {
  for (const [code, promo] of Object.entries(promos)) {
    assert.equal(code, code.toUpperCase());
    assert.ok(promo.percent > 0 && promo.percent <= 100);
    assert.ok(promo.dishIds.every((id) => dishById[id]?.available));
  }
  const covered = new Set(promos['3ABERUISHERE'].dishIds.map((id) => dishById[id].restaurantId));
  assert.equal(covered.size, restaurants.length);
});
