import { availableFundsForAccount } from '../data/selectors';
import { evaluateBudgetAlerts } from '../state/inAppAlerts';
import { reducer } from '../state/reducer';
import { computeBudgetProgress, effectiveBudgetLimit } from '../utils/budget';
import { at, card, cardPayment, debit, expense, stateWith } from './helpers/factories';

describe('availableFundsForAccount al editar', () => {
  const deb = debit({ initial: 100_000 });
  const gasto = expense(deb.id, 80_000, at(2026, 5, 1));

  it('devuelve el impacto del movimiento editado antes de validar', () => {
    expect(availableFundsForAccount(deb, [gasto])).toBe(20_000);
    expect(availableFundsForAccount(deb, [gasto], gasto.id)).toBe(100_000);
    expect(availableFundsForAccount(deb, [gasto], 'otro')).toBe(20_000);
  });

  it('TDC: límite + saldo, también excluyendo el movimiento editado', () => {
    const cc = card({ limit: 500_000 });
    const compra = expense(cc.id, 450_000, at(2026, 5, 1));
    expect(availableFundsForAccount(cc, [compra])).toBe(50_000);
    expect(availableFundsForAccount(cc, [compra], compra.id)).toBe(500_000);
  });
});

describe('UPDATE_TX en pares de pago', () => {
  const deb = debit();
  const other = debit();
  const cc = card();
  const [e, i] = cardPayment(deb.id, cc.id, 25_000, at(2026, 5, 10));
  const s0 = stateWith({ accounts: [deb, other, cc], transactions: [e, i] });

  it('bloquea cambio de cuenta y de tipo, sincroniza monto y nota en ambos lados', () => {
    const s = reducer(s0, {
      type: 'UPDATE_TX',
      tx: { ...e, accountId: other.id, type: 'INCOME', amount: 30_000, note: 'Pago quincena' },
    });
    const ne = s.transactions.find(t => t.id === e.id)!;
    const ni = s.transactions.find(t => t.id === i.id)!;
    expect(ne).toMatchObject({ accountId: deb.id, type: 'EXPENSE', amount: 30_000, note: 'Pago quincena', transferPairId: e.transferPairId });
    expect(ni).toMatchObject({ accountId: cc.id, type: 'INCOME', amount: 30_000, note: 'Pago quincena' });
  });

  it('un movimiento sin par sí puede cambiar de cuenta', () => {
    const g = expense(deb.id, 100, at(2026, 5, 1));
    const s = reducer(stateWith({ transactions: [g] }), { type: 'UPDATE_TX', tx: { ...g, accountId: other.id } });
    expect(s.transactions[0].accountId).toBe(other.id);
  });
});

describe('presupuestos: límite efectivo único (UI = alertas)', () => {
  it('effectiveBudgetLimit = límite + rollover con piso 0', () => {
    expect(effectiveBudgetLimit({ limit: 100_000, rollover: 50_000 })).toBe(150_000);
    expect(effectiveBudgetLimit({ limit: 100_000 })).toBe(100_000);
    expect(effectiveBudgetLimit({ limit: 100_000, rollover: -200_000 })).toBe(0);
  });

  it.each([
    [120_000, { pct: 80, over: false, remaining: 30_000 }],
    [150_000, { pct: 100, over: false, remaining: 0 }],
    [160_000, { over: true, remaining: 10_000 }],
  ])('gasto %i sobre 100k + 50k de rollover', (spent, expected) => {
    expect(computeBudgetProgress({ limit: 100_000, rollover: 50_000 }, spent)).toMatchObject(expected);
  });

  describe('alertas con rollover', () => {
    const NOW = at(2026, 5, 15, 12);
    beforeEach(() => jest.useFakeTimers({ now: NOW }));
    afterEach(() => jest.useRealTimers());

    const deb = debit({ initial: 10_000_000 });
    const budget = { id: 'budget-1', categoryId: 'cat-food', limit: 100_000, rollover: 50_000, period: 'monthly' as const };
    const step = (s: ReturnType<typeof stateWith>, amount: number, id: string) => {
      const next = reducer(s, { type: 'ADD_TX', tx: expense(deb.id, amount, NOW - 1000, { id }) });
      return { next, batch: evaluateBudgetAlerts(s, next, NOW) };
    };

    it('110% del límite base pero 73% del efectivo: sin alerta (igual que la barra)', () => {
      const { batch } = step(stateWith({ accounts: [deb], budgets: [budget] }), 110_000, 'a');
      expect(batch.notifications).toHaveLength(0);
    });

    it('"excedido" solo al rebasar el límite efectivo, igual que `over` de la UI', () => {
      let s = stateWith({ accounts: [deb], budgets: [budget] });
      const r1 = step(s, 150_000, 'a');
      expect(r1.batch.notifications.map(n => n.title)).toEqual(['Presupuesto agotado: Comida']);
      s = reducer(r1.next, { type: 'ADD_NOTIFICATIONS', notifications: r1.batch.notifications, dedupeKeys: r1.batch.keys });
      const r2 = step(s, 1, 'b');
      expect(r2.batch.notifications).toHaveLength(0); // umbral 100 ya avisado en el periodo
      expect(computeBudgetProgress(budget, 150_001).over).toBe(true);
    });
  });
});
