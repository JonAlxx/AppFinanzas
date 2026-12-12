import { buildCardPaymentPair, cardPaymentSourceAccounts } from '../data/cardPayments';
import { computeAccountBalance, computeTotals, getCreditCardSummary } from '../data/selectors';
import { AppState } from '../data/types';
import { syncAutoCreditCardRule } from '../state/autoCreditCardSync';
import { Action, reducer } from '../state/reducer';
import { at, autoRule, card, debit, expense, stateWith } from './helpers/factories';

const NOW = at(2026, 5, 20);

/** Aplica las acciones de sincronización hasta que se estabilicen (como el useEffect del Provider). */
function settle(state: AppState): AppState {
  let s = state;
  for (let i = 0; i < 5; i++) {
    const actions: Action[] = syncAutoCreditCardRule(s.accounts, s.recurring, s.transactions, NOW);
    if (actions.length === 0) return s;
    s = actions.reduce(reducer, s);
  }
  throw new Error('syncAutoCreditCardRule no converge');
}

describe('syncAutoCreditCardRule', () => {
  const deb = debit({ initial: 1_000_000 });

  it('crea la regla con el saldo al corte exigible (no la deuda total) para tarjetas existentes (autoPayReminder undefined)', () => {
    const cc = card({ statementDay: 10, paymentDay: 30 });
    const txs = [expense(cc.id, 50_000, at(2026, 5, 5)), expense(cc.id, 120_000, at(2026, 5, 1), { msiMonths: 12 }), expense(cc.id, 7_000, at(2026, 5, 15))];
    const s = settle(stateWith({ accounts: [deb, cc], transactions: txs }));
    const rule = s.recurring.find(r => r.autoCreditCardId === cc.id)!;
    expect(rule).toBeDefined();
    expect(rule.amount).toBe(50_000 + 10_000);
    expect(rule.amount).not.toBe(getCreditCardSummary(cc, txs, NOW).totalDebt);
    expect(rule.dayOfMonth).toBe(30);
  });

  it('sincroniza monto y día de pago si cambian', () => {
    const cc = card({ statementDay: 10, paymentDay: 31 });
    const s = settle(stateWith({ accounts: [cc], recurring: [autoRule(cc, { amount: 1, dayOfMonth: 5 })], transactions: [expense(cc.id, 9_000, at(2026, 5, 2))] }));
    expect(s.recurring[0]).toMatchObject({ amount: 9_000, dayOfMonth: 31 });
  });

  it('autoPayReminder=false: no crea la regla y elimina la existente', () => {
    const off = card({ autoPayReminder: false });
    expect(syncAutoCreditCardRule([off], [], [], NOW)).toEqual([]);
    const s = settle(stateWith({ accounts: [off], recurring: [autoRule(off)] }));
    expect(s.recurring).toHaveLength(0);
  });

  it('borrar la regla automática apaga el recordatorio y ya no revive', () => {
    const cc = card();
    let s = settle(stateWith({ accounts: [cc] }));
    const ruleId = s.recurring[0].id;
    s = reducer(s, { type: 'DELETE_RECURRING', id: ruleId });
    expect(s.accounts[0].autoPayReminder).toBe(false);
    s = settle(s);
    expect(s.recurring).toHaveLength(0);
  });

  it('borrar una regla normal no toca las cuentas', () => {
    const cc = card();
    const s0 = stateWith({ accounts: [cc], recurring: [{ ...autoRule(cc), id: 'r-normal', autoCreditCardId: undefined }] });
    const s = reducer(s0, { type: 'DELETE_RECURRING', id: 'r-normal' });
    expect(s.accounts).toBe(s0.accounts);
  });
});

describe('Confirmación del pago de la regla automática', () => {
  it('registra EXPENSE en la cuenta origen + INCOME en la TDC (nunca un gasto sobre la tarjeta)', () => {
    const deb = debit({ initial: 1_000_000 });
    const cc = card({ statementDay: 10, paymentDay: 30 });
    const purchase = expense(cc.id, 50_000, at(2026, 5, 5));
    let s = settle(stateWith({ accounts: [deb, cc], transactions: [purchase] }));
    const rule = s.recurring[0];
    const occurrence = at(2026, 5, 30, 0, 0);

    // Lo que hace CardPaymentSheet al confirmar.
    const occurrenceId = `tx-rec-${rule.id}-${occurrence}`;
    const pair = buildCardPaymentPair({
      sourceAccountId: deb.id, card: cc, amount: rule.amount, date: NOW,
      expenseId: occurrenceId, incomeId: `${occurrenceId}-abono`,
    });
    s = reducer(s, {
      type: 'APPLY_MATERIALIZATION',
      newTxs: pair,
      updatedRules: s.recurring.map(r => (r.id === rule.id ? { ...r, lastGenerated: occurrence } : r)),
    });

    expect(s.transactions.filter(t => t.accountId === cc.id && t.type === 'EXPENSE')).toEqual([purchase]);
    expect(pair[0]).toMatchObject({ type: 'EXPENSE', accountId: deb.id, categoryId: 'cat-debt' });
    expect(pair[1]).toMatchObject({ type: 'INCOME', accountId: cc.id, categoryId: 'cat-debt' });
    expect(pair[0].transferPairId).toBe(pair[1].transferPairId);
    expect(computeAccountBalance(deb, s.transactions)).toBe(1_000_000 - 50_000);
    expect(computeAccountBalance(cc, s.transactions)).toBe(0);
    expect(s.recurring[0].lastGenerated).toBe(occurrence);

    // Borrar cualquiera de los dos lados elimina el par y revierte la ocurrencia.
    const afterDelete = reducer(s, { type: 'DELETE_TX', id: pair[1].id });
    expect(afterDelete.transactions).toEqual([purchase]);
    expect(afterDelete.recurring[0].lastGenerated).toBeNull();
  });

  it('las cuentas origen excluyen la propia TDC, otras TDC y vales', () => {
    const cc = card();
    const other = card();
    const deb = debit();
    const cash = debit({ type: 'CASH' });
    const savings = debit({ type: 'SAVINGS' });
    const vouchers = debit({ type: 'DIGITAL_WALLET' });
    expect(cardPaymentSourceAccounts([cc, other, deb, cash, savings, vouchers], cc.id).map(a => a.id))
      .toEqual([deb.id, cash.id, savings.id]);
  });

  it('el pago no cambia el total de gastos del periodo', () => {
    const deb = debit({ initial: 1_000_000 });
    const cc = card();
    const purchase = expense(cc.id, 50_000, Date.now() - 86_400_000);
    const before = computeTotals([deb, cc], [purchase], 30).expense;
    const pair = buildCardPaymentPair({ sourceAccountId: deb.id, card: cc, amount: 50_000, date: Date.now() - 1000 });
    expect(computeTotals([deb, cc], [purchase, ...pair], 30).expense).toBe(before);
  });
});
