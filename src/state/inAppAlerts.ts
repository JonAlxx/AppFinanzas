import { AppNotification, AppState, Transaction } from '../data/types';
import { upcomingPayments } from '../data/selectors';
import { catById } from '../data/catalog';
import { fmtMXN } from '../data/format';
import { computeBudgetProgress, effectiveBudgetLimit, getPeriodBounds, spentInPeriod } from '../utils/budget';

/** Máximo de notificaciones in-app conservadas en el estado persistido. */
export const MAX_IN_APP_NOTIFICATIONS = 100;
/** Máximo de claves de deduplicación conservadas. */
const MAX_ALERT_LOG_ENTRIES = 500;
/** Antigüedad máxima de una clave de deduplicación (cubre periodos anuales). */
const ALERT_LOG_TTL_MS = 400 * 86_400_000;
/** Si un solo cambio de estado agrega/edita más movimientos que esto, se trata como carga masiva. */
const BULK_CHANGE_THRESHOLD = 10;

const BUDGET_THRESHOLDS = [80, 100] as const;

export interface AlertBatch {
  notifications: AppNotification[];
  /** Claves a registrar en `alertLog` (incluye claves silenciadas sin notificación). */
  keys: string[];
}

const EMPTY: AlertBatch = { notifications: [], keys: [] };

function alreadyEmitted(state: AppState, key: string): boolean {
  return !!state.alertLog?.[key] || state.notifications.some(n => n.id === key);
}

// ── Recordatorios de recurrentes (próximos 7 días) ─────────────

/**
 * Clave determinista `recurring-<ruleId>-<fechaOcurrencia>`. Se conserva este formato porque
 * APPLY_MATERIALIZATION marca como leída la notificación cuyo id coincide con el movimiento.
 */
export function buildRecurringReminders(state: AppState, now = Date.now()): AlertBatch {
  if (state.recurring.length === 0) return EMPTY;
  const out: AppNotification[] = [];

  for (const p of upcomingPayments(state.recurring, 7, 10)) {
    // Recordatorio de TDC sin saldo exigible: no hay nada que pagar.
    if (p.rule.autoCreditCardId && p.rule.amount <= 0) continue;
    const key = `recurring-${p.rule.id}-${p.date}`;
    if (alreadyEmitted(state, key)) continue;

    const isIncome = p.rule.type === 'INCOME';
    const d = new Date(p.date);
    const dateStr = `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`;
    const amountStr = fmtMXN(p.rule.amount);

    out.push({
      id: key,
      type: isIncome ? 'income' : 'budget',
      title: isIncome ? 'Próximo ingreso programado' : 'Próximo pago programado',
      body: isIncome
        ? `Tu ingreso "${p.rule.note || 'Sueldo'}" por ${amountStr} está programado para el ${dateStr}.`
        : `Tu pago "${p.rule.note || 'Servicio'}" por ${amountStr} vencerá el ${dateStr}.`,
      date: now,
      read: false,
      accent: isIncome ? 'green' : 'rose',
    });
  }
  return { notifications: out, keys: out.map(n => n.id) };
}

// ── Alertas reactivas de presupuesto ───────────────────────────

/** Movimientos agregados o modificados entre dos versiones del arreglo. */
function changedTransactions(prev: Transaction[], next: Transaction[]): Transaction[] {
  if (prev === next) return [];
  const prevById = new Map(prev.map(t => [t.id, t]));
  const changed: Transaction[] = [];
  for (const t of next) {
    const old = prevById.get(t.id);
    if (old !== t) changed.push(t);
  }
  return changed;
}

/**
 * Evalúa umbrales 80%/100% SOLO para los presupuestos cuyas categorías fueron afectadas
 * por movimientos de gasto agregados/editados entre `prev` y `next`.
 * Clave: `budget-<budgetId>-<inicioPeriodo>-<umbral>` → una alerta por umbral y periodo.
 */
export function evaluateBudgetAlerts(prev: AppState, next: AppState, now = Date.now()): AlertBatch {
  if (next.budgets.length === 0) return EMPTY;
  const changed = changedTransactions(prev.transactions, next.transactions);
  if (changed.length === 0) return EMPTY;

  const affectedCategories = new Set(
    changed.filter(t => t.type === 'EXPENSE' && t.categoryId).map(t => t.categoryId as string)
  );
  if (affectedCategories.size === 0) return EMPTY;

  // Carga masiva (importación, simulador): registrar claves sin notificar para no inundar.
  const silent = changed.length > BULK_CHANGE_THRESHOLD;

  // Mismo criterio de quincena personalizada que BudgetsScreen.
  const biweeklyRule = next.recurring.find(
    r => r.active && r.frequency === 'biweekly' && (r.biweeklyDay1 !== undefined || r.biweeklyDay2 !== undefined)
  );

  const notifications: AppNotification[] = [];
  const keys: string[] = [];

  for (const b of next.budgets) {
    if (!affectedCategories.has(b.categoryId) || effectiveBudgetLimit(b) <= 0) continue;

    const { currentStart, currentEnd } = getPeriodBounds(
      b.period, now,
      biweeklyRule?.biweeklyDay1, biweeklyRule?.biweeklyDay2,
      b.customType, b.customStartDay, b.customEndDay,
      b.customDurationValue, b.customDurationUnit, b.customStartDate, b.customWeekStartDay,
    );
    const spent = spentInPeriod(next.transactions, b.categoryId, currentStart, currentEnd, next.accounts);
    // Mismo cálculo que BudgetsScreen (límite efectivo con rollover).
    const progress = computeBudgetProgress(b, spent);
    const limit = progress.effectiveLimit;
    const pct = progress.pct;

    const crossed = BUDGET_THRESHOLDS.filter(th => pct >= th);
    const pendingKeys = crossed
      .map(th => ({ th, key: `budget-${b.id}-${currentStart}-${th}` }))
      .filter(({ key }) => !alreadyEmitted(next, key));
    if (pendingKeys.length === 0) continue;

    keys.push(...pendingKeys.map(p => p.key));
    if (silent) continue;

    // Si se cruzan 80% y 100% a la vez, solo se notifica el umbral más alto.
    const top = pendingKeys[pendingKeys.length - 1];
    const cat = catById(b.categoryId, next.customCategories);
    const name = cat?.name || 'tu presupuesto';
    const exceeded = top.th >= 100;
    // "Excedido" solo si se rebasa el límite efectivo (igual que el estado de BudgetsScreen).
    const title = !exceeded
      ? `Presupuesto al ${Math.floor(pct)}%: ${name}`
      : progress.over ? `Presupuesto excedido: ${name}` : `Presupuesto agotado: ${name}`;

    notifications.push({
      id: top.key,
      type: 'budget',
      title,
      body: exceeded
        ? `Llevas ${fmtMXN(spent)} de ${fmtMXN(limit)} en este periodo.`
        : `Has usado ${fmtMXN(spent)} de ${fmtMXN(limit)}. Te quedan ${fmtMXN(Math.max(0, limit - spent))}.`,
      date: now,
      read: false,
      accent: exceeded ? 'rose' : 'orange',
    });
  }

  return { notifications, keys };
}

// ── Helpers de reducer ─────────────────────────────────────────

/** Ordena por fecha desc y conserva las MAX_IN_APP_NOTIFICATIONS más recientes, sin ids repetidos. */
export function capNotifications(list: AppNotification[]): AppNotification[] {
  const seen = new Set<string>();
  const unique: AppNotification[] = [];
  for (const n of list) {
    if (seen.has(n.id)) continue;
    seen.add(n.id);
    unique.push(n);
  }
  unique.sort((a, b) => b.date - a.date);
  return unique.slice(0, MAX_IN_APP_NOTIFICATIONS);
}

/** Fusiona claves nuevas en el log y poda por antigüedad/tamaño. */
export function mergeAlertLog(
  log: Record<string, number> | undefined,
  keys: string[],
  now = Date.now(),
): Record<string, number> {
  const merged: Record<string, number> = { ...(log || {}) };
  for (const k of keys) merged[k] = merged[k] ?? now;

  const entries = Object.entries(merged).filter(([, ts]) => now - ts <= ALERT_LOG_TTL_MS);
  entries.sort((a, b) => b[1] - a[1]);
  return Object.fromEntries(entries.slice(0, MAX_ALERT_LOG_ENTRIES));
}
