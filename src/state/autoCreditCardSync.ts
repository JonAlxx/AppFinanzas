import { Account, Recurring, Transaction } from '../data/types';
import { calculateStatementBalance } from '../data/selectors';
import { Action } from './reducer';

/** El recordatorio automático está activo salvo que se haya apagado explícitamente (undefined = true). */
export const isAutoPayReminderEnabled = (acc: Account): boolean => acc.autoPayReminder !== false;

/**
 * Función pura que proyecta las acciones necesarias para mantener la
 * Regla_Recurrente_Automática_TDC de cada tarjeta:
 *  - TDC con `paymentDay` y recordatorio activo → crea la regla si falta y sincroniza
 *    monto (saldo al corte exigible), día de pago y nombre.
 *  - TDC con `autoPayReminder === false` (o sin día de pago) → elimina la regla si existe.
 *
 * La regla es solo un recordatorio: su confirmación NUNCA crea un EXPENSE sobre la tarjeta,
 * sino un par de pago (EXPENSE en cuenta origen + INCOME en la TDC). Ver `CardPaymentSheet`.
 */
export function syncAutoCreditCardRule(
  accounts: Account[],
  recurring: Recurring[],
  transactions: Transaction[],
  now = Date.now(),
): Action[] {
  const actions: Action[] = [];

  for (const cc of accounts) {
    if (cc.type !== 'CREDIT_CARD') continue;
    const linkedRule = recurring.find(r => r.autoCreditCardId === cc.id);
    const wanted = !!cc.paymentDay && isAutoPayReminderEnabled(cc);

    if (!wanted) {
      // Solo se borra si el usuario apagó el recordatorio; si falta el día de pago se conserva la regla.
      if (linkedRule && !isAutoPayReminderEnabled(cc)) {
        actions.push({ type: 'DELETE_RECURRING', id: linkedRule.id });
      }
      continue;
    }

    const amount = calculateStatementBalance(cc, transactions, now);
    const note = `Pago de Tarjeta ${cc.name}`;

    if (!linkedRule) {
      actions.push({
        type: 'ADD_RECURRING',
        rule: {
          id: 'rec-cc-' + cc.id,
          type: 'EXPENSE',
          amount,
          accountId: cc.id,
          categoryId: 'cat-debt',
          note,
          frequency: 'monthly',
          dayOfMonth: cc.paymentDay,
          startDate: now,
          active: true,
          autoCreditCardId: cc.id,
        },
      });
    } else if (linkedRule.amount !== amount || linkedRule.dayOfMonth !== cc.paymentDay) {
      // La nota no se sincroniza para respetar ediciones del usuario.
      actions.push({
        type: 'UPDATE_RECURRING',
        rule: { ...linkedRule, amount, dayOfMonth: cc.paymentDay },
      });
    }
  }

  return actions;
}
