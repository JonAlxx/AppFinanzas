import { Account, Transaction } from './types';

/**
 * Motor contable de Tarjetas de Crédito (fuente única de verdad).
 *
 * Convenciones:
 *  - Montos en centavos enteros. Saldo de la TDC negativo = deuda.
 *  - El corte del mes cierra a las 23:59:59.999 del día de corte (ajustado al último día real del mes).
 *  - Una compra pertenece al primer corte >= su fecha.
 *  - Compras a meses (MSI/MCI): la cuota k se factura en el corte (primerCorte + k-1 meses).
 *    Cuotas = floor(monto/N) y el residuo se suma a la primera → suma(cuotas) === monto.
 *
 * Saldo al corte (C) = deuda a la fecha C − capital MSI aún no facturado en C.
 * Pago para no generar intereses = clamp(saldoAlCorte(últimoCorte) − abonos posteriores al corte, 0, deudaTotal).
 */

// ── Fechas de corte ────────────────────────────────────────────

export function daysInMonth(year: number, monthIndex: number): number {
  return new Date(year, monthIndex + 1, 0).getDate();
}

/** Ajusta `day` al rango real del mes (28/29 en febrero, 30 o 31). Acepta monthIndex fuera de 0–11. */
export function clampDayToMonth(year: number, monthIndex: number, day: number): number {
  const max = daysInMonth(year, monthIndex);
  const d = Number.isFinite(day) ? Math.floor(day) : 1;
  return Math.min(Math.max(1, d), max);
}

/** Índice lineal de mes (año * 12 + mes) para aritmética de ciclos sin errores de fin de año. */
export const monthIndexOf = (year: number, monthIndex: number) => year * 12 + monthIndex;

function fromMonthIndex(idx: number): { year: number; month: number } {
  const year = Math.floor(idx / 12);
  return { year, month: idx - year * 12 };
}

/** ms del cierre de corte (23:59:59.999) para el mes lineal `idx`. */
export function cutoffMsForIndex(idx: number, statementDay: number): number {
  const { year, month } = fromMonthIndex(idx);
  return new Date(year, month, clampDayToMonth(year, month, statementDay), 23, 59, 59, 999).getTime();
}

/** ms del cierre de corte del mes calendario indicado. */
export function cutoffDateFor(year: number, monthIndex: number, statementDay: number): number {
  return cutoffMsForIndex(monthIndexOf(year, monthIndex), statementDay);
}

/** Índice del último corte cerrado en o antes de `asOf`. */
export function lastCutoffIndex(asOf: number, statementDay: number): number {
  const d = new Date(asOf);
  let idx = monthIndexOf(d.getFullYear(), d.getMonth());
  if (cutoffMsForIndex(idx, statementDay) > asOf) idx -= 1;
  return idx;
}

/** Índice del primer corte en o después de `dateMs` (el corte que factura una compra hecha en esa fecha). */
export function firstCutoffIndexOnOrAfter(dateMs: number, statementDay: number): number {
  const d = new Date(dateMs);
  let idx = monthIndexOf(d.getFullYear(), d.getMonth());
  if (cutoffMsForIndex(idx, statementDay) < dateMs) idx += 1;
  return idx;
}

/** Fecha límite de pago (00:00) del corte `idx`: primer día de pago posterior al día de corte. */
export function paymentDueMsForCutoff(idx: number, statementDay: number, paymentDay: number): number {
  const { year, month } = fromMonthIndex(idx);
  const cutDay = clampDayToMonth(year, month, statementDay);
  const payDaySameMonth = clampDayToMonth(year, month, paymentDay);
  if (payDaySameMonth > cutDay) return new Date(year, month, payDaySameMonth).getTime();
  const next = fromMonthIndex(idx + 1);
  return new Date(next.year, next.month, clampDayToMonth(next.year, next.month, paymentDay)).getTime();
}

// ── Saldos ─────────────────────────────────────────────────────

/** Saldo firmado de una cuenta considerando movimientos con fecha <= untilMs. */
export function accountBalanceUntil(account: Account, txs: Transaction[], untilMs = Infinity): number {
  let bal = account.initial;
  for (const t of txs) {
    if (t.date > untilMs) continue;
    if (t.type === 'INCOME' && t.accountId === account.id) bal += t.amount;
    else if (t.type === 'EXPENSE' && t.accountId === account.id) bal -= t.amount;
    else if (t.type === 'TRANSFER') {
      if (t.accountId === account.id) bal -= t.amount;
      if (t.destinationAccountId === account.id) bal += t.amount;
    }
  }
  return bal;
}

/** Cargo a la tarjeta (aumenta deuda). */
export function isCardCharge(t: Transaction, cardId: string): boolean {
  return t.accountId === cardId && (t.type === 'EXPENSE' || t.type === 'TRANSFER');
}

/** Abono/crédito a la tarjeta (pago, reembolso, transferencia entrante). */
export function isCardCredit(t: Transaction, cardId: string): boolean {
  return (t.type === 'INCOME' && t.accountId === cardId)
    || (t.type === 'TRANSFER' && t.destinationAccountId === cardId);
}

// ── Compras a meses ────────────────────────────────────────────

export function installmentMonths(tx: Transaction): number {
  if (tx.type !== 'EXPENSE') return 0;
  const n = tx.msiMonths || tx.mciMonths || 0;
  return n > 0 ? Math.floor(n) : 0;
}

/** Cuotas con centavos exactos: base = floor(monto/N); el residuo va a la primera cuota. */
export function splitInstallments(amount: number, months: number): number[] {
  const n = Math.max(1, Math.floor(months));
  const base = Math.floor(amount / n);
  const remainder = amount - base * n;
  return Array.from({ length: n }, (_, i) => (i === 0 ? base + remainder : base));
}

export interface InstallmentPlan {
  tx: Transaction;
  totalMonths: number;
  isMci: boolean;
  installments: number[];
  firstCutoffMs: number;
  lastCutoffMs: number;
  /** Cuotas facturadas en cortes ya cerrados (o N si fue liquidada). */
  billedCount: number;
  billedCents: number;
  /** Capital aún no facturado (se pagará en cortes futuros). */
  unbilledCents: number;
  isSettled: boolean;
  settledAt: number | null;
  /** Cuota que se facturará en el próximo corte (0 si no hay). */
  nextInstallmentCents: number;
  nextInstallmentNumber: number | null;
  /** 0–100, avance por cuotas facturadas. */
  pct: number;
}

interface InstallmentState { billedCount: number; billedCents: number; unbilledCents: number; settled: boolean }

function installmentStateAt(
  tx: Transaction, installments: number[], firstIdx: number, statementDay: number,
  atMs: number, settledAt: number | null,
): InstallmentState {
  const n = installments.length;
  if (settledAt !== null && settledAt <= atMs) {
    return { billedCount: n, billedCents: tx.amount, unbilledCents: 0, settled: true };
  }
  const billedCount = Math.min(n, Math.max(0, lastCutoffIndex(atMs, statementDay) - firstIdx + 1));
  let billedCents = 0;
  for (let i = 0; i < billedCount; i++) billedCents += installments[i];
  return { billedCount, billedCents, unbilledCents: tx.amount - billedCents, settled: false };
}

/**
 * Plan de cuotas de una compra a meses al instante `asOf`.
 * `settledAt`: fecha de liquidación anticipada (null si no fue liquidada).
 */
export function buildInstallmentPlan(
  tx: Transaction, statementDay: number, asOf: number, settledAt: number | null,
): InstallmentPlan | null {
  const months = installmentMonths(tx);
  if (!months) return null;
  const installments = splitInstallments(tx.amount, months);
  const firstIdx = firstCutoffIndexOnOrAfter(tx.date, statementDay);
  const s = installmentStateAt(tx, installments, firstIdx, statementDay, asOf, settledAt);

  const nextOk = !s.settled && s.billedCount < months
    && firstIdx <= lastCutoffIndex(asOf, statementDay) + 1;
  return {
    tx,
    totalMonths: months,
    isMci: !!tx.mciMonths && !tx.msiMonths,
    installments,
    firstCutoffMs: cutoffMsForIndex(firstIdx, statementDay),
    lastCutoffMs: cutoffMsForIndex(firstIdx + months - 1, statementDay),
    billedCount: s.billedCount,
    billedCents: s.billedCents,
    unbilledCents: s.unbilledCents,
    isSettled: s.settled,
    settledAt,
    nextInstallmentCents: nextOk ? installments[s.billedCount] : 0,
    nextInstallmentNumber: nextOk ? s.billedCount + 1 : null,
    pct: s.settled ? 100 : Math.round((s.billedCount / months) * 100),
  };
}

// ── Resumen de la tarjeta ──────────────────────────────────────

export interface CreditCardSummary {
  /** Deuda total actual (incluye capital MSI no facturado). */
  totalDebt: number;
  /** Saldo a favor (si la tarjeta está en positivo). */
  creditBalance: number;
  hasStatementDay: boolean;
  statementDay: number;
  lastCutoffMs: number;
  nextCutoffMs: number;
  /** Fecha límite de pago del último corte (null si no hay día de pago). */
  paymentDueMs: number | null;
  /** Saldo facturado en el último corte (antes de abonos posteriores). */
  statementBalanceAtCutoff: number;
  statementSource: 'calculated' | 'manual';
  creditsSinceCutoff: number;
  /** Pago para no generar intereses (saldo al corte pendiente). */
  payToAvoidInterest: number;
  /** Compras de contado (y disposiciones) después del último corte. */
  currentCycleCharges: number;
  /** Cuotas MSI que se facturarán en el próximo corte. */
  nextCutoffInstallments: number;
  /** Capital MSI aún no facturado a hoy. */
  unbilledInstallments: number;
  /** Proyección del saldo al próximo corte sin nuevos movimientos. */
  projectedNextStatement: number;
  installmentPlans: InstallmentPlan[];
}

/** Movimientos que tocan la tarjeta (para no recorrer todo el historial varias veces). */
function cardTransactions(account: Account, txs: Transaction[]): Transaction[] {
  return txs.filter(t => t.accountId === account.id || t.destinationAccountId === account.id);
}

interface CardLedger {
  account: Account;
  statementDay: number;
  cardTxs: Transaction[];
  plans: { tx: Transaction; installments: number[]; firstIdx: number; settledAt: number | null }[];
}

function buildLedger(account: Account, txs: Transaction[]): CardLedger {
  const statementDay = account.statementDay || 1;
  const cardTxs = cardTransactions(account, txs);
  const txById = new Map(cardTxs.map(t => [t.id, t]));
  const plans: CardLedger['plans'] = [];
  for (const t of cardTxs) {
    if (t.accountId !== account.id) continue;
    const months = installmentMonths(t);
    if (!months) continue;
    let settledAt = null as number | null;
    if (t.isEarlySettled) {
      // Sin movimiento liquidador localizable se considera liquidada desde la compra.
      const by = t.settledByTxId ? (txById.get(t.settledByTxId) ?? txs.find(x => x.id === t.settledByTxId)) : undefined;
      settledAt = by ? by.date : t.date;
    }
    plans.push({
      tx: t,
      installments: splitInstallments(t.amount, months),
      firstIdx: firstCutoffIndexOnOrAfter(t.date, statementDay),
      settledAt,
    });
  }
  return { account, statementDay, cardTxs, plans };
}

/** Capital MSI no facturado al instante `atMs` (solo compras con fecha <= atMs). */
function unbilledAt(ledger: CardLedger, atMs: number): number {
  let sum = 0;
  for (const p of ledger.plans) {
    if (p.tx.date > atMs) continue;
    sum += installmentStateAt(p.tx, p.installments, p.firstIdx, ledger.statementDay, atMs, p.settledAt).unbilledCents;
  }
  return sum;
}

/** Saldo al corte firmado en el cierre `cutoffMs`: deuda a esa fecha − capital MSI no facturado. */
function signedStatementAt(ledger: CardLedger, cutoffMs: number): number {
  const owed = -accountBalanceUntil(ledger.account, ledger.cardTxs, cutoffMs);
  return owed - unbilledAt(ledger, cutoffMs);
}

function creditsAfter(ledger: CardLedger, afterMs: number): number {
  let sum = 0;
  for (const t of ledger.cardTxs) {
    if (t.date > afterMs && isCardCredit(t, ledger.account.id)) sum += t.amount;
  }
  return sum;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

export function getCreditCardSummary(account: Account, txs: Transaction[], asOf = Date.now()): CreditCardSummary {
  const ledger = buildLedger(account, txs);
  const { statementDay } = ledger;
  const lastIdx = lastCutoffIndex(asOf, statementDay);
  const lastCutoffMs = cutoffMsForIndex(lastIdx, statementDay);
  const nextCutoffMs = cutoffMsForIndex(lastIdx + 1, statementDay);

  const balanceNow = accountBalanceUntil(account, ledger.cardTxs);
  const totalDebt = Math.max(0, -balanceNow);

  const useManual = account.statementBalance !== undefined
    && account.statementBalanceSetAt !== undefined
    && account.statementBalanceSetAt > lastCutoffMs;
  const signedStatement = useManual ? (account.statementBalance as number) : signedStatementAt(ledger, lastCutoffMs);
  const creditsSinceCutoff = creditsAfter(ledger, lastCutoffMs);
  const payToAvoidInterest = clamp(signedStatement - creditsSinceCutoff, 0, totalDebt);

  let currentCycleCharges = 0;
  for (const t of ledger.cardTxs) {
    if (t.date > lastCutoffMs && isCardCharge(t, account.id) && !installmentMonths(t)) {
      currentCycleCharges += t.amount;
    }
  }

  const installmentPlans: InstallmentPlan[] = [];
  let nextCutoffInstallments = 0;
  let unbilledInstallments = 0;
  for (const p of ledger.plans) {
    const plan = buildInstallmentPlan(p.tx, statementDay, asOf, p.settledAt);
    if (!plan) continue;
    installmentPlans.push(plan);
    nextCutoffInstallments += plan.nextInstallmentCents;
    unbilledInstallments += plan.unbilledCents;
  }

  const projectedNextStatement = clamp(
    totalDebt - unbilledInstallments + nextCutoffInstallments, 0, totalDebt,
  );

  return {
    totalDebt,
    creditBalance: Math.max(0, balanceNow),
    hasStatementDay: !!account.statementDay,
    statementDay,
    lastCutoffMs,
    nextCutoffMs,
    paymentDueMs: account.paymentDay ? paymentDueMsForCutoff(lastIdx, statementDay, account.paymentDay) : null,
    statementBalanceAtCutoff: Math.max(0, signedStatement),
    statementSource: useManual ? 'manual' : 'calculated',
    creditsSinceCutoff,
    payToAvoidInterest,
    currentCycleCharges,
    nextCutoffInstallments,
    unbilledInstallments,
    projectedNextStatement,
    installmentPlans,
  };
}

// ── Proyección por corte (calendario / widgets) ────────────────

export interface CutoffInstallmentItem {
  tx: Transaction;
  installmentIndex: number;
  totalMonths: number;
  monthlyCents: number;
  isMci: boolean;
  mciRate?: number;
}

export interface CutoffStatement {
  cutoffDateMs: number;
  /** Saldo pendiente de ese corte (pasado) o saldo proyectado (futuro). */
  obligationCents: number;
  /** Cuotas MSI facturadas exactamente en ese corte. */
  installments: CutoffInstallmentItem[];
  /** Compras de contado/disposiciones del ciclo (corteAnterior, corte]. */
  singleCharges: Transaction[];
  totalDebtCents: number;
  isPastOrCurrentCutoff: boolean;
}

/** Estado de un corte específico (año/mes calendario). */
export function getCutoffStatement(
  account: Account, txs: Transaction[], year: number, monthIndex: number, asOf = Date.now(),
): CutoffStatement {
  const ledger = buildLedger(account, txs);
  const { statementDay } = ledger;
  const idx = monthIndexOf(year, monthIndex);
  const cutoffMs = cutoffMsForIndex(idx, statementDay);
  const prevCutoffMs = cutoffMsForIndex(idx - 1, statementDay);
  const totalDebt = Math.max(0, -accountBalanceUntil(account, ledger.cardTxs));
  const isPast = cutoffMs <= asOf;

  let obligation: number;
  const lastIdx = lastCutoffIndex(asOf, statementDay);
  if (isPast && idx === lastIdx) {
    obligation = getCreditCardSummary(account, txs, asOf).payToAvoidInterest;
  } else {
    // Pasado: lo que quedó sin cubrir de ese corte. Futuro: proyección con los movimientos actuales.
    obligation = clamp(signedStatementAt(ledger, cutoffMs) - creditsAfter(ledger, cutoffMs), 0, totalDebt);
  }

  const installments: CutoffInstallmentItem[] = [];
  for (const p of ledger.plans) {
    const n = p.installments.length;
    const index = idx - p.firstIdx + 1;
    if (index < 1 || index > n) continue;
    if (p.settledAt !== null && p.settledAt <= cutoffMs) continue;
    installments.push({
      tx: p.tx,
      installmentIndex: index,
      totalMonths: n,
      monthlyCents: p.installments[index - 1],
      isMci: !!p.tx.mciMonths && !p.tx.msiMonths,
      mciRate: p.tx.mciInterestRate,
    });
  }

  const singleCharges = ledger.cardTxs.filter(t =>
    isCardCharge(t, account.id) && !installmentMonths(t) && t.date > prevCutoffMs && t.date <= cutoffMs,
  );

  return {
    cutoffDateMs: cutoffMs,
    obligationCents: obligation,
    installments,
    singleCharges,
    totalDebtCents: totalDebt,
    isPastOrCurrentCutoff: isPast,
  };
}
