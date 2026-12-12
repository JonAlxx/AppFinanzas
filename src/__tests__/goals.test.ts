import { goalEffect, migrateLegacyGoalWithdrawals } from '../data/goals';
import { SavingsGoal, Transaction } from '../data/types';
import { reducer } from '../state/reducer';
import { at, debit, stateWith } from './helpers/factories';

const savings = debit({ id: 'sav', type: 'SAVINGS', initial: 0 });
const deb = debit({ id: 'deb', initial: 1_000_000 });

function goal(overrides: Partial<SavingsGoal> = {}): SavingsGoal {
  return {
    id: 'g1', name: 'Viaje', target: 100_000, current: 0, accountId: savings.id,
    deadline: null, color: 'indigo', icon: 'plane', ...overrides,
  };
}

const deposit = (amount: number, overrides: Partial<Transaction> = {}): Transaction => ({
  id: 'dep', type: 'TRANSFER', amount, date: at(2026, 5, 1), accountId: deb.id,
  destinationAccountId: savings.id, destinationGoalId: 'g1', note: 'Abono a meta: Viaje', ...overrides,
});

const withdrawal = (amount: number, overrides: Partial<Transaction> = {}): Transaction => ({
  id: 'wd', type: 'TRANSFER', amount, date: at(2026, 5, 2), accountId: savings.id,
  destinationAccountId: deb.id, sourceGoalId: 'g1', note: 'Retiro de meta: Viaje', ...overrides,
});

const base = (g = goal()) => stateWith({ accounts: [deb, savings], goals: [g] });
const current = (s: ReturnType<typeof base>, id = 'g1') => s.goals.find(g => g.id === id)!.current;

describe('goalEffect', () => {
  it('abono (+) por destinationGoalId, retiro (−) por sourceGoalId, nada en otros casos', () => {
    expect(goalEffect(deposit(5))).toEqual({ goalId: 'g1', delta: 5 });
    expect(goalEffect(withdrawal(5))).toEqual({ goalId: 'g1', delta: -5 });
    expect(goalEffect({ ...deposit(5), type: 'EXPENSE' })).toBeNull();
  });
});

describe('reducer: metas 100% simétricas', () => {
  it('ADD_TX / DELETE_TX de un abono', () => {
    let s = reducer(base(), { type: 'ADD_TX', tx: deposit(30_000) });
    expect(current(s)).toBe(30_000);
    s = reducer(s, { type: 'DELETE_TX', id: 'dep' });
    expect(current(s)).toBe(0);
  });

  it('ADD_TX / DELETE_TX de un retiro (antes no se revertía)', () => {
    let s = reducer(base(goal({ current: 50_000 })), { type: 'ADD_TX', tx: withdrawal(20_000) });
    expect(current(s)).toBe(30_000);
    s = reducer(s, { type: 'DELETE_TX', id: 'wd' });
    expect(current(s)).toBe(50_000);
  });

  it('ADD_TXS aplica todos los efectos', () => {
    const s = reducer(base(goal({ current: 10_000 })), { type: 'ADD_TXS', txs: [deposit(30_000), withdrawal(5_000)] });
    expect(current(s)).toBe(35_000);
  });

  it('UPDATE_TX revierte el efecto anterior y aplica el nuevo (monto, meta y tipo)', () => {
    const two = [goal(), goal({ id: 'g2', name: 'Auto' })];
    let s = reducer(stateWith({ accounts: [deb, savings], goals: two }), { type: 'ADD_TX', tx: deposit(30_000) });
    s = reducer(s, { type: 'UPDATE_TX', tx: deposit(45_000) });
    expect(current(s)).toBe(45_000);
    s = reducer(s, { type: 'UPDATE_TX', tx: deposit(45_000, { destinationGoalId: 'g2' }) });
    expect([current(s, 'g1'), current(s, 'g2')]).toEqual([0, 45_000]);
    s = reducer(s, { type: 'UPDATE_TX', tx: deposit(45_000, { destinationGoalId: null }) });
    expect(current(s, 'g2')).toBe(0);
  });

  it('piso en 0 y `completed` no se corrompe al cruzar el objetivo', () => {
    const done = goal({ current: 100_000, completed: true, completedDate: at(2026, 5, 3) });
    let s = reducer(base(done), { type: 'ADD_TX', tx: withdrawal(150_000) });
    expect(current(s)).toBe(0);
    expect(s.goals[0].completed).toBe(true);
    s = reducer(base(goal({ current: 90_000 })), { type: 'ADD_TX', tx: deposit(20_000) });
    expect(current(s)).toBe(110_000);
    expect(s.goals[0].completed).toBeUndefined();
  });
});

describe('retiros antiguos sin vínculo', () => {
  const legacy: Transaction = withdrawal(20_000, { sourceGoalId: undefined });

  it('se vinculan solo con coincidencia única de nombre y cuenta (idempotente)', () => {
    const migrated = migrateLegacyGoalWithdrawals([goal()], [legacy]);
    expect(migrated[0].sourceGoalId).toBe('g1');
    expect(migrateLegacyGoalWithdrawals([goal()], migrated)).toBe(migrated);
    const ambiguous = [goal(), goal({ id: 'g2' })];
    expect(migrateLegacyGoalWithdrawals(ambiguous, [legacy])[0].sourceGoalId).toBeUndefined();
    expect(migrateLegacyGoalWithdrawals([goal({ accountId: 'otra' })], [legacy])[0].sourceGoalId).toBeUndefined();
  });

  it('IMPORT_STATE los migra y borrarlos después devuelve el dinero a la meta', () => {
    let s = reducer(stateWith({}), {
      type: 'IMPORT_STATE',
      state: stateWith({ accounts: [deb, savings], goals: [goal({ current: 30_000 })], transactions: [legacy] }),
    });
    expect(s.transactions[0].sourceGoalId).toBe('g1');
    s = reducer(s, { type: 'DELETE_TX', id: legacy.id });
    expect(current(s)).toBe(50_000);
  });
});
