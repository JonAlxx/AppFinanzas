import {
  clampDayToMonth,
  cutoffDateFor,
  firstCutoffIndexOnOrAfter,
  getCreditCardSummary,
  getCutoffStatement,
  lastCutoffIndex,
  monthIndexOf,
  paymentDueMsForCutoff,
  splitInstallments,
} from '../data/creditCard';
import { calculateStatementBalance, computeAccountBalance, getCardCutoffProjection } from '../data/selectors';
import { at, card, cardPayment, debit, expense, income } from './helpers/factories';

describe('clampDayToMonth (días 29–31)', () => {
  it.each([
    [2025, 1, 31, 28], // febrero no bisiesto
    [2024, 1, 31, 29], // febrero bisiesto
    [2024, 1, 29, 29],
    [2026, 3, 31, 30], // abril
    [2026, 0, 31, 31], // enero
    [2026, 10, 30, 30],
    [2026, 5, 0, 1], // piso en 1
    [2026, 12, 31, 31], // monthIndex 12 = enero del año siguiente
    [2026, -1, 31, 31], // monthIndex -1 = diciembre del año anterior
  ])('(%i, %i, %i) → %i', (y, m, d, expected) => {
    expect(clampDayToMonth(y, m, d)).toBe(expected);
  });

  it('el corte del día 31 cierra el último día real del mes a las 23:59:59.999', () => {
    const feb = new Date(cutoffDateFor(2026, 1, 31));
    expect([feb.getMonth(), feb.getDate(), feb.getHours(), feb.getMinutes()]).toEqual([1, 28, 23, 59]);
    const apr = new Date(cutoffDateFor(2026, 3, 31));
    expect(apr.getDate()).toBe(30);
    const leap = new Date(cutoffDateFor(2028, 1, 30));
    expect(leap.getDate()).toBe(29);
  });
});

describe('índices de corte', () => {
  it('una compra el mismo día del corte entra en ese corte; al día siguiente, en el próximo', () => {
    expect(firstCutoffIndexOnOrAfter(at(2026, 2, 10, 22), 10)).toBe(monthIndexOf(2026, 2));
    expect(firstCutoffIndexOnOrAfter(at(2026, 2, 11, 0, 1), 10)).toBe(monthIndexOf(2026, 3));
  });

  it('último corte cerrado respeta el cierre de fin de día y cambio de año', () => {
    expect(lastCutoffIndex(at(2026, 2, 10, 12), 10)).toBe(monthIndexOf(2026, 1));
    expect(lastCutoffIndex(at(2026, 2, 11, 0), 10)).toBe(monthIndexOf(2026, 2));
    expect(lastCutoffIndex(at(2026, 0, 5), 10)).toBe(monthIndexOf(2025, 11));
  });

  it('fecha límite de pago: mismo mes si es posterior al corte, si no el siguiente (ajustando 29–31)', () => {
    const sameMonth = new Date(paymentDueMsForCutoff(monthIndexOf(2026, 2), 5, 25));
    expect([sameMonth.getMonth(), sameMonth.getDate()]).toEqual([2, 25]);
    const nextMonth = new Date(paymentDueMsForCutoff(monthIndexOf(2026, 2), 25, 15));
    expect([nextMonth.getMonth(), nextMonth.getDate()]).toEqual([3, 15]);
    const febClamp = new Date(paymentDueMsForCutoff(monthIndexOf(2026, 0), 31, 31));
    expect([febClamp.getMonth(), febClamp.getDate()]).toEqual([1, 28]);
  });
});

describe('splitInstallments (centavos exactos)', () => {
  it.each([
    [10000, 3, [3334, 3333, 3333]],
    [100, 3, [34, 33, 33]],
    [7, 3, [3, 2, 2]],
    [120000, 12, Array(12).fill(10000)],
    [99999, 1, [99999]],
  ])('%i en %i cuotas', (amount, n, expected) => {
    const parts = splitInstallments(amount, n);
    expect(parts).toEqual(expected);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(amount);
  });

  it('suma exacta para montos y plazos arbitrarios', () => {
    for (const amount of [1, 2, 99, 1001, 123457, 9999999]) {
      for (const n of [1, 2, 3, 6, 9, 12, 18, 24]) {
        const parts = splitInstallments(amount, n);
        expect(parts).toHaveLength(n);
        expect(parts.reduce((a, b) => a + b, 0)).toBe(amount);
        expect(Math.max(...parts) - Math.min(...parts)).toBeLessThanOrEqual(amount % n === 0 ? 0 : n);
      }
    }
  });
});

describe('getCreditCardSummary: saldo al corte vs deuda total', () => {
  const asOf = at(2026, 5, 20); // 20 jun 2026; corte día 10 → último corte 10 jun
  const cc = card({ statementDay: 10, paymentDay: 30 });
  const deb = debit({ initial: 10_000_000 });

  it('compra de contado antes del corte es exigible; después del corte no', () => {
    const txs = [expense(cc.id, 50_000, at(2026, 5, 5)), expense(cc.id, 20_000, at(2026, 5, 15))];
    const s = getCreditCardSummary(cc, txs, asOf);
    expect(s.payToAvoidInterest).toBe(50_000);
    expect(s.statementBalanceAtCutoff).toBe(50_000);
    expect(s.totalDebt).toBe(70_000);
    expect(s.currentCycleCharges).toBe(20_000);
    expect(calculateStatementBalance(cc, txs, asOf)).toBe(50_000);
  });

  it('MSI: solo la cuota facturada entra al saldo al corte; la deuda total incluye el capital futuro', () => {
    const msi = expense(cc.id, 1_200_000, at(2026, 4, 1), { msiMonths: 12 }); // 1 may → corte 10 may
    const s = getCreditCardSummary(cc, [msi], asOf);
    // Cortes cerrados: 10 may y 10 jun → 2 cuotas facturadas.
    expect(s.installmentPlans[0].billedCount).toBe(2);
    expect(s.statementBalanceAtCutoff).toBe(200_000);
    expect(s.payToAvoidInterest).toBe(200_000);
    expect(s.totalDebt).toBe(1_200_000);
    expect(s.unbilledInstallments).toBe(1_000_000);
    expect(s.nextCutoffInstallments).toBe(100_000);
  });

  it('el avance MSI depende de cortes, no de cuántos abonos se hagan', () => {
    const msi = expense(cc.id, 600_000, at(2026, 4, 1), { msiMonths: 6 });
    const manyPayments = [1, 2, 3, 4, 5].flatMap(d => cardPayment(deb.id, cc.id, 1_000, at(2026, 4, d + 1)));
    const s = getCreditCardSummary(cc, [msi, ...manyPayments], asOf);
    expect(s.installmentPlans[0].billedCount).toBe(2);
    expect(s.installmentPlans[0].unbilledCents).toBe(400_000);
  });

  it('cuota con residuo: la primera absorbe los centavos', () => {
    const msi = expense(cc.id, 10_000, at(2026, 5, 1), { msiMonths: 3 }); // corte 10 jun
    const s = getCreditCardSummary(cc, [msi], asOf);
    expect(s.installmentPlans[0].installments).toEqual([3334, 3333, 3333]);
    expect(s.payToAvoidInterest).toBe(3334);
    expect(s.nextCutoffInstallments).toBe(3333);
  });

  it('abonos posteriores al corte reducen el pago exigible con piso en 0 (sobrepago no lo vuelve negativo)', () => {
    const buy = expense(cc.id, 80_000, at(2026, 5, 1));
    expect(getCreditCardSummary(cc, [buy, ...cardPayment(deb.id, cc.id, 30_000, at(2026, 5, 12))], asOf).payToAvoidInterest).toBe(50_000);
    const over = getCreditCardSummary(cc, [buy, expense(cc.id, 10_000, at(2026, 5, 14)), ...cardPayment(deb.id, cc.id, 85_000, at(2026, 5, 15))], asOf);
    expect(over.payToAvoidInterest).toBe(0);
    expect(over.totalDebt).toBe(5_000);
  });

  it('un saldo no pagado de cortes anteriores se arrastra', () => {
    const txs = [
      expense(cc.id, 40_000, at(2026, 3, 1)), // corte abr
      expense(cc.id, 10_000, at(2026, 4, 1)), // corte may
      ...cardPayment(deb.id, cc.id, 15_000, at(2026, 3, 20)),
    ];
    expect(getCreditCardSummary(cc, txs, asOf).payToAvoidInterest).toBe(35_000);
  });

  it('pagos antes del corte se descuentan del saldo al corte; reembolsos también son abonos', () => {
    const txs = [
      expense(cc.id, 60_000, at(2026, 4, 20)),
      ...cardPayment(deb.id, cc.id, 60_000, at(2026, 5, 1)), // pagado antes del corte de junio
      expense(cc.id, 25_000, at(2026, 5, 5)),
      income(cc.id, 5_000, at(2026, 5, 15), { categoryId: 'cat-refund' }),
    ];
    const s = getCreditCardSummary(cc, txs, asOf);
    expect(s.statementBalanceAtCutoff).toBe(25_000);
    expect(s.payToAvoidInterest).toBe(20_000);
  });

  it('la deuda inicial de la cuenta cuenta como facturada', () => {
    const withDebt = card({ initial: -300_000, statementDay: 10 });
    expect(getCreditCardSummary(withDebt, [], asOf).payToAvoidInterest).toBe(300_000);
  });

  it('saldo a favor: nada exigible', () => {
    const credit = card({ initial: 50_000, statementDay: 10 });
    const s = getCreditCardSummary(credit, [], asOf);
    expect(s.payToAvoidInterest).toBe(0);
    expect(s.totalDebt).toBe(0);
    expect(s.creditBalance).toBe(50_000);
  });

  it('corte día 31 en febrero: una compra del 28 de febrero entra al corte de febrero', () => {
    const cc31 = card({ statementDay: 31, paymentDay: 20 });
    const s = getCreditCardSummary(cc31, [expense(cc31.id, 10_000, at(2026, 1, 28, 18))], at(2026, 2, 5));
    expect(new Date(s.lastCutoffMs).getDate()).toBe(28);
    expect(s.payToAvoidInterest).toBe(10_000);
    expect(new Date(s.paymentDueMs as number).getMonth()).toBe(2);
    expect(new Date(s.paymentDueMs as number).getDate()).toBe(20);
  });

  it('liquidación anticipada: todo el capital queda facturado y el pago que liquida lo cubre', () => {
    const [payExp, payInc] = cardPayment(deb.id, cc.id, 600_000, at(2026, 5, 12));
    const msi = expense(cc.id, 600_000, at(2026, 4, 1), { msiMonths: 6, isEarlySettled: true, settledByTxId: payInc.id });
    const s = getCreditCardSummary(cc, [msi, payExp, payInc], asOf);
    expect(s.installmentPlans[0].isSettled).toBe(true);
    expect(s.installmentPlans[0].unbilledCents).toBe(0);
    expect(s.totalDebt).toBe(0);
    expect(s.payToAvoidInterest).toBe(0);
    // Antes de la liquidación (corte 10 jun) seguía el calendario normal: 2 cuotas.
    expect(getCutoffStatement(cc, [msi, payExp, payInc], 2026, 5, at(2026, 5, 11)).installments).toHaveLength(1);
  });

  it('ajuste manual: se respeta solo si se capturó después del último corte', () => {
    const txs = [expense(cc.id, 50_000, at(2026, 5, 5))];
    const fresh = { ...cc, statementBalance: 45_000, statementBalanceSetAt: at(2026, 5, 11) };
    expect(getCreditCardSummary(fresh, txs, asOf)).toMatchObject({ payToAvoidInterest: 45_000, statementSource: 'manual' });
    const stale = { ...cc, statementBalance: 45_000, statementBalanceSetAt: at(2026, 4, 11) };
    expect(getCreditCardSummary(stale, txs, asOf)).toMatchObject({ payToAvoidInterest: 50_000, statementSource: 'calculated' });
    const legacy = { ...cc, statementBalance: 45_000 }; // datos antiguos sin fecha de captura
    expect(getCreditCardSummary(legacy, txs, asOf).statementSource).toBe('calculated');
  });

  it('la deuda total coincide con el saldo de la cuenta', () => {
    const txs = [
      expense(cc.id, 123_456, at(2026, 4, 3), { msiMonths: 7 }),
      expense(cc.id, 9_999, at(2026, 5, 18)),
      ...cardPayment(deb.id, cc.id, 50_000, at(2026, 5, 12)),
    ];
    expect(getCreditCardSummary(cc, txs, asOf).totalDebt).toBe(-computeAccountBalance(cc, txs));
  });
});

describe('getCardCutoffProjection (calendario / widgets)', () => {
  const cc = card({ statementDay: 10 });
  const asOf = at(2026, 5, 20);

  it('corte futuro: proyecta contado del ciclo + la cuota MSI que se factura en ese corte', () => {
    const txs = [
      expense(cc.id, 30_000, at(2026, 5, 15)),
      expense(cc.id, 90_000, at(2026, 5, 16), { msiMonths: 3 }),
    ];
    const p = getCardCutoffProjection(cc, txs, 2026, 6, asOf)!; // corte 10 jul
    expect(p.isPastOrCurrentCutoff).toBe(false);
    expect(p.activeInstallments.map(i => [i.installmentIndex, i.monthlyCents])).toEqual([[1, 30_000]]);
    expect(p.singleExpensesList.map(t => t.amount)).toEqual([30_000]);
    expect(p.periodObligationCents).toBe(60_000);
    expect(p.totalCardDebtCents).toBe(120_000);
  });

  it('corte vigente coincide con el pago para no generar intereses', () => {
    const txs = [expense(cc.id, 30_000, at(2026, 5, 2))];
    expect(getCardCutoffProjection(cc, txs, 2026, 5, asOf)!.periodObligationCents)
      .toBe(calculateStatementBalance(cc, txs, asOf));
  });
});
