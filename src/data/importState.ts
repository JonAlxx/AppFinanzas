import {
  Account, AccountType, AppNotification, AppState, Budget, Category, Recurring, RecurringFrequency,
  SavingsGoal, Transaction, TransactionType,
} from './types';
import { DEFAULT_CATEGORIES } from './catalog';
import { migrateLegacyDebtPairs } from './cashflow';
import { migrateLegacyGoalWithdrawals } from './goals';
import { capNotifications, mergeAlertLog } from '../state/inAppAlerts';
import { createId } from '../utils/id';

/**
 * Validación y sanitización estricta de un respaldo JSON antes de `IMPORT_STATE`.
 * Pura y sin dependencias externas: todo dato se trata como no confiable.
 *
 * Pipeline: estructura base → normalización por entidad (tipos, enteros, rangos, fechas) →
 * unicidad de ids → referencias colgantes → migraciones (pares TDC, retiros de metas) →
 * recorte de notificaciones y alertLog.
 */

export const BACKUP_APP_ID = 'FinanzasApp';
export const BACKUP_SCHEMA_VERSION = 1;
/** Límite defensivo del archivo de respaldo (bytes). */
export const MAX_BACKUP_BYTES = 20 * 1024 * 1024;

const MIN_DATE = Date.UTC(1970, 0, 1);
const MAX_DATE = Date.UTC(2200, 0, 1);
const MAX_NOTE = 500;
const MAX_NAME = 120;

const ACCOUNT_TYPES: AccountType[] = ['CASH', 'BANK', 'DEBIT_CARD', 'CREDIT_CARD', 'SAVINGS', 'INVESTMENT', 'DIGITAL_WALLET'];
const TX_TYPES: TransactionType[] = ['INCOME', 'EXPENSE', 'TRANSFER'];
const FREQUENCIES: RecurringFrequency[] = ['monthly', 'weekly', 'biweekly', 'yearly', 'once'];
const BUDGET_PERIODS = ['monthly', 'weekly', 'biweekly', 'custom'] as const;
const CURRENCIES = ['MXN', 'USD', 'EUR', 'COP', 'ARS', 'CLP', 'GBP', 'BRL'];
const NOTIFICATION_TYPES = ['budget', 'goal', 'income', 'tip'] as const;

export interface ImportReport {
  droppedAccounts: number;
  droppedTransactions: number;
  droppedRecurring: number;
  droppedBudgets: number;
  droppedGoals: number;
  droppedCategories: number;
  regeneratedIds: number;
  clearedReferences: number;
}

export type ImportResult =
  | { ok: true; state: AppState; report: ImportReport }
  | { ok: false; error: string };

// ── Primitivas ─────────────────────────────────────────────────

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max = MAX_NAME): string | undefined =>
  typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, max) : undefined;
const optStr = (v: unknown, max = MAX_NAME): string | undefined => (typeof v === 'string' ? v.slice(0, max) : undefined);
const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);
const finite = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
/** Centavos enteros seguros. */
const cents = (v: unknown): number | undefined => {
  const n = finite(v);
  if (n === undefined) return undefined;
  const r = Math.round(n);
  return Number.isSafeInteger(r) ? r : undefined;
};
const intIn = (v: unknown, lo: number, hi: number): number | undefined => {
  const n = finite(v);
  if (n === undefined) return undefined;
  const r = Math.round(n);
  return r >= lo && r <= hi ? r : undefined;
};
const date = (v: unknown): number | undefined => {
  const n = finite(v);
  return n !== undefined && n >= MIN_DATE && n <= MAX_DATE ? Math.round(n) : undefined;
};
const oneOf = <T extends string>(v: unknown, list: readonly T[]): T | undefined =>
  typeof v === 'string' && (list as readonly string[]).includes(v) ? (v as T) : undefined;
const strArray = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
/** Quita claves con valor `undefined` para no ensuciar el estado persistido. */
function compact<T extends object>(o: T): T {
  for (const k of Object.keys(o) as (keyof T)[]) if (o[k] === undefined) delete o[k];
  return o;
}

// ── Entidades ──────────────────────────────────────────────────

function parseAccount(v: unknown): Account | null {
  if (!isObj(v)) return null;
  const id = str(v.id);
  const name = str(v.name);
  const type = oneOf(v.type, ACCOUNT_TYPES);
  const initial = cents(v.initial);
  if (!id || !name || !type || initial === undefined) return null;
  return compact<Account>({
    id, name, type, initial,
    color: str(v.color, 40) ?? 'indigo',
    icon: str(v.icon, 40) ?? 'wallet',
    last4: optStr(v.last4, 4),
    limit: cents(v.limit) !== undefined ? Math.max(0, cents(v.limit) as number) : undefined,
    brand: str(v.brand, 60),
    network: str(v.network, 30),
    statementDay: intIn(v.statementDay, 1, 31),
    paymentDay: intIn(v.paymentDay, 1, 31),
    customBrandName: str(v.customBrandName),
    customBrandColor: str(v.customBrandColor, 40),
    statementBalance: cents(v.statementBalance),
    statementBalanceSetAt: date(v.statementBalanceSetAt),
    interestRate: finite(v.interestRate) !== undefined && (v.interestRate as number) >= 0 ? (v.interestRate as number) : undefined,
    statementMinimumPayment: cents(v.statementMinimumPayment),
    autoPayReminder: bool(v.autoPayReminder),
  });
}

function parseCategory(v: unknown): Category | null {
  if (!isObj(v)) return null;
  const id = str(v.id);
  const name = str(v.name);
  const type = oneOf(v.type, ['INCOME', 'EXPENSE'] as const);
  if (!id || !name || !type) return null;
  return { id, name, type, icon: str(v.icon, 40) ?? 'tag', color: str(v.color, 40) ?? 'indigo' };
}

function parseGoal(v: unknown): SavingsGoal | null {
  if (!isObj(v)) return null;
  const id = str(v.id);
  const name = str(v.name);
  const target = cents(v.target);
  if (!id || !name || target === undefined) return null;
  return compact<SavingsGoal>({
    id, name,
    target: Math.max(0, target),
    current: Math.max(0, cents(v.current) ?? 0),
    accountId: str(v.accountId),
    deadline: date(v.deadline) ?? null,
    color: str(v.color, 40) ?? 'indigo',
    icon: str(v.icon, 40) ?? 'target',
    yields: bool(v.yields),
    yieldRate: finite(v.yieldRate),
    categoryId: str(v.categoryId) ?? null,
    completed: bool(v.completed),
    completedDate: date(v.completedDate),
  });
}

function parseTransaction(v: unknown): Transaction | null {
  if (!isObj(v)) return null;
  const id = str(v.id);
  const type = oneOf(v.type, TX_TYPES);
  const amount = cents(v.amount);
  const d = date(v.date);
  const accountId = str(v.accountId);
  if (!id || !type || amount === undefined || amount < 0 || d === undefined || !accountId) return null;
  const months = (k: 'msiMonths' | 'mciMonths') => (type === 'EXPENSE' ? intIn(v[k], 1, 60) : undefined);
  return compact<Transaction>({
    id, type, amount, date: d, accountId,
    destinationAccountId: str(v.destinationAccountId) ?? null,
    categoryId: str(v.categoryId) ?? null,
    note: typeof v.note === 'string' ? v.note.slice(0, MAX_NOTE) : null,
    destinationGoalId: str(v.destinationGoalId) ?? null,
    sourceGoalId: str(v.sourceGoalId),
    msiMonths: months('msiMonths'),
    mciMonths: months('mciMonths'),
    mciInterestRate: finite(v.mciInterestRate),
    mciBaseAmount: cents(v.mciBaseAmount),
    isEarlySettled: bool(v.isEarlySettled),
    settledByTxId: str(v.settledByTxId),
    transferPairId: str(v.transferPairId),
    excludeFromReports: bool(v.excludeFromReports),
  });
}

function parseRecurring(v: unknown): Recurring | null {
  if (!isObj(v)) return null;
  const id = str(v.id);
  const type = oneOf(v.type, ['INCOME', 'EXPENSE'] as const);
  const amount = cents(v.amount);
  const accountId = str(v.accountId);
  const frequency = oneOf(v.frequency, FREQUENCIES);
  const startDate = date(v.startDate);
  if (!id || !type || amount === undefined || !accountId || !frequency || startDate === undefined) return null;
  return compact<Recurring>({
    id, type, amount: Math.max(0, amount), accountId, frequency, startDate,
    categoryId: str(v.categoryId) ?? null,
    note: typeof v.note === 'string' ? v.note.slice(0, MAX_NOTE) : null,
    dayOfMonth: intIn(v.dayOfMonth, 1, 31),
    monthOfYear: intIn(v.monthOfYear, 0, 11),
    dayOfWeek: intIn(v.dayOfWeek, 0, 6),
    lastGenerated: date(v.lastGenerated) ?? null,
    active: bool(v.active) ?? true,
    subscriptionBrand: str(v.subscriptionBrand, 60) ?? null,
    biweeklyDay1: intIn(v.biweeklyDay1, 1, 31),
    biweeklyDay2: intIn(v.biweeklyDay2, 1, 31),
    autoCreditCardId: str(v.autoCreditCardId),
  });
}

function parseBudget(v: unknown): Budget | null {
  if (!isObj(v)) return null;
  const id = str(v.id);
  const categoryId = str(v.categoryId);
  const limit = cents(v.limit);
  if (!id || !categoryId || limit === undefined) return null;
  return compact<Budget>({
    id, categoryId, limit: Math.max(0, limit),
    period: oneOf(v.period, BUDGET_PERIODS),
    rollover: cents(v.rollover),
    prevLeftoverProcessed: bool(v.prevLeftoverProcessed),
    customType: oneOf(v.customType, ['range', 'duration'] as const),
    customStartDay: intIn(v.customStartDay, 1, 31),
    customEndDay: intIn(v.customEndDay, 1, 31),
    customDurationValue: intIn(v.customDurationValue, 1, 366),
    customDurationUnit: oneOf(v.customDurationUnit, ['days', 'weeks'] as const),
    customStartDate: date(v.customStartDate),
    customWeekStartDay: intIn(v.customWeekStartDay, 0, 6),
  });
}

function parseNotification(v: unknown): AppNotification | null {
  if (!isObj(v)) return null;
  const id = str(v.id, 200);
  const type = oneOf(v.type, NOTIFICATION_TYPES);
  const d = date(v.date);
  if (!id || !type || d === undefined) return null;
  return {
    id, type, date: d,
    title: optStr(v.title, 200) ?? '',
    body: optStr(v.body, MAX_NOTE) ?? '',
    read: bool(v.read) ?? true,
    accent: str(v.accent, 40) ?? 'indigo',
  };
}

/** Parsea un arreglo, descarta inválidos y duplicados por id (conserva el primero). */
function parseList<T extends { id: string }>(raw: unknown, parse: (v: unknown) => T | null): { items: T[]; dropped: number } {
  const list = Array.isArray(raw) ? raw : [];
  const seen = new Set<string>();
  const items: T[] = [];
  for (const v of list) {
    const item = parse(v);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    items.push(item);
  }
  return { items, dropped: list.length - items.length };
}

// ── Pipeline ───────────────────────────────────────────────────

export function sanitizeImportedState(raw: unknown): ImportResult {
  if (!isObj(raw)) {
    return { ok: false, error: 'El archivo no contiene un respaldo válido (se esperaba un objeto JSON).' };
  }
  const meta = raw.__backup;
  if (isObj(meta) && meta.app !== undefined && meta.app !== BACKUP_APP_ID) {
    return { ok: false, error: 'Este respaldo pertenece a otra aplicación.' };
  }
  if (!Array.isArray(raw.accounts) || !Array.isArray(raw.transactions)) {
    return { ok: false, error: 'El archivo seleccionado no es una copia de seguridad de FinanzasApp (faltan cuentas o movimientos).' };
  }
  if (raw.accounts.length > 0 && !raw.accounts.some(isObj)) {
    return { ok: false, error: 'El respaldo está dañado: las cuentas no tienen un formato válido.' };
  }

  const report: ImportReport = {
    droppedAccounts: 0, droppedTransactions: 0, droppedRecurring: 0, droppedBudgets: 0,
    droppedGoals: 0, droppedCategories: 0, regeneratedIds: 0, clearedReferences: 0,
  };

  // Cuentas
  const accountsParsed = parseList(raw.accounts, parseAccount);
  const accounts = accountsParsed.items;
  report.droppedAccounts = accountsParsed.dropped;
  const accountIds = new Set(accounts.map(a => a.id));
  const creditIds = new Set(accounts.filter(a => a.type === 'CREDIT_CARD').map(a => a.id));

  // Categorías personalizadas (no pueden pisar las predeterminadas)
  const defaultIds = new Set(DEFAULT_CATEGORIES.map(c => c.id));
  const catsParsed = parseList(raw.customCategories, parseCategory);
  const customCategories = catsParsed.items.filter(c => !defaultIds.has(c.id));
  report.droppedCategories = catsParsed.dropped + (catsParsed.items.length - customCategories.length);
  const categoryIds = new Set([...defaultIds, ...customCategories.map(c => c.id)]);

  // Metas
  const goalsParsed = parseList(raw.goals, parseGoal);
  report.droppedGoals = goalsParsed.dropped;
  const goals = goalsParsed.items.map(g => {
    let next = g;
    if (g.accountId && !accountIds.has(g.accountId)) { next = { ...next }; delete next.accountId; report.clearedReferences++; }
    if (g.categoryId && !categoryIds.has(g.categoryId)) { next = { ...next, categoryId: null }; report.clearedReferences++; }
    return next;
  });
  const goalIds = new Set(goals.map(g => g.id));

  // Movimientos: ids duplicados idénticos se descartan; con contenido distinto se regenera el id.
  const rawTxs = raw.transactions as unknown[];
  const byId = new Map<string, string>();
  let transactions: Transaction[] = [];
  for (const v of rawTxs) {
    const tx = parseTransaction(v);
    if (!tx) { report.droppedTransactions++; continue; }
    const fingerprint = JSON.stringify(tx);
    const prev = byId.get(tx.id);
    if (prev !== undefined) {
      if (prev === fingerprint) { report.droppedTransactions++; continue; }
      tx.id = createId('tx');
      report.regeneratedIds++;
    }
    byId.set(tx.id, fingerprint);
    transactions.push(tx);
  }

  // Referencias de cada movimiento
  const kept: Transaction[] = [];
  for (const t0 of transactions) {
    const t = { ...t0 };
    if (!accountIds.has(t.accountId)) { report.droppedTransactions++; continue; }
    if (t.type === 'TRANSFER') {
      if (!t.destinationAccountId || !accountIds.has(t.destinationAccountId)) {
        // Transferencia hacia una cuenta inexistente alteraría saldos: se descarta.
        report.droppedTransactions++;
        continue;
      }
      if (t.categoryId) t.categoryId = null;
    } else if (t.destinationAccountId) {
      t.destinationAccountId = null;
    }
    if (t.categoryId && !categoryIds.has(t.categoryId)) { t.categoryId = null; report.clearedReferences++; }
    if (t.destinationGoalId && !goalIds.has(t.destinationGoalId)) { t.destinationGoalId = null; report.clearedReferences++; }
    if (t.sourceGoalId && !goalIds.has(t.sourceGoalId)) { delete t.sourceGoalId; report.clearedReferences++; }
    if ((t.msiMonths || t.mciMonths) && !creditIds.has(t.accountId)) {
      delete t.msiMonths; delete t.mciMonths; report.clearedReferences++;
    }
    kept.push(t);
  }
  transactions = kept;

  // Pares huérfanos (un solo lado) y liquidaciones con movimiento inexistente.
  const txIds = new Set(transactions.map(t => t.id));
  const pairCount = new Map<string, number>();
  for (const t of transactions) if (t.transferPairId) pairCount.set(t.transferPairId, (pairCount.get(t.transferPairId) ?? 0) + 1);
  transactions = transactions.map(t => {
    let next = t;
    if (t.transferPairId && (pairCount.get(t.transferPairId) ?? 0) < 2) {
      next = { ...next }; delete next.transferPairId; report.clearedReferences++;
    }
    if (t.settledByTxId && !txIds.has(t.settledByTxId)) {
      next = { ...next }; delete next.settledByTxId; delete next.isEarlySettled; report.clearedReferences++;
    }
    return next;
  });

  // Recurrentes
  const recParsed = parseList(raw.recurring, parseRecurring);
  report.droppedRecurring = recParsed.dropped;
  const recurring = recParsed.items.flatMap(r => {
    if (!accountIds.has(r.accountId)) { report.droppedRecurring++; return []; }
    const next = { ...r };
    if (next.categoryId && !categoryIds.has(next.categoryId)) { next.categoryId = null; report.clearedReferences++; }
    if (next.autoCreditCardId && !creditIds.has(next.autoCreditCardId)) { delete next.autoCreditCardId; report.clearedReferences++; }
    return [next];
  });

  // Presupuestos (una categoría válida por presupuesto)
  const budParsed = parseList(raw.budgets, parseBudget);
  report.droppedBudgets = budParsed.dropped;
  const budgetCats = new Set<string>();
  const budgets = budParsed.items.filter(b => {
    if (!categoryIds.has(b.categoryId) || budgetCats.has(b.categoryId)) { report.droppedBudgets++; return false; }
    budgetCats.add(b.categoryId);
    return true;
  });

  // Migraciones en un único pipeline (idempotentes)
  transactions = migrateLegacyGoalWithdrawals(goals, migrateLegacyDebtPairs(accounts, transactions));

  // Notificaciones y alertLog acotados
  const notifications = capNotifications(parseList(raw.notifications, parseNotification).items);
  const rawLog = isObj(raw.alertLog) ? raw.alertLog : {};
  const cleanLog: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawLog)) {
    const n = date(v);
    if (n !== undefined && k.length <= 200) cleanLog[k] = n;
  }

  const profile = isObj(raw.profile)
    ? { name: str(raw.profile.name) ?? 'Tu Perfil', email: optStr(raw.profile.email) ?? '', phone: optStr(raw.profile.phone, 30) ?? '' }
    : undefined;

  const customBrands = Array.isArray(raw.customBrands)
    ? raw.customBrands.flatMap(b => {
        if (!isObj(b)) return [];
        const id = str(b.id); const name = str(b.name); const color = str(b.color, 40);
        return id && name && color ? [{ id, name, color }] : [];
      })
    : [];

  const state: AppState = {
    accounts,
    transactions,
    budgets,
    goals,
    notifications,
    recurring,
    customCategories,
    currency: oneOf(raw.currency, CURRENCIES) ?? 'MXN',
    biometricLock: bool(raw.biometricLock) ?? false,
    dark: bool(raw.dark) ?? false,
    balanceHidden: bool(raw.balanceHidden) ?? false,
    profile,
    cardOrder: strArray(raw.cardOrder).length ? strArray(raw.cardOrder) : ['debit', 'cash', 'credit'],
    hiddenCards: strArray(raw.hiddenCards),
    pushNotificationsEnabled: bool(raw.pushNotificationsEnabled) ?? true,
    notificationDaysBefore: intIn(raw.notificationDaysBefore, 1, 30) ?? 3,
    notificationHour: intIn(raw.notificationHour, 0, 23) ?? 9,
    notificationMinute: intIn(raw.notificationMinute, 0, 59) ?? 0,
    notificationHour2: intIn(raw.notificationHour2, 0, 23) ?? 21,
    notificationMinute2: intIn(raw.notificationMinute2, 0, 59) ?? 0,
    notificationFrequency: oneOf(raw.notificationFrequency, ['once', 'twice'] as const) ?? 'twice',
    customBrands,
    alertLog: mergeAlertLog(cleanLog, []),
  };
  if (!state.profile) delete state.profile;

  return { ok: true, state, report };
}

/** Resumen legible de las correcciones aplicadas (vacío si no hubo ninguna). */
export function describeImportReport(r: ImportReport): string {
  const parts: string[] = [];
  const add = (n: number, label: string) => { if (n > 0) parts.push(`${n} ${label}`); };
  add(r.droppedAccounts, 'cuenta(s) inválida(s) descartada(s)');
  add(r.droppedTransactions, 'movimiento(s) inválido(s) o duplicado(s) descartado(s)');
  add(r.droppedRecurring, 'recurrente(s) descartado(s)');
  add(r.droppedBudgets, 'presupuesto(s) descartado(s)');
  add(r.droppedGoals, 'meta(s) descartada(s)');
  add(r.droppedCategories, 'categoría(s) descartada(s)');
  add(r.regeneratedIds, 'id(s) duplicado(s) regenerado(s)');
  add(r.clearedReferences, 'referencia(s) rota(s) limpiada(s)');
  return parts.join('\n');
}

/**
 * Respaldo exportable: el estado sin datos efímeros (bandeja de notificaciones in-app),
 * con `alertLog` podado y metadatos de versión. Mantiene `accounts`/`transactions` en la raíz
 * para que versiones anteriores de la app puedan importarlo.
 */
export function buildBackupPayload(state: AppState, now = Date.now()) {
  return {
    __backup: { app: BACKUP_APP_ID, schemaVersion: BACKUP_SCHEMA_VERSION, exportedAt: now },
    ...state,
    notifications: [],
    alertLog: mergeAlertLog(state.alertLog, [], now),
  };
}
