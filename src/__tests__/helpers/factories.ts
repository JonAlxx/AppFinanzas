import { Account, AppState, Recurring, Transaction } from '../../data/types';
import { initialState } from '../../state/reducer';

let seq = 0;
const nextId = (p: string) => `${p}-${++seq}`;

/** Fecha local (mes 0–11) a mediodía por defecto. */
export const at = (y: number, m: number, d: number, h = 12, min = 0) => new Date(y, m, d, h, min).getTime();

export function debit(overrides: Partial<Account> = {}): Account {
  return { id: nextId('deb'), name: 'Débito', type: 'DEBIT_CARD', initial: 0, color: 'indigo', icon: 'card', ...overrides };
}

export function card(overrides: Partial<Account> = {}): Account {
  return {
    id: nextId('cc'), name: 'Visa', type: 'CREDIT_CARD', initial: 0, color: 'indigo', icon: 'card',
    limit: 5_000_000, statementDay: 10, paymentDay: 30, ...overrides,
  };
}

export function expense(accountId: string, amount: number, date: number, overrides: Partial<Transaction> = {}): Transaction {
  return { id: nextId('exp'), type: 'EXPENSE', amount, date, accountId, categoryId: 'cat-food', ...overrides };
}

export function income(accountId: string, amount: number, date: number, overrides: Partial<Transaction> = {}): Transaction {
  return { id: nextId('inc'), type: 'INCOME', amount, date, accountId, categoryId: 'cat-salary', ...overrides };
}

/** Par de pago de TDC moderno (con transferPairId). */
export function cardPayment(sourceId: string, cardId: string, amount: number, date: number, pairId = nextId('pair')): [Transaction, Transaction] {
  return [
    { id: nextId('t-exp'), type: 'EXPENSE', amount, date, accountId: sourceId, categoryId: 'cat-debt', transferPairId: pairId },
    { id: nextId('t-inc'), type: 'INCOME', amount, date: date + 1, accountId: cardId, categoryId: 'cat-debt', transferPairId: pairId },
  ];
}

/** Par de pago antiguo (sin transferPairId) con ids `t-exp-X` / `t-inc-X+1` como en versiones previas. */
export function legacyCardPayment(sourceId: string, cardId: string, amount: number, date: number): [Transaction, Transaction] {
  return [
    { id: `t-exp-${date}`, type: 'EXPENSE', amount, date, accountId: sourceId, categoryId: 'cat-debt' },
    { id: `t-inc-${date + 1}`, type: 'INCOME', amount, date, accountId: cardId, categoryId: 'cat-debt' },
  ];
}

export function autoRule(cc: Account, overrides: Partial<Recurring> = {}): Recurring {
  return {
    id: 'rec-cc-' + cc.id, type: 'EXPENSE', amount: 0, accountId: cc.id, categoryId: 'cat-debt',
    note: `Pago de Tarjeta ${cc.name}`, frequency: 'monthly', dayOfMonth: cc.paymentDay,
    startDate: at(2026, 0, 1), active: true, autoCreditCardId: cc.id, ...overrides,
  };
}

export function stateWith(partial: Partial<AppState>): AppState {
  return { ...initialState(), ...partial };
}
