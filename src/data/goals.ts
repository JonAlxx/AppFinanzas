import { SavingsGoal, Transaction } from './types';

/**
 * Efecto de un movimiento sobre `goal.current` (fuente única para el reducer).
 *  - Retiro: `sourceGoalId` → −amount.
 *  - Abono: TRANSFER/INCOME con `destinationGoalId` → +amount (formato histórico).
 */
export function goalEffect(tx: Transaction): { goalId: string; delta: number } | null {
  if (tx.sourceGoalId) return { goalId: tx.sourceGoalId, delta: -tx.amount };
  if ((tx.type === 'TRANSFER' || tx.type === 'INCOME') && tx.destinationGoalId) {
    return { goalId: tx.destinationGoalId, delta: tx.amount };
  }
  return null;
}

/**
 * Aplica (sign = 1) o revierte (sign = −1) el efecto de `tx` con piso en 0.
 * `completed` NO se toca: completar una meta es una acción explícita del usuario.
 */
export function applyGoalEffect(goals: SavingsGoal[], tx: Transaction, sign: 1 | -1): SavingsGoal[] {
  const effect = goalEffect(tx);
  if (!effect || effect.delta === 0) return goals;
  let changed = false;
  const next = goals.map(g => {
    if (g.id !== effect.goalId) return g;
    changed = true;
    return { ...g, current: Math.max(0, g.current + sign * effect.delta) };
  });
  return changed ? next : goals;
}

const WITHDRAW_NOTE_PREFIX = 'Retiro de meta: ';

/**
 * Migración idempotente: los retiros antiguos (TRANSFER "Retiro de meta: <nombre>" desde la cuenta
 * de la meta) no guardaban vínculo; ya habían restado `current` vía UPDATE_GOAL. Se les asigna
 * `sourceGoalId` solo si hay exactamente una meta con ese nombre y cuenta, para que borrarlos lo revierta.
 */
export function migrateLegacyGoalWithdrawals(goals: SavingsGoal[], txs: Transaction[]): Transaction[] {
  if (goals.length === 0) return txs;
  let changed = false;
  const out = txs.map(t => {
    if (t.type !== 'TRANSFER' || t.sourceGoalId || t.destinationGoalId) return t;
    if (!t.note || !t.note.startsWith(WITHDRAW_NOTE_PREFIX)) return t;
    const name = t.note.slice(WITHDRAW_NOTE_PREFIX.length);
    const matches = goals.filter(g => g.name === name && g.accountId === t.accountId);
    if (matches.length !== 1) return t;
    changed = true;
    return { ...t, sourceGoalId: matches[0].id };
  });
  return changed ? out : txs;
}
