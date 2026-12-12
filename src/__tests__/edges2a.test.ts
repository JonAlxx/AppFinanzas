import { collapseDebtPairs } from '../data/cashflow';
import { visibleUpcomingPayments } from '../data/selectors';
import { Recurring } from '../data/types';
import { at, autoRule, card, cardPayment, debit, expense, legacyCardPayment } from './helpers/factories';

const NOW = at(2026, 5, 25, 12);
beforeEach(() => jest.useFakeTimers({ now: NOW }));
afterEach(() => jest.useRealTimers());

describe('visibleUpcomingPayments (Dashboard / widget)', () => {
  const deb = debit({ initial: 1_000_000 });
  const cc = card({ statementDay: 10, paymentDay: 28 });
  const rent: Recurring = {
    id: 'rent', type: 'EXPENSE', amount: 500_000, accountId: deb.id, frequency: 'monthly',
    dayOfMonth: 27, startDate: at(2026, 0, 1), active: true,
  };

  it('oculta la regla automática de TDC sin pago exigible, aunque su monto guardado sea viejo', () => {
    const rules = [rent, autoRule(cc, { amount: 99_999 })];
    const paid = [expense(cc.id, 40_000, at(2026, 5, 5)), ...cardPayment(deb.id, cc.id, 40_000, at(2026, 5, 12))];
    expect(visibleUpcomingPayments(rules, [deb, cc], paid, 7, 3).map(p => p.rule.id)).toEqual(['rent']);
  });

  it('la muestra cuando hay saldo al corte pendiente', () => {
    const rules = [rent, autoRule(cc)];
    const owed = [expense(cc.id, 40_000, at(2026, 5, 5))];
    expect(visibleUpcomingPayments(rules, [deb, cc], owed, 7, 3).map(p => p.rule.id)).toEqual(['rent', autoRule(cc).id]);
  });
});

describe('collapseDebtPairs (widget "Movimientos recientes")', () => {
  const deb = debit();
  const cc = card();
  const buy = expense(cc.id, 10_000, NOW - 5000);

  it.each([
    ['moderno', cardPayment],
    ['antiguo', legacyCardPayment],
  ])('pago %s: una sola fila, la del gasto desde la cuenta origen', (_n, make) => {
    const pair = make(deb.id, cc.id, 10_000, NOW - 1000);
    const out = collapseDebtPairs([buy, ...pair], [deb, cc]);
    expect(out.map(t => t.id)).toEqual([buy.id, pair[0].id]);
    expect(out[1].accountId).toBe(deb.id);
  });
});
