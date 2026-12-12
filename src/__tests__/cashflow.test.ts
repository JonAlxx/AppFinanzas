import {
  buildCashflowContext,
  countsAsExpense,
  countsAsIncome,
  findLegacyDebtPairs,
  isDebtPaymentTransaction,
  migrateLegacyDebtPairs,
} from '../data/cashflow';
import {
  computeAccountBalance,
  computeTotals,
  computeTotalsForAccounts,
  dailySeries,
  expenseByCategory,
  monthlySeries,
  spentByCategory,
} from '../data/selectors';
import { spentInPeriod } from '../utils/budget';
import { at, card, cardPayment, debit, expense, income, legacyCardPayment } from './helpers/factories';

const NOW = at(2026, 5, 15, 12);

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
});
afterEach(() => {
  jest.useRealTimers();
});

describe('isDebtPaymentTransaction: criterio único', () => {
  const deb = debit({ initial: 1_000_000 });
  const cc = card();

  it('ambos lados de un par con transferPairId son internos', () => {
    const [e, i] = cardPayment(deb.id, cc.id, 50_000, NOW - 1000);
    const ctx = buildCashflowContext([deb, cc], [e, i]);
    expect(isDebtPaymentTransaction(e, ctx)).toBe(true);
    expect(isDebtPaymentTransaction(i, ctx)).toBe(true);
    expect(countsAsExpense(e, ctx)).toBe(false);
    expect(countsAsIncome(i, ctx)).toBe(false);
  });

  it('pares antiguos t-exp-X / t-inc-X+1 sin transferPairId se reconocen', () => {
    const [e, i] = legacyCardPayment(deb.id, cc.id, 50_000, NOW - 5000);
    expect(findLegacyDebtPairs([deb, cc], [e, i])).toEqual([[e.id, i.id]]);
    const ctx = buildCashflowContext([deb, cc], [e, i]);
    expect(countsAsExpense(e, ctx)).toBe(false);
  });

  it('pares antiguos con otros ids se emparejan por monto y fecha cercana', () => {
    const e = expense(deb.id, 70_000, NOW - 60_000, { id: 'x1', categoryId: 'cat-debt' });
    const i = income(cc.id, 70_000, NOW - 30_000, { id: 'x2', categoryId: 'cat-debt' });
    const far = expense(deb.id, 70_000, NOW - 3_600_000, { id: 'x3', categoryId: 'cat-debt' });
    const ctx = buildCashflowContext([deb, cc], [e, i, far]);
    expect(countsAsExpense(e, ctx)).toBe(false);
    expect(countsAsExpense(far, ctx)).toBe(true); // sin contraparte: pago de préstamo real
  });

  it('intereses (EXPENSE cat-debt sobre la TDC) sí son gasto', () => {
    const interest = expense(cc.id, 8_000, NOW - 1000, { categoryId: 'cat-debt' });
    expect(countsAsExpense(interest, buildCashflowContext([deb, cc], [interest]))).toBe(true);
  });

  it('INCOME cat-debt nunca es ingreso (abono suelto a la tarjeta)', () => {
    const abono = income(cc.id, 10_000, NOW - 1000, { categoryId: 'cat-debt' });
    expect(countsAsIncome(abono, buildCashflowContext([cc], [abono]))).toBe(false);
  });

  it('transferencias no son ingreso ni gasto', () => {
    const tr = { id: 'tr', type: 'TRANSFER' as const, amount: 1, date: NOW, accountId: deb.id, destinationAccountId: cc.id };
    const ctx = buildCashflowContext([deb, cc], [tr]);
    expect(countsAsIncome(tr, ctx) || countsAsExpense(tr, ctx)).toBe(false);
  });

  it('migrateLegacyDebtPairs es idempotente y no toca movimientos ajenos', () => {
    const pair = legacyCardPayment(deb.id, cc.id, 50_000, NOW - 5000);
    const other = expense(deb.id, 1_000, NOW);
    const once = migrateLegacyDebtPairs([deb, cc], [...pair, other]);
    expect(once[0].transferPairId).toBeDefined();
    expect(once[0].transferPairId).toBe(once[1].transferPairId);
    expect(once[2]).toBe(other);
    const twice = migrateLegacyDebtPairs([deb, cc], once);
    expect(twice).toBe(once);
  });
});

describe('Sin doble conteo al pagar la TDC', () => {
  const deb = debit({ initial: 1_000_000 });
  const cc = card();
  const accounts = [deb, cc];
  const purchase = expense(cc.id, 30_000, NOW - 2 * 86_400_000, { categoryId: 'cat-food' });
  const salary = income(deb.id, 500_000, NOW - 3 * 86_400_000);

  const scenarios = {
    moderno: [purchase, salary, ...cardPayment(deb.id, cc.id, 30_000, NOW - 86_400_000)],
    antiguo: [purchase, salary, ...legacyCardPayment(deb.id, cc.id, 30_000, NOW - 86_400_000)],
  };

  describe.each(Object.entries(scenarios))('pago %s', (_name, txs) => {
    it('computeTotals cuenta el gasto una sola vez y no infla ingresos', () => {
      expect(computeTotals(accounts, txs, 30)).toMatchObject({ expense: 30_000, income: 500_000 });
    });

    it('computeTotalsForAccounts por subconjunto (débito) no muestra el pago como gasto', () => {
      const t = computeTotalsForAccounts(0, [deb.id], txs, 30, accounts);
      expect(t).toMatchObject({ expense: 0, income: 500_000 });
    });

    it('monthlySeries y dailySeries', () => {
      const month = monthlySeries(txs, 1, accounts)[0];
      expect(month).toMatchObject({ expense: 30_000, income: 500_000 });
      const days = dailySeries(txs, 7, 'EXPENSE', accounts);
      expect(days.reduce((s, d) => s + d.amount, 0)).toBe(30_000);
      expect(dailySeries(txs, 7, 'INCOME', accounts).reduce((s, d) => s + d.amount, 0)).toBe(500_000);
    });

    it('desgloses por categoría y presupuestos excluyen cat-debt del pago', () => {
      expect(expenseByCategory(txs, 30, [], accounts).map(c => [c.id, c.amount])).toEqual([['cat-food', 30_000]]);
      expect(spentByCategory(txs, 'cat-debt', 30, accounts)).toBe(0);
      expect(spentInPeriod(txs, 'cat-debt', NOW - 30 * 86_400_000, NOW + 1, accounts)).toBe(0);
    });

    it('computeAccountBalance sí aplica ambos lados: débito baja y la deuda baja igual', () => {
      expect(computeAccountBalance(deb, txs)).toBe(1_000_000 + 500_000 - 30_000);
      expect(computeAccountBalance(cc, txs)).toBe(0);
    });
  });
});
