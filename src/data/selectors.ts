import { Account, Category, Recurring, Transaction, MonthPoint } from './types';
import { catById } from './catalog';
import { countsAsExpense, countsAsIncome, getCashflowContext } from './cashflow';
import { addDays, startOfDay } from '../utils/dates';
import {
  accountBalanceUntil,
  clampDayToMonth,
  getCreditCardSummary,
  getCutoffStatement,
} from './creditCard';

export { clampDayToMonth, getCreditCardSummary } from './creditCard';
export type { CreditCardSummary, InstallmentPlan } from './creditCard';
export { countsAsExpense, countsAsIncome, getCashflowContext, isDebtPaymentTransaction, isInternalMovement } from './cashflow';

/** Referencia estable para no invalidar la cach� de getCashflowContext. */
const NO_ACCOUNTS: Account[] = [];

const DEBIT_TYPES: Account['type'][] = ['BANK', 'DEBIT_CARD', 'SAVINGS', 'INVESTMENT', 'DIGITAL_WALLET'];
const CASH_TYPES: Account['type'][] = ['CASH'];
const CREDIT_TYPES: Account['type'][] = ['CREDIT_CARD'];

export function isDebitAccount(acc: Account): boolean {
  return DEBIT_TYPES.includes(acc.type);
}

export function isCashAccount(acc: Account): boolean {
  return CASH_TYPES.includes(acc.type);
}

export function isCreditAccount(acc: Account): boolean {
  return CREDIT_TYPES.includes(acc.type);
}

export function isLiquidAccount(acc: Account): boolean {
  return isDebitAccount(acc) || isCashAccount(acc);
}

export function getCardTypeForAccount(acc: Account): string {
  if (acc.type === 'BANK' || acc.type === 'DEBIT_CARD') return 'debit';
  if (acc.type === 'CASH') return 'cash';
  if (acc.type === 'CREDIT_CARD') return 'credit';
  if (acc.type === 'SAVINGS') return 'savings';
  if (acc.type === 'INVESTMENT') return 'investment';
  if (acc.type === 'DIGITAL_WALLET') return 'vouchers';
  return 'debit';
}

/** Saldo de la cuenta: aplica TODOS los movimientos (incluidos ambos lados de pagos de TDC). */
export function computeAccountBalance(account: Account, txs: Transaction[]): number {
  return accountBalanceUntil(account, txs);
}

/**
 * Fondos disponibles para un nuevo cargo (TDC: límite + saldo).
 * Si se edita `excludeTxId`, su impacto original se devuelve antes de validar.
 */
export function availableFundsForAccount(account: Account, txs: Transaction[], excludeTxId?: string): number {
  const base = excludeTxId ? txs.filter(t => t.id !== excludeTxId) : txs;
  const bal = computeAccountBalance(account, base);
  return account.type === 'CREDIT_CARD' ? (account.limit || 0) + bal : bal;
}

/**
 * Saldo al corte exigible / "Pago para no generar intereses" de una TDC (centavos).
 * Ver fórmula en `creditCard.ts`. Para la deuda total usar `getCreditCardSummary().totalDebt`.
 */
export function calculateStatementBalance(account: Account, txs: Transaction[], asOf = Date.now()): number {
  if (account.type !== 'CREDIT_CARD') return 0;
  return getCreditCardSummary(account, txs, asOf).payToAvoidInterest;
}

/** Compras de contado (no MSI) y disposiciones hechas después del último corte. */
export function calculateCurrentCycleExpenses(account: Account, txs: Transaction[], asOf = Date.now()): number {
  if (account.type !== 'CREDIT_CARD') return 0;
  return getCreditCardSummary(account, txs, asOf).currentCycleCharges;
}

export interface CardCutoffInstallmentItem {
  tx: Transaction;
  installmentIndex: number;
  totalMonths: number;
  monthlyCents: number;
  isMci: boolean;
  mciRate?: number;
}

export interface CardCutoffProjection {
  account: Account;
  cutoffDateMs: number;
  singleExpensesCents: number;
  singleExpensesList: Transaction[];
  activeInstallments: CardCutoffInstallmentItem[];
  periodObligationCents: number;
  totalCardDebtCents: number;
  isPastOrCurrentCutoff: boolean;
}

/** Estado/proyección del corte de un mes calendario (delegado a `getCutoffStatement`). */
export function getCardCutoffProjection(
  account: Account,
  txs: Transaction[],
  viewYear: number,
  viewMonth: number,
  asOf = Date.now(),
): CardCutoffProjection | null {
  if (account.type !== 'CREDIT_CARD') return null;
  const s = getCutoffStatement(account, txs, viewYear, viewMonth, asOf);
  const installmentsSum = s.installments.reduce((sum, i) => sum + i.monthlyCents, 0);
  return {
    account,
    cutoffDateMs: s.cutoffDateMs,
    singleExpensesCents: Math.max(0, s.obligationCents - installmentsSum),
    singleExpensesList: s.singleCharges,
    activeInstallments: s.installments,
    periodObligationCents: s.obligationCents,
    totalCardDebtCents: s.totalDebtCents,
    isPastOrCurrentCutoff: s.isPastOrCurrentCutoff,
  };
}

export interface Totals { total: number; income: number; expense: number }

export function computeTotals(accounts: Account[], txs: Transaction[], range = 30): Totals {
  const total = accounts.reduce((s, a) => s + computeAccountBalance(a, txs), 0);
  return computeTotalsForAccounts(total, accounts.map(a => a.id), txs, range, accounts);
}

/**
 * Ingresos/gastos de los últimos `range` días para un subconjunto de cuentas.
 * Excluye ambos lados de pagos de TDC y transferencias internas.
 * `allAccounts` es necesario para reconocer pagos antiguos sin `transferPairId`.
 */
export function computeTotalsForAccounts(
  total: number,
  accountIds: string[],
  txs: Transaction[],
  range = 30,
  allAccounts: Account[] = NO_ACCOUNTS,
): Totals {
  const ids = new Set(accountIds);
  const ctx = getCashflowContext(allAccounts, txs);
  const since = Date.now() - range * 86400000;
  let income = 0, expense = 0;
  for (const t of txs) {
    if (t.date < since) continue;
    if (!ids.has(t.accountId)) continue;
    if (countsAsIncome(t, ctx)) income += t.amount;
    else if (countsAsExpense(t, ctx)) expense += t.amount;
  }
  return { total, income, expense };
}

export function spentByCategory(txs: Transaction[], categoryId: string, range = 30, accounts: Account[] = NO_ACCOUNTS): number {
  const ctx = getCashflowContext(accounts, txs);
  const since = Date.now() - range * 86400000;
  let s = 0;
  for (const t of txs) {
    if (t.date < since) continue;
    if (t.categoryId === categoryId && countsAsExpense(t, ctx)) s += t.amount;
  }
  return s;
}

export interface CategorySpend { id: string; amount: number; category?: Category }

export function expenseByCategory(
  txs: Transaction[], range = 30, customCategories: Category[] = [], accounts: Account[] = NO_ACCOUNTS,
): CategorySpend[] {
  const ctx = getCashflowContext(accounts, txs);
  const since = Date.now() - range * 86400000;
  const map: Record<string, number> = {};
  for (const t of txs) {
    if (t.date < since) continue;
    if (!t.categoryId || !countsAsExpense(t, ctx)) continue;
    map[t.categoryId] = (map[t.categoryId] || 0) + t.amount;
  }
  return Object.entries(map)
    .map(([id, amt]) => ({ id, amount: amt, category: catById(id, customCategories) }))
    .sort((a, b) => b.amount - a.amount);
}

export interface DailyPoint { date: number; amount: number }

export function dailySeries(
  txs: Transaction[], days = 7, type: 'EXPENSE' | 'INCOME' = 'EXPENSE', accounts: Account[] = NO_ACCOUNTS,
): DailyPoint[] {
  const ctx = getCashflowContext(accounts, txs);
  const counts = type === 'INCOME' ? countsAsIncome : countsAsExpense;
  const series: DailyPoint[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - i);
    const start = d.getTime();
    const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
    let sum = 0;
    for (const t of txs) {
      if (t.date >= start && t.date < next && counts(t, ctx)) sum += t.amount;
    }
    series.push({ date: start, amount: sum });
  }
  return series;
}

export interface BalanceSummary { debit: number; cash: number; credit: number; total: number }

export function computeBalanceSummary(accounts: Account[], txs: Transaction[]): BalanceSummary {
  let debit = 0;
  let cash = 0;
  let credit = 0;
  for (const acc of accounts) {
    const bal = computeAccountBalance(acc, txs);
    if (isCreditAccount(acc)) {
      credit += bal;
    } else if (isCashAccount(acc)) {
      cash += bal;
    } else {
      debit += bal;
    }
  }
  return { debit, cash, credit, total: debit + cash + credit };
}

// ── Recurring helpers ──────────────────────────────────────────

/** Returns true if this rule has an occurrence on the given date. */
export function ruleOccursOnDate(rule: Recurring, dateMs: number): boolean {
  if (!rule.active) return false;
  const day = startOfDay(dateMs);
  const start = startOfDay(rule.startDate);
  if (day < start) return false;
  const d = new Date(day);
  switch (rule.frequency) {
    case 'once': {
      return day === start;
    }
    case 'monthly': {
      const dom = rule.dayOfMonth ?? new Date(start).getDate();
      return d.getDate() === clampDayToMonth(d.getFullYear(), d.getMonth(), dom);
    }
    case 'weekly': {
      const dow = rule.dayOfWeek ?? new Date(start).getDay();
      return d.getDay() === dow;
    }
    case 'biweekly': {
      const dom1 = rule.biweeklyDay1 ?? rule.dayOfMonth ?? new Date(start).getDate();
      const dom2 = rule.biweeklyDay2 ?? (dom1 > 15 ? dom1 - 15 : dom1 + 15);
      const effDom1 = clampDayToMonth(d.getFullYear(), d.getMonth(), dom1);
      const effDom2 = clampDayToMonth(d.getFullYear(), d.getMonth(), dom2);
      return d.getDate() === effDom1 || d.getDate() === effDom2;
    }
    case 'yearly': {
      const dom = rule.dayOfMonth ?? new Date(start).getDate();
      const moy = rule.monthOfYear ?? new Date(start).getMonth();
      return d.getMonth() === moy && d.getDate() === clampDayToMonth(d.getFullYear(), moy, dom);
    }
  }
}

/**
 * Todas las fechas (00:00 local) en [fromMs..toMs], ascendentes.
 * Avanza por calendario local (`addDays`), no por +86 400 000 ms: inmune a DST.
 */
export function dueDatesBetween(rule: Recurring, fromMs: number, toMs: number): number[] {
  const out: number[] = [];
  const start = startOfDay(Math.max(fromMs, rule.startDate));
  const end = startOfDay(toMs);
  for (let cur = start; cur <= end; cur = addDays(cur, 1)) {
    if (ruleOccursOnDate(rule, cur)) out.push(cur);
  }
  return out;
}

/** Returns the next occurrence at or after a given date. */
export function nextDueAfter(rule: Recurring, fromMs: number): number | null {
  if (!rule.active) return null;
  if (rule.frequency === 'once' && rule.lastGenerated) return null;
  const startAfterLastGen = rule.lastGenerated ? addDays(rule.lastGenerated, 1) : startOfDay(rule.startDate);
  const start = startOfDay(Math.max(fromMs, startAfterLastGen));
  const end = addDays(start, 365); // hasta 1 año
  for (let cur = start; cur <= end; cur = addDays(cur, 1)) {
    if (ruleOccursOnDate(rule, cur)) return cur;
  }
  return null;
}


export interface UpcomingPayment { rule: Recurring; date: number }

export function upcomingPayments(rules: Recurring[], days = 60, limit = 20): UpcomingPayment[] {
  const today = startOfDay(Date.now());
  const horizon = addDays(today, days);
  const all: UpcomingPayment[] = [];
  for (const r of rules) {
    if (!r.active) continue;
    if (r.frequency === 'once' && r.lastGenerated) continue;
    const afterLastGenerated = r.lastGenerated ? addDays(r.lastGenerated, 1) : startOfDay(r.startDate);
    const from = Math.max(today, afterLastGenerated);
    const due = dueDatesBetween(r, from, horizon);
    for (const d of due) all.push({ rule: r, date: d });
  }
  all.sort((a, b) => a.date - b.date);
  return all.slice(0, limit);
}

/**
 * Próximos movimientos para mostrar al usuario: omite la regla automática de una TDC
 * cuando su pago exigible pendiente es <= 0 (calculado en vivo, no con el monto guardado).
 */
export function visibleUpcomingPayments(
  rules: Recurring[], accounts: Account[], txs: Transaction[], days = 7, limit = 3, asOf = Date.now(),
): UpcomingPayment[] {
  const pending = new Map<string, number>();
  const out: UpcomingPayment[] = [];
  for (const p of upcomingPayments(rules, days, 200)) {
    const ccId = p.rule.autoCreditCardId;
    if (ccId) {
      if (!pending.has(ccId)) {
        const cc = accounts.find(a => a.id === ccId);
        pending.set(ccId, cc ? calculateStatementBalance(cc, txs, asOf) : 0);
      }
      if ((pending.get(ccId) ?? 0) <= 0) continue;
    }
    out.push(p);
    if (out.length >= limit) break;
  }
  return out;
}

/** Materialize: returns NEW transactions to add for all due rules up to today. */
export interface MaterializedResult {
  newTxs: Transaction[];
  updatedRules: Recurring[];
}

export function materializeRecurring(rules: Recurring[], now = Date.now()): MaterializedResult {
  const today = startOfDay(now);
  const newTxs: Transaction[] = [];
  const updatedRules: Recurring[] = [];
  for (const r of rules) {
    if (!r.active) { updatedRules.push(r); continue; }
    if (r.frequency === 'once' && r.lastGenerated) { updatedRules.push(r); continue; }
    const from = r.lastGenerated ? addDays(r.lastGenerated, 1) : startOfDay(r.startDate);
    if (from > today) { updatedRules.push(r); continue; }
    const due = dueDatesBetween(r, from, today);
    let lastGen = r.lastGenerated || null;
    for (const d of due) {
      newTxs.push({
        id: 'tx-rec-' + r.id + '-' + d,
        type: r.type,
        amount: r.amount,
        date: d,
        accountId: r.accountId,
        categoryId: r.categoryId || null,
        note: r.note,
      });
      lastGen = d;
    }
    const isOnce = r.frequency === 'once';
    updatedRules.push({
      ...r,
      lastGenerated: lastGen,
      active: isOnce && lastGen ? false : r.active,
    });
  }
  return { newTxs, updatedRules };
}

/** Ingresos/gastos por mes calendario. Excluye pagos de TDC y transferencias internas. */
export function monthlySeries(txs: Transaction[], months = 6, accounts: Account[] = NO_ACCOUNTS): MonthPoint[] {
  const ctx = getCashflowContext(accounts, txs);
  const out: MonthPoint[] = [];
  const now = new Date();
  const NAMES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
  for (let i = months - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const next = new Date(now.getFullYear(), now.getMonth() - i + 1, 1).getTime();
    let inc = 0, exp = 0;
    for (const t of txs) {
      if (t.date < d.getTime() || t.date >= next) continue;
      if (countsAsIncome(t, ctx)) inc += t.amount;
      else if (countsAsExpense(t, ctx)) exp += t.amount;
    }
    out.push({ month: NAMES[d.getMonth()], income: inc, expense: exp });
  }
  return out;
}
