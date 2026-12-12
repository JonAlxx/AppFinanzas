import { Account, Transaction } from './types';

/**
 * Criterio único para saber si un movimiento es flujo real (ingreso/gasto) o un movimiento
 * interno entre cuentas propias (pago de TDC, transferencia).
 *
 * Un pago de TDC se registra como par: EXPENSE (cuenta origen) + INCOME (TDC), ambos `cat-debt`.
 * La compra original con la TDC ya se contó como gasto, así que AMBOS lados del pago se excluyen
 * de ingresos/gastos. `computeAccountBalance` sigue aplicándolos para mover los saldos.
 *
 * Retrocompatibilidad:
 *  - Pares con `transferPairId` (cualquier tamaño ≥ 2) → movimiento interno.
 *  - INCOME con `cat-debt` → abono a deuda, nunca es ingreso (comportamiento previo).
 *  - Pares antiguos sin `transferPairId`: EXPENSE `cat-debt` en cuenta no-TDC + INCOME `cat-debt` en TDC
 *    con el mismo monto y ≤ 2 min de diferencia (o ids `t-exp-X` / `t-inc-X|X+1`).
 *  - Un EXPENSE `cat-debt` SOBRE la TDC (intereses) o sin contraparte (pago de préstamo) sí es gasto.
 */

export const DEBT_CATEGORY_ID = 'cat-debt';
const LEGACY_PAIR_WINDOW_MS = 2 * 60_000;

export interface CashflowContext {
  /** Ids de movimientos que son pagos de deuda / transferencias internas. */
  internalIds: ReadonlySet<string>;
}

const legacyStamp = (id: string, prefix: string): number | null => {
  if (!id.startsWith(prefix)) return null;
  const n = Number(id.slice(prefix.length));
  return Number.isFinite(n) ? n : null;
};

/** Empareja pagos de TDC antiguos sin `transferPairId`. Devuelve pares [expenseId, incomeId]. */
export function findLegacyDebtPairs(accounts: Account[], txs: Transaction[]): [string, string][] {
  const creditIds = new Set(accounts.filter(a => a.type === 'CREDIT_CARD').map(a => a.id));
  const incomes = txs.filter(t =>
    t.type === 'INCOME' && t.categoryId === DEBT_CATEGORY_ID && !t.transferPairId && creditIds.has(t.accountId),
  );
  if (incomes.length === 0) return [];
  const expenses = txs.filter(t =>
    t.type === 'EXPENSE' && t.categoryId === DEBT_CATEGORY_ID && !t.transferPairId && !creditIds.has(t.accountId),
  );

  const used = new Set<string>();
  const pairs: [string, string][] = [];
  const incomeById = new Map(incomes.map(t => [t.id, t]));

  for (const e of expenses) {
    // 1) Patrón de ids del flujo antiguo de AddTransaction/AccountDetail.
    let match: Transaction | undefined;
    const stamp = legacyStamp(e.id, 't-exp-');
    if (stamp !== null) {
      for (const candidateId of [`t-inc-${stamp}`, `t-inc-${stamp + 1}`]) {
        const c = incomeById.get(candidateId);
        if (c && !used.has(c.id) && c.amount === e.amount) { match = c; break; }
      }
    }
    // 2) Heurística: mismo monto, fecha cercana; se elige la más próxima.
    if (!match) {
      let bestDiff = Infinity;
      for (const c of incomes) {
        if (used.has(c.id) || c.amount !== e.amount) continue;
        const diff = Math.abs(c.date - e.date);
        if (diff <= LEGACY_PAIR_WINDOW_MS && diff < bestDiff) { bestDiff = diff; match = c; }
      }
    }
    if (match) {
      used.add(match.id);
      pairs.push([e.id, match.id]);
    }
  }
  return pairs;
}

export function buildCashflowContext(accounts: Account[], txs: Transaction[]): CashflowContext {
  const internalIds = new Set<string>();

  const groups = new Map<string, Transaction[]>();
  for (const t of txs) {
    if (!t.transferPairId) continue;
    const g = groups.get(t.transferPairId);
    if (g) g.push(t); else groups.set(t.transferPairId, [t]);
  }
  for (const g of groups.values()) {
    if (g.length >= 2) {
      for (const t of g) internalIds.add(t.id);
    } else if (g[0].categoryId === DEBT_CATEGORY_ID) {
      // Lado huérfano de un pago de TDC.
      internalIds.add(g[0].id);
    }
  }

  for (const [e, i] of findLegacyDebtPairs(accounts, txs)) {
    internalIds.add(e);
    internalIds.add(i);
  }
  return { internalIds };
}

// Caché de una entrada: los selectores se llaman muchas veces con los mismos arreglos.
let cache: { accounts: Account[]; txs: Transaction[]; ctx: CashflowContext } | null = null;

export function getCashflowContext(accounts: Account[], txs: Transaction[]): CashflowContext {
  if (cache && cache.accounts === accounts && cache.txs === txs) return cache.ctx;
  const ctx = buildCashflowContext(accounts, txs);
  cache = { accounts, txs, ctx };
  return ctx;
}

/** Pago de TDC / deuda (cualquiera de sus lados) o lado de un par interno. */
export function isDebtPaymentTransaction(tx: Transaction, ctx: CashflowContext): boolean {
  if (tx.type === 'TRANSFER') return false;
  if (ctx.internalIds.has(tx.id)) return true;
  return tx.type === 'INCOME' && tx.categoryId === DEBT_CATEGORY_ID;
}

/** Movimiento que no es ingreso ni gasto real (transferencias, pagos de deuda y ajustes). */
export function isInternalMovement(tx: Transaction, ctx: CashflowContext): boolean {
  return tx.type === 'TRANSFER' || tx.excludeFromReports === true || isDebtPaymentTransaction(tx, ctx);
}

export function countsAsIncome(tx: Transaction, ctx: CashflowContext): boolean {
  return tx.type === 'INCOME' && tx.excludeFromReports !== true && !isDebtPaymentTransaction(tx, ctx);
}

export function countsAsExpense(tx: Transaction, ctx: CashflowContext): boolean {
  return tx.type === 'EXPENSE' && tx.excludeFromReports !== true && !isDebtPaymentTransaction(tx, ctx);
}

/**
 * Para listas de "movimientos recientes": cada pago de TDC aparece una sola vez,
 * representado por el lado del gasto desde la cuenta origen (o el primer lado si no hay gasto).
 * Funciona con pares modernos (`transferPairId`) y antiguos (heurística).
 */
export function collapseDebtPairs(txs: Transaction[], accounts: Account[]): Transaction[] {
  const drop = new Set<string>();

  const groups = new Map<string, Transaction[]>();
  for (const t of txs) {
    if (!t.transferPairId) continue;
    const g = groups.get(t.transferPairId);
    if (g) g.push(t); else groups.set(t.transferPairId, [t]);
  }
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const representative = g.find(t => t.type === 'EXPENSE') ?? g[0];
    for (const t of g) if (t !== representative) drop.add(t.id);
  }
  for (const [, incomeId] of findLegacyDebtPairs(accounts, txs)) drop.add(incomeId);

  return drop.size === 0 ? txs : txs.filter(t => !drop.has(t.id));
}

/**
 * Migración idempotente: asigna `transferPairId` a pares antiguos de pago de TDC para que
 * DELETE_TX los borre juntos. Devuelve el mismo arreglo si no hay cambios.
 */
export function migrateLegacyDebtPairs(accounts: Account[], txs: Transaction[]): Transaction[] {
  const pairs = findLegacyDebtPairs(accounts, txs);
  if (pairs.length === 0) return txs;
  const pairOf = new Map<string, string>();
  for (const [e, i] of pairs) {
    const pairId = `legacy-pair-${e}`;
    pairOf.set(e, pairId);
    pairOf.set(i, pairId);
  }
  return txs.map(t => (pairOf.has(t.id) ? { ...t, transferPairId: pairOf.get(t.id) } : t));
}
