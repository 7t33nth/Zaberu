import { expect, test } from '@playwright/test';

const DISH = 'Яичница глазунья (150 гр.)';

// Полдень в Алматы: результат не зависит от времени запуска и часов работы заведений
test.beforeEach(async ({ context }) => {
  await context.clock.install({ time: new Date('2026-06-15T12:00:00+05:00') });
});

async function placeOrder(page) {
  await page.goto('/restaurant/r03');
  await page.getByRole('button', { name: `Добавить: ${DISH}` }).click();
  // На десктопе кнопка в боковой корзине, на телефоне в нижней плашке
  await page
    .getByRole('button', { name: /Выбрать время/ })
    .filter({ visible: true })
    .click();

  const sheet = page.getByRole('dialog', { name: 'Оформление заказа' });
  // 5 минут готовки после 12:00 с секундами: ближайший целый слот 12:10
  await expect(sheet.getByLabel('Забрать в')).toHaveValue('12:10');
  await sheet.getByRole('button', { name: 'Далее' }).click();
  await sheet.getByLabel('Имя для выдачи (необязательно)').fill('Айдар');
  await sheet.getByRole('button', { name: /^Оплатить/ }).click();

  await expect(page).toHaveURL(/\/order\/.+/);
  const code = page.getByText(/^N-\d{3}$/).first();
  await expect(code).toBeVisible();
  return code.innerText();
}

async function openKitchen(context) {
  const kitchen = await context.newPage();
  await kitchen.goto('/staff/r03');
  return kitchen;
}

test('поиск находит заведение и открывает его меню', async ({ page }) => {
  await page.goto('/');
  const navat = page.getByRole('heading', { name: 'NAVAT', exact: true });
  const burgerKing = page.getByRole('heading', { name: 'Burger King', exact: true });
  await expect(navat).toBeVisible();
  await expect(burgerKing).toBeVisible();

  await page.getByPlaceholder('Найти заведение').filter({ visible: true }).fill('navat');
  await expect(burgerKing).toBeHidden();
  await navat.click();
  await expect(page).toHaveURL(/\/restaurant\/r03$/);
});

test('заказ проходит путь от корзины до выдачи', async ({ page, context }) => {
  const code = await placeOrder(page);

  const kitchen = await openKitchen(context);
  const pending = kitchen.getByRole('region', { name: 'Ожидают подтверждения' });
  const cooking = kitchen.getByRole('region', { name: 'Приняты кухней' });
  const ready = kitchen.getByRole('region', { name: 'Готовы к выдаче' });

  await expect(pending.getByText(code, { exact: true })).toBeVisible();
  await expect(pending.getByText(/Айдар/)).toBeVisible();
  await pending.getByRole('button', { name: 'Принять в работу' }).click();
  await expect(cooking.getByText(code, { exact: true })).toBeVisible();
  await cooking.getByRole('button', { name: 'Готов к выдаче' }).click();
  await expect(ready.getByText(code, { exact: true })).toBeVisible();

  // Страница клиента обновляется сама, без перезагрузки
  await page.getByRole('button', { name: 'Да, получил(а)!' }).click();
  await expect(page.getByText('Чек не актуален')).toBeVisible();
  await expect(page.getByText('На главную', { exact: true })).toBeVisible();
  await expect(ready.getByText(code, { exact: true })).toBeHidden();
  await expect(kitchen.getByRole('region', { name: 'Выданные' })).toContainText(code);
});

test('клиент отменяет свежий заказ', async ({ page, context }) => {
  const code = await placeOrder(page);
  const kitchen = await openKitchen(context);
  await expect(kitchen.getByText(code, { exact: true })).toBeVisible();

  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: /^Отменить заказ/ }).click();

  await expect(page.getByText('Вы отменили заказ')).toBeVisible();
  await expect(kitchen.getByText(code, { exact: true })).toBeHidden();
});

test('кухня отменяет заказ, и клиент видит причину', async ({ page, context }) => {
  await placeOrder(page);
  const kitchen = await openKitchen(context);
  await kitchen.getByRole('button', { name: 'Отменить заказ' }).click();

  const sheet = kitchen.getByRole('dialog', { name: 'Отменить заказ?' });
  await sheet.getByLabel('Причина отмены (необязательно)').fill('Закончились яйца');
  await sheet.getByRole('button', { name: 'Отменить заказ' }).click();

  await expect(page.getByText('Закончились яйца')).toBeVisible();
});

test('неизвестный заказ показывает понятную ошибку', async ({ page }) => {
  await page.goto('/order/nope');
  await expect(page.getByRole('heading', { name: 'Заказ не найден' })).toBeVisible();
});

test('язык интерфейса переключается на английский', async ({ page }) => {
  await page.goto('/');
  const title = page.getByRole('heading', { level: 1 }).filter({ visible: true });
  await expect(title).toContainText('Обед без ожидания');
  await page.getByRole('button', { name: 'EN', exact: true }).filter({ visible: true }).click();
  await expect(title).toContainText('Lunch without the wait');
});

test('промокод снижает цену только на блюда акции', async ({ page }) => {
  await page.goto('/restaurant/r03');
  await page.getByRole('button', { name: `Добавить: ${DISH}` }).click();
  await page
    .getByRole('button', { name: /Выбрать время/ })
    .filter({ visible: true })
    .click();
  const sheet = page.getByRole('dialog', { name: 'Оформление заказа' });
  await sheet.getByRole('button', { name: 'Далее' }).click();

  const promo = sheet.getByLabel('Промокод (необязательно)');
  await promo.fill('nope');
  await sheet.getByRole('button', { name: 'Применить' }).click();
  await expect(sheet.getByText('Такого промокода нет.')).toBeVisible();

  await promo.fill('3aberuishere');
  await sheet.getByRole('button', { name: 'Применить' }).click();
  // 1650 ₸ − 10%
  const pay = sheet.getByRole('button', { name: /^Оплатить · 1\s485/ });
  await expect(pay).toBeVisible();
  await pay.click();

  await expect(page).toHaveURL(/\/order\/.+/);
  await expect(page.getByText(/Промокод 3ABERUISHERE/)).toBeVisible();
  await expect(page.getByText(/^1\s485/)).toBeVisible();
});
