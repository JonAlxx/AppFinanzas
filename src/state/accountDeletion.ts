import { AppState, Recurring, SavingsGoal, Transaction } from '../data/types';

export interface AccountDeletionSummary {
  /** Movimientos que solo pertenecían a la cuenta (se eliminan). */
  deletedTransactions: number;
  /** Lados de pagos/pares que viven en otra cuenta: se conservan y se desvinculan. */
  detachedPairs: number;
  /** Transferencias con otra cuenta convertidas a ingreso/gasto en la cuenta superviviente. */
  convertedTransfers: number;
  deletedRecurring: number;
  unlinkedGoals: number;
}

export interface AccountDeletionPlan {
  summary: AccountDeletionSummary;
  transactions: Transaction[];
  recurring: Recurring[];
  goals: SavingsGoal[];
}

function omit<T extends object, K extends keyof T>(obj: T, ...keys: K[]): T {
  const copy = { ...obj };
  for (const k of keys) delete copy[k];
  return copy;
}

/**
 * Borrado seguro de la cuenta `accountId` sin alterar el saldo de las cuentas que sobreviven:
 *  - Movimientos solo de la cuenta → se eliminan.
 *  - Par (transferPairId) con un lado en otra cuenta → ese lado se conserva y se desvincula.
 *  - TRANSFER con otra cuenta B → se convierte en INCOME (si salía de la cuenta) o EXPENSE (si llegaba)
 *    sobre B, mismo monto y fecha: `computeAccountBalance(B)` queda idéntico al centavo.
 *  - Recurrentes de la cuenta → se eliminan. Metas ligadas → `accountId` se limpia.
 */
export function planAccountDeletion(state: AppState, accountId: string): AccountDeletionPlan {
  const deleted = state.accounts.find(a => a.id === accountId);
  const label = deleted ? deleted.name : 'eliminada';
  const surviving = new Set(state.accounts.filter(a => a.id !== accountId).map(a => a.id));

  const pairsInAccount = new Set(
    state.transactions.filter(t => t.accountId === accountId && t.transferPairId).map(t => t.transferPairId as string),
  );

  const summary: AccountDeletionSummary = {
    deletedTransactions: 0, detachedPairs: 0, convertedTransfers: 0, deletedRecurring: 0, unlinkedGoals: 0,
  };
  const removedIds = new Set<string>();
  const kept: Transaction[] = [];

  for (const t of state.transactions) {
    const touches = t.accountId === accountId || t.destinationAccountId === accountId;

    if (!touches) {
      if (t.transferPairId && pairsInAccount.has(t.transferPairId)) {
        kept.push(omit(t, 'transferPairId'));
        summary.detachedPairs++;
      } else {
        kept.push(t);
      }
      continue;
    }

    if (t.type === 'TRANSFER') {
      const outgoing = t.accountId === accountId;
      const other = outgoing ? t.destinationAccountId : t.accountId;
      if (other && other !== accountId && surviving.has(other)) {
        const converted: Transaction = {
          ...omit(t, 'transferPairId', 'destinationGoalId', 'sourceGoalId'),
          type: outgoing ? 'INCOME' : 'EXPENSE',
          accountId: other,
          destinationAccountId: null,
          categoryId: null,
          note: `${t.note || 'Transferencia'} (cuenta ${label} eliminada)`,
          // Era una transferencia interna: conserva el saldo sin inflar reportes históricos.
          excludeFromReports: true,
        };
        kept.push(converted);
        summary.convertedTransfers++;
        continue;
      }
    }

    removedIds.add(t.id);
    summary.deletedTransactions++;
  }

  // Revertir liquidaciones MSI disparadas por movimientos eliminados.
  const transactions = kept.map(t =>
    t.settledByTxId && removedIds.has(t.settledByTxId) ? omit(t, 'isEarlySettled', 'settledByTxId') : t,
  );

  const recurring = state.recurring.filter(r => r.accountId !== accountId);
  summary.deletedRecurring = state.recurring.length - recurring.length;

  const goals = state.goals.map(g => {
    if (g.accountId !== accountId) return g;
    summary.unlinkedGoals++;
    return omit(g, 'accountId');
  });

  return { summary, transactions, recurring, goals };
}
