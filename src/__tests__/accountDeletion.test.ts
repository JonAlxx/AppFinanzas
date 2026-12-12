import { computeAccountBalance } from '../data/selectors';
import { SavingsGoal, Transaction } from '../data/types';
import { planAccountDeletion } from '../state/accountDeletion';
import { reducer } from '../state/reducer';
import { at, card, cardPayment, debit, expense, income, stateWith } from './helpers/factories';

describe('DELETE_ACC seguro', () => {
  const A = debit({ id: 'A', initial: 200_000 });
  const B = debit({ id: 'B', initial: 500_000 });
  const C = card({ id: 'C' });
  const d = at(2026, 5, 10);

  const goalOnA: SavingsGoal = {
    id: 'g', name: 'Fondo', target: 100_000, current: 40_000, accountId: 'A',
    deadline: null, color: 'green', icon: 'piggy',
  };
  const tAtoB: Transaction = { id: 'tr1', type: 'TRANSFER', amount: 30_000, date: d, accountId: 'A', destinationAccountId: 'B' };
  const tBtoA: Transaction = { id: 'tr2', type: 'TRANSFER', amount: 10_000, date: d, accountId: 'B', destinationAccountId: 'A', destinationGoalId: 'g' };
  const payFromA = cardPayment('A', 'C', 15_000, d, 'pairA');
  const payFromB = cardPayment('B', 'C', 5_000, d, 'pairB');
  const msi = expense('C', 15_000, d - 1000, { msiMonths: 3, isEarlySettled: true, settledByTxId: payFromA[1].id });
  const txs = [
    income('A', 100_000, d), expense('A', 7_000, d), tAtoB, tBtoA,
    ...payFromA, ...payFromB, expense('C', 40_000, d), msi,
  ];
  const before = stateWith({
    accounts: [A, B, C], transactions: txs, goals: [goalOnA],
    recurring: [{ id: 'rA', type: 'EXPENSE', amount: 1, accountId: 'A', frequency: 'monthly', startDate: d, active: true }],
  });
  const after = reducer(before, { type: 'DELETE_ACC', id: 'A' });

  it('el saldo de las cuentas supervivientes queda idéntico al centavo', () => {
    expect(computeAccountBalance(B, after.transactions)).toBe(computeAccountBalance(B, before.transactions));
    expect(computeAccountBalance(C, after.transactions)).toBe(computeAccountBalance(C, before.transactions));
  });

  it('TRANSFER A→B se vuelve INCOME en B y B→A se vuelve EXPENSE en B', () => {
    expect(after.transactions.find(t => t.id === 'tr1')).toMatchObject({ type: 'INCOME', accountId: 'B', destinationAccountId: null, amount: 30_000, date: d });
    const tr2 = after.transactions.find(t => t.id === 'tr2')!;
    expect(tr2).toMatchObject({ type: 'EXPENSE', accountId: 'B', amount: 10_000 });
    expect(tr2.destinationGoalId).toBeUndefined();
  });

  it('el lado del par en otra cuenta se conserva desvinculado; el par ajeno no se toca', () => {
    const kept = after.transactions.find(t => t.id === payFromA[1].id)!;
    expect(kept.accountId).toBe('C');
    expect(kept.transferPairId).toBeUndefined();
    expect(after.transactions.find(t => t.id === payFromA[0].id)).toBeUndefined();
    expect(after.transactions.filter(t => t.transferPairId === 'pairB')).toHaveLength(2);
    // La liquidación MSI disparada por el lado conservado sigue vigente.
    expect(after.transactions.find(t => t.id === msi.id)!.isEarlySettled).toBe(true);
  });

  it('elimina movimientos y recurrentes propios, desvincula metas sin tocar su saldo', () => {
    expect(after.transactions.some(t => t.accountId === 'A' || t.destinationAccountId === 'A')).toBe(false);
    expect(after.recurring).toHaveLength(0);
    expect(after.goals[0].accountId).toBeUndefined();
    expect(after.goals[0].current).toBe(40_000);
    expect(after.accounts.map(a => a.id)).toEqual(['B', 'C']);
  });

  it('el resumen de la UI coincide con lo que hace el reducer', () => {
    expect(planAccountDeletion(before, 'A').summary).toEqual({
      deletedTransactions: 3, // ingreso, gasto y lado EXPENSE del pago desde A
      detachedPairs: 1,
      convertedTransfers: 2,
      deletedRecurring: 1,
      unlinkedGoals: 1,
    });
  });
});
