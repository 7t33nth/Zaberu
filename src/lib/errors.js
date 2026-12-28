export class SlotFullError extends Error {
  constructor() {
    super('slot_full');
    this.name = 'SlotFullError';
  }
}

// Отказ с понятным кодом: 'invalid_order', 'promo_invalid', 'too_many' и т. д.
// Коды одинаковы для сервера и demo-режима, тексты живут в словарях i18n.
export class OrderError extends Error {
  constructor(code) {
    super(code);
    this.name = 'OrderError';
    this.code = code;
  }
}

export const errorFromCode = (code) =>
  code === 'slot_full' ? new SlotFullError() : new OrderError(code);
