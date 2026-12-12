import { computeAccountBalance, computeTotals } from '../data/selectors';
import { buildBackupPayload, describeImportReport, sanitizeImportedState } from '../data/importState';
import { AppState } from '../data/types';
import { reducer } from '../state/reducer';
import { at, card, cardPayment, debit, expense, income, stateWith } from './helpers/factories';

const deb = debit({ id: 'deb', initial: 100_000 });
const cc = card({ id: 'cc' });

function ok(raw: unknown) {
  const r = sanitizeImportedState(raw);
  if (!r.ok) throw new Error(r.error);
  return r;
}

describe('sanitizeImportedState: estructura base', () => {
  it.each([
    [null], [[]], ['texto'], [42], [{}], [{ accounts: [] }], [{ accounts: {}, transactions: [] }],
  ])('rechaza %p con mensaje en español', (raw) => {
    const r = sanitizeImportedState(raw);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/respaldo|copia de seguridad/i);
  });

  it('rechaza respaldos de otra aplicación', () => {
    const r = sanitizeImportedState({ __backup: { app: 'OtraApp' }, accounts: [], transactions: [] });
    expect(r.ok).toBe(false);
  });

  it('rechaza cuentas sin ningún objeto válido', () => {
    expect(sanitizeImportedState({ accounts: [1, 'x'], transactions: [] }).ok).toBe(false);
  });

  it('acepta un estado mínimo y completa valores por defecto', () => {
    const { state } = ok({ accounts: [deb], transactions: [] });
    expect(state).toMatchObject({ currency: 'MXN', biometricLock: false, notificationFrequency: 'twice', recurring: [], goals: [] });
  });
});

describe('normalización de tipos y montos', () => {
  it('redondea montos a centavos enteros y descarta no finitos, negativos o fechas absurdas', () => {
    const { state, report } = ok({
      accounts: [{ ...deb, initial: 100.6 }],
      transactions: [
        expense('deb', 1234.4, at(2026, 5, 1), { id: 'a' }),
        expense('deb', Number.NaN, at(2026, 5, 1), { id: 'b' }),
        expense('deb', -50, at(2026, 5, 1), { id: 'c' }),
        expense('deb', 10, 9e15, { id: 'd' }),
        { id: 'e', type: 'RARO', amount: 1, date: at(2026, 5, 1), accountId: 'deb' },
        'basura',
      ],
    });
    expect(state.accounts[0].initial).toBe(101);
    expect(state.transactions.map(t => [t.id, t.amount])).toEqual([['a', 1234]]);
    expect(report.droppedTransactions).toBe(5);
  });

  it('normaliza enumeraciones, rangos y preferencias', () => {
    const { state } = ok({
      accounts: [{ ...cc, statementDay: 45, paymentDay: 31.2 }],
      transactions: [],
      currency: 'XXX', notificationHour: 30, notificationDaysBefore: 3, biometricLock: 'yes',
    });
    expect(state.accounts[0].statementDay).toBeUndefined();
    expect(state.accounts[0].paymentDay).toBe(31);
    expect(state.currency).toBe('MXN');
    expect(state.notificationHour).toBe(9);
    expect(state.biometricLock).toBe(false);
  });
});

describe('unicidad de ids', () => {
  it('descarta duplicados idénticos y regenera ids en colisiones con contenido distinto', () => {
    const a = expense('deb', 100, at(2026, 5, 1), { id: 'dup' });
    const b = expense('deb', 999, at(2026, 5, 2), { id: 'dup' });
    const { state, report } = ok({ accounts: [deb, { ...deb, name: 'Copia' }], transactions: [a, { ...a }, b] });
    expect(state.accounts).toHaveLength(1);
    expect(state.transactions).toHaveLength(2);
    expect(new Set(state.transactions.map(t => t.id)).size).toBe(2);
    expect(report).toMatchObject({ regeneratedIds: 1, droppedAccounts: 1 });
  });
});

describe('referencias colgantes', () => {
  const goal = { id: 'g1', name: 'Viaje', target: 1000, current: -50, accountId: 'borrada', deadline: null, color: 'indigo', icon: 'plane' };

  it('limpia metas, categorías, cuentas y liquidaciones inexistentes', () => {
    const { state, report } = ok({
      accounts: [deb, cc],
      goals: [goal],
      transactions: [
        expense('deb', 100, at(2026, 5, 1), { id: 't1', categoryId: 'cat-inexistente' }),
        { id: 't2', type: 'TRANSFER', amount: 50, date: at(2026, 5, 1), accountId: 'deb', destinationAccountId: 'cc', destinationGoalId: 'nope' },
        { ...expense('cc', 100, at(2026, 5, 1), { id: 't3', msiMonths: 3, isEarlySettled: true, settledByTxId: 'no-existe' }) },
        expense('fantasma', 100, at(2026, 5, 1), { id: 't4' }),
        { id: 't5', type: 'TRANSFER', amount: 50, date: at(2026, 5, 1), accountId: 'deb', destinationAccountId: 'fantasma' },
        { id: 't6', type: 'TRANSFER', amount: 10, date: at(2026, 5, 1), accountId: 'deb', destinationAccountId: 'deb', sourceGoalId: 'nope' },
      ],
    });
    expect(state.goals[0].current).toBe(0);
    expect(state.goals[0].accountId).toBeUndefined();
    const byId = Object.fromEntries(state.transactions.map(t => [t.id, t]));
    expect(byId.t1.categoryId).toBeNull();
    expect(byId.t2.destinationGoalId).toBeNull();
    expect(byId.t3.isEarlySettled).toBeUndefined();
    expect(byId.t3.msiMonths).toBe(3);
    expect(byId.t4).toBeUndefined(); // cuenta inexistente
    expect(byId.t5).toBeUndefined(); // transferencia a cuenta inexistente
    expect(byId.t6.sourceGoalId).toBeUndefined();
    // meta→cuenta, t1 categoría, t2 meta, t3 liquidación, t6 meta (el piso de current no cuenta).
    expect(report.clearedReferences).toBe(5);
    expect(describeImportReport(report)).toMatch(/referencia/);
  });

  it('quita transferPairId huérfanos (un solo lado) y conserva pares completos', () => {
    const [e, i] = cardPayment('deb', 'cc', 500, at(2026, 5, 1), 'p-ok');
    const orphan = { ...cardPayment('deb', 'cc', 700, at(2026, 5, 2), 'p-orphan')[0] };
    const { state } = ok({ accounts: [deb, cc], transactions: [e, i, orphan] });
    expect(state.transactions.filter(t => t.transferPairId === 'p-ok')).toHaveLength(2);
    expect(state.transactions.find(t => t.id === orphan.id)!.transferPairId).toBeUndefined();
  });

  it('descarta recurrentes de cuentas inexistentes y presupuestos de categorías inválidas o repetidas', () => {
    const { state, report } = ok({
      accounts: [deb], transactions: [],
      recurring: [
        { id: 'r1', type: 'EXPENSE', amount: 100, accountId: 'deb', frequency: 'monthly', startDate: at(2026, 0, 1) },
        { id: 'r2', type: 'EXPENSE', amount: 100, accountId: 'fantasma', frequency: 'monthly', startDate: at(2026, 0, 1) },
        { id: 'r3', type: 'EXPENSE', amount: 100, accountId: 'deb', frequency: 'cada-rato', startDate: at(2026, 0, 1) },
      ],
      budgets: [
        { id: 'b1', categoryId: 'cat-food', limit: 1000 },
        { id: 'b2', categoryId: 'cat-food', limit: 2000 },
        { id: 'b3', categoryId: 'cat-nope', limit: 2000 },
      ],
    });
    expect(state.recurring.map(r => r.id)).toEqual(['r1']);
    expect(state.recurring[0].active).toBe(true);
    expect(state.budgets.map(b => b.id)).toEqual(['b1']);
    expect(report).toMatchObject({ droppedRecurring: 2, droppedBudgets: 2 });
  });
});

describe('migraciones y recortes en el mismo pipeline', () => {
  it('asigna transferPairId a pagos antiguos y sourceGoalId a retiros antiguos', () => {
    const goal = { id: 'g1', name: 'Viaje', target: 1000, current: 10, accountId: 'deb', deadline: null, color: 'x', icon: 'y' };
    const { state } = ok({
      accounts: [deb, cc], goals: [goal],
      transactions: [
        { id: 't-exp-100', type: 'EXPENSE', amount: 500, date: 100 + at(2026, 5, 1), accountId: 'deb', categoryId: 'cat-debt' },
        { id: 't-inc-101', type: 'INCOME', amount: 500, date: 100 + at(2026, 5, 1), accountId: 'cc', categoryId: 'cat-debt' },
        { id: 'w', type: 'TRANSFER', amount: 5, date: at(2026, 5, 3), accountId: 'deb', destinationAccountId: 'cc', note: 'Retiro de meta: Viaje' },
      ],
    });
    const [e, i, w] = state.transactions;
    expect(e.transferPairId).toBeDefined();
    expect(e.transferPairId).toBe(i.transferPairId);
    expect(w.sourceGoalId).toBe('g1');
  });

  it('recorta notificaciones a 100 y poda alertLog inválido', () => {
    const notifications = Array.from({ length: 150 }, (_, k) => ({ id: `n${k}`, type: 'tip', title: 't', body: 'b', date: at(2026, 5, 1) + k, read: false, accent: 'x' }));
    const { state } = ok({
      accounts: [deb], transactions: [], notifications,
      alertLog: { ok: Date.now(), bad: 'x', viejo: Date.now() - 500 * 86_400_000 },
    });
    expect(state.notifications).toHaveLength(100);
    expect(Object.keys(state.alertLog!)).toEqual(['ok']);
  });
});

describe('export → import (ida y vuelta)', () => {
  it('el respaldo no incluye la bandeja de notificaciones y se restaura sin cambios contables', () => {
    const txs = [income('deb', 50_000, at(2026, 5, 1)), expense('cc', 20_000, at(2026, 5, 2)), ...cardPayment('deb', 'cc', 20_000, at(2026, 5, 3))];
    const original: AppState = stateWith({
      accounts: [deb, cc], transactions: txs,
      notifications: [{ id: 'n', type: 'tip', title: 't', body: 'b', date: at(2026, 5, 1), read: false, accent: 'x' }],
      alertLog: { k: Date.now() },
    });
    const payload = JSON.parse(JSON.stringify(buildBackupPayload(original)));
    expect(payload.__backup).toMatchObject({ app: 'FinanzasApp', schemaVersion: 1 });
    expect(payload.notifications).toEqual([]);

    const { state } = ok(payload);
    const restored = reducer(stateWith({}), { type: 'IMPORT_STATE', state });
    for (const a of [deb, cc]) {
      expect(computeAccountBalance(a, restored.transactions)).toBe(computeAccountBalance(a, original.transactions));
    }
    expect(restored.transactions).toHaveLength(txs.length);
    expect(restored.alertLog).toHaveProperty('k');
  });

  it('respaldos antiguos (sin __backup) siguen siendo válidos', () => {
    const legacy = JSON.parse(JSON.stringify(stateWith({ accounts: [deb], transactions: [income('deb', 1, at(2026, 5, 1))] })));
    expect(ok(legacy).state.transactions).toHaveLength(1);
  });
});

describe('borrado de cuenta no altera reportes históricos', () => {
  beforeEach(() => jest.useFakeTimers({ now: at(2026, 5, 20) }));
  afterEach(() => jest.useRealTimers());

  it('las transferencias convertidas mueven saldo pero no cuentan como ingreso/gasto', () => {
    const A = debit({ id: 'A', initial: 100_000 });
    const B = debit({ id: 'B', initial: 100_000 });
    const s0 = stateWith({
      accounts: [A, B],
      transactions: [
        { id: 'x', type: 'TRANSFER', amount: 30_000, date: at(2026, 5, 10), accountId: 'A', destinationAccountId: 'B' },
        expense('B', 5_000, at(2026, 5, 11)),
      ],
    });
    const before = computeTotals([B], s0.transactions, 30);
    const s1 = reducer(s0, { type: 'DELETE_ACC', id: 'A' });
    const converted = s1.transactions.find(t => t.id === 'x')!;
    expect(converted).toMatchObject({ type: 'INCOME', excludeFromReports: true });
    expect(computeAccountBalance(B, s1.transactions)).toBe(computeAccountBalance(B, s0.transactions));
    expect(computeTotals(s1.accounts, s1.transactions, 30)).toMatchObject({ income: before.income, expense: before.expense });
  });
});
