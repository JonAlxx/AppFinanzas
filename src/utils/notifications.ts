import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';

import { Account, Recurring, Transaction } from '../data/types';
import { dueDatesBetween, getCreditCardSummary } from '../data/selectors';
import { subscriptionBrandFor } from '../data/catalog';
import { fmtMXN } from '../data/format';
import { addDays, startOfDay } from './dates';

/**
 * Motor de notificaciones locales (OS) — Expo SDK 54 / expo-notifications ~0.32.
 *
 * Reglas:
 *  - Toda (re)programación pasa por una cola en memoria (`runExclusive`): nunca corren dos en paralelo.
 *  - Scope 'all'   → un único cancelAllScheduledNotificationsAsync() + recurrentes + TDC.
 *  - Scope 'credit'→ cancela solo los identificadores `cc:*` y reprograma los de TDC.
 *  - Solo triggers `SchedulableTriggerInputTypes.DATE` con fecha > now + MIN_LEAD_MS.
 *    (Un trigger mal formado en Android se convierte en `{ type: 'channel' }` = entrega inmediata.)
 */

// ── Configuración ──────────────────────────────────────────────

/** Canal Android. Se usa un id nuevo porque el canal 'default' anterior se creó con importancia LOW (4) y Android no permite subirla por código. */
export const NOTIFICATION_CHANNEL_ID = 'finanzas-recordatorios';
/** Margen mínimo hacia el futuro para cualquier notificación programada. */
export const MIN_LEAD_MS = 10_000;
/** Ventana de búsqueda de ocurrencias recurrentes (además de `daysBefore`). */
const RECURRING_LOOKAHEAD_DAYS = 30;
/** Tope de notificaciones pendientes en el SO (iOS permite 64; Android limita alarmas por app). */
const MAX_SCHEDULED = 60;
/** Segundos de espera para la notificación de prueba (respeta MIN_LEAD_MS). */
export const TEST_NOTIFICATION_DELAY_S = 15;

const REC_PREFIX = 'rec:';
const CC_PREFIX = 'cc:';
const TEST_PREFIX = 'test:';

const NATIVE_SUPPORTED = Platform.OS === 'android' || Platform.OS === 'ios';

// Comportamiento en foreground. Envuelto en try para entornos sin módulo nativo.
if (NATIVE_SUPPORTED) {
  try {
    Notifications.setNotificationHandler({
      handleNotification: async () => ({
        shouldShowBanner: true,
        shouldShowList: true,
        shouldPlaySound: true,
        shouldSetBadge: false,
      }),
    });
  } catch (e) {
    console.warn('[Notifications] No se pudo registrar el handler:', e);
  }
}

// ── Tipos ──────────────────────────────────────────────────────

export interface NotificationSettings {
  enabled: boolean;
  daysBefore: number;
  hour: number;
  minute: number;
  hour2: number;
  minute2: number;
  frequency: 'once' | 'twice' | string;
}

export interface NotificationSnapshot {
  recurring: Recurring[];
  accounts: Account[];
  transactions: Transaction[];
  settings: NotificationSettings;
}

export type RescheduleScope = 'all' | 'credit';

export interface PlannedNotification {
  identifier: string;
  /** Timestamp absoluto (ms) en que debe dispararse. */
  date: number;
  title: string;
  body: string;
  data: Record<string, unknown>;
}

/**
 * Horarios de aviso para un evento: de `daysBefore` días antes hasta 1 día antes,
 * en 1 o 2 franjas horarias. Descarta todo lo que no esté al menos MIN_LEAD_MS en el futuro.
 */
function alertSlotsFor(eventDayMs: number, settings: NotificationSettings, now: number) {
  const out: { date: number; daysBefore: number; slot: number }[] = [];
  const minDate = now + MIN_LEAD_MS;
  const slots: [number, number][] = settings.frequency === 'once'
    ? [[settings.hour, settings.minute]]
    : [[settings.hour, settings.minute], [settings.hour2, settings.minute2]];

  for (let d = Math.max(1, settings.daysBefore); d >= 1; d--) {
    slots.forEach(([h, m], slot) => {
      const at = new Date(eventDayMs);
      at.setDate(at.getDate() - d);
      at.setHours(h, m, 0, 0);
      const ms = at.getTime();
      if (ms > minDate) out.push({ date: ms, daysBefore: d, slot });
    });
  }
  return out;
}

const daysText = (d: number) => (d === 1 ? 'Falta 1 día' : `Faltan ${d} días`);

// ── Planificación (funciones puras) ────────────────────────────

/** Recordatorios de recurrentes. Excluye reglas automáticas de TDC (las cubre `buildCreditCardPlan`). */
export function buildRecurringPlan(snapshot: NotificationSnapshot, now = Date.now()): PlannedNotification[] {
  const { recurring, transactions, settings } = snapshot;
  const out: PlannedNotification[] = [];
  const materialized = new Set(
    transactions.filter(t => t.id.startsWith('tx-rec-')).map(t => t.id)
  );
  const horizon = addDays(now, RECURRING_LOOKAHEAD_DAYS + settings.daysBefore);

  for (const rule of recurring) {
    if (!rule.active || rule.autoCreditCardId) continue;
    if (rule.frequency === 'once' && rule.lastGenerated) continue;
    const lastGen = rule.lastGenerated ? startOfDay(rule.lastGenerated) : null;

    for (const occurrence of dueDatesBetween(rule, now, horizon)) {
      if (lastGen !== null && occurrence <= lastGen) continue;
      if (materialized.has(`tx-rec-${rule.id}-${occurrence}`)) continue;

      const isIncome = rule.type === 'INCOME';
      const brand = subscriptionBrandFor(rule.subscriptionBrand);
      const concept = brand ? brand.name : (rule.note || 'tu movimiento');
      const amount = fmtMXN(rule.amount);

      for (const s of alertSlotsFor(occurrence, settings, now)) {
        out.push({
          identifier: `${REC_PREFIX}${rule.id}:${occurrence}:${s.daysBefore}:${s.slot}`,
          date: s.date,
          title: isIncome ? 'Ingreso próximo' : 'Pago próximo',
          body: `${daysText(s.daysBefore)} para tu ${isIncome ? 'ingreso' : 'pago'} de ${concept} por ${amount}.`,
          data: { kind: 'recurring', ruleId: rule.id, occurrenceDate: occurrence },
        });
      }
    }
  }
  return out;
}

/** Recordatorios de fecha límite de pago de TDC con el saldo al corte exigible. */
export function buildCreditCardPlan(snapshot: NotificationSnapshot, now = Date.now()): PlannedNotification[] {
  const { accounts, transactions, settings } = snapshot;
  const out: PlannedNotification[] = [];
  const today = startOfDay(now);

  for (const acc of accounts) {
    if (acc.type !== 'CREDIT_CARD' || !acc.paymentDay) continue;
    // Pago para no generar intereses del último corte y su fecha límite real (días 29–31 ajustados).
    const summary = getCreditCardSummary(acc, transactions, now);
    const balance = summary.payToAvoidInterest;
    const paymentDate = summary.paymentDueMs;
    // Sin saldo exigible, o fecha límite ya vencida (el siguiente corte aún no se factura).
    if (balance <= 0 || paymentDate === null || paymentDate < today) continue;
    const amount = fmtMXN(balance);

    for (const s of alertSlotsFor(paymentDate, settings, now)) {
      const when = s.daysBefore === 1 ? 'Mañana' : `En ${s.daysBefore} días`;
      out.push({
        identifier: `${CC_PREFIX}${acc.id}:${paymentDate}:${s.daysBefore}:${s.slot}`,
        date: s.date,
        title: `Pago de Tarjeta: ${acc.name}`,
        body: `⚠️ ${when} es la fecha límite de pago. Tienes un saldo de ${amount} por cubrir.`,
        data: { kind: 'credit-card', accountId: acc.id, paymentDate },
      });
    }
  }
  return out;
}

// ── Acceso nativo seguro ───────────────────────────────────────

let channelReady: Promise<void> | null = null;

/** Canal creado por versiones anteriores con importancia LOW. */
export const LEGACY_CHANNEL_ID = 'default';
let legacyChannelCleanupDone = false;

/** Elimina una sola vez (por sesión) el canal antiguo; cualquier error se ignora. */
async function removeLegacyChannelOnce(): Promise<void> {
  if (legacyChannelCleanupDone) return;
  legacyChannelCleanupDone = true;
  try {
    await Notifications.deleteNotificationChannelAsync(LEGACY_CHANNEL_ID);
  } catch (e) {
    console.warn('[Notifications] No se pudo eliminar el canal antiguo:', e);
  }
}

function ensureChannel(): Promise<void> {
  if (Platform.OS !== 'android') return Promise.resolve();
  if (!channelReady) {
    channelReady = Notifications.setNotificationChannelAsync(NOTIFICATION_CHANNEL_ID, {
      name: 'Recordatorios de pagos',
      importance: Notifications.AndroidImportance.HIGH,
      vibrationPattern: [0, 250, 250, 250],
      lightColor: '#FF4F46E5',
    })
      // El canal nuevo ya existe: es seguro retirar el antiguo.
      .then(() => removeLegacyChannelOnce())
      .catch(e => {
        channelReady = null; // reintentar en la próxima corrida
        throw e;
      });
  }
  return channelReady;
}

/** Configura el canal y solicita permiso solo si aún se puede preguntar. */
export async function ensureNotificationPermissions(): Promise<boolean> {
  if (!NATIVE_SUPPORTED) return false;
  try {
    await ensureChannel();
    const current = await Notifications.getPermissionsAsync();
    if (current.granted) return true;
    if (!current.canAskAgain) return false;
    const requested = await Notifications.requestPermissionsAsync();
    return requested.granted;
  } catch (e) {
    console.warn('[Notifications] Error al solicitar permisos:', e);
    return false;
  }
}

async function scheduleOne(item: PlannedNotification): Promise<boolean> {
  // Re-chequeo justo antes de llamar al SO: la planificación pudo tardar.
  if (item.date <= Date.now() + MIN_LEAD_MS) return false;
  await Notifications.scheduleNotificationAsync({
    identifier: item.identifier,
    content: { title: item.title, body: item.body, sound: true, data: item.data },
    trigger: {
      type: Notifications.SchedulableTriggerInputTypes.DATE,
      date: item.date,
      channelId: NOTIFICATION_CHANNEL_ID,
    },
  });
  return true;
}

// ── Cola exclusiva (mutex en memoria) ──────────────────────────

let chain: Promise<unknown> = Promise.resolve();

/** Ejecuta `task` cuando termine la anterior. Nunca hay dos tareas nativas en paralelo. */
function runExclusive<T>(task: () => Promise<T>): Promise<T> {
  const result = chain.then(task, task);
  chain = result.catch(() => undefined);
  return result;
}

let pendingScope: RescheduleScope | null = null;
let rescheduleQueued = false;
let latestSnapshot: (() => NotificationSnapshot) | null = null;

/**
 * Solicita una reprogramación. Las solicitudes que llegan mientras hay una en cola se
 * fusionan ('all' domina a 'credit') y se ejecutan con el snapshot más reciente.
 */
export function requestNotificationReschedule(
  scope: RescheduleScope,
  getSnapshot: () => NotificationSnapshot,
): Promise<void> {
  pendingScope = pendingScope === 'all' || scope === 'all' ? 'all' : 'credit';
  latestSnapshot = getSnapshot;
  if (rescheduleQueued) return chain.then(() => undefined);
  rescheduleQueued = true;

  return runExclusive(async () => {
    rescheduleQueued = false;
    const effectiveScope = pendingScope ?? scope;
    pendingScope = null;
    const snapshot = (latestSnapshot ?? getSnapshot)();
    await performReschedule(effectiveScope, snapshot);
  });
}

async function performReschedule(scope: RescheduleScope, snapshot: NotificationSnapshot): Promise<void> {
  if (!NATIVE_SUPPORTED) return;
  try {
    if (!snapshot.settings.enabled) {
      await Notifications.cancelAllScheduledNotificationsAsync();
      return;
    }
    if (!(await ensureNotificationPermissions())) return;

    const now = Date.now();
    let plan: PlannedNotification[];
    let budget = MAX_SCHEDULED;

    if (scope === 'all') {
      await Notifications.cancelAllScheduledNotificationsAsync();
      plan = [...buildRecurringPlan(snapshot, now), ...buildCreditCardPlan(snapshot, now)];
    } else {
      const scheduled = await Notifications.getAllScheduledNotificationsAsync();
      let kept = 0;
      for (const req of scheduled) {
        if (req.identifier.startsWith(CC_PREFIX)) {
          await Notifications.cancelScheduledNotificationAsync(req.identifier);
        } else {
          kept++;
        }
      }
      budget = Math.max(0, MAX_SCHEDULED - kept);
      plan = buildCreditCardPlan(snapshot, now);
    }

    plan.sort((a, b) => a.date - b.date);
    let count = 0;
    for (const item of plan) {
      if (count >= budget) break;
      if (await scheduleOne(item)) count++;
    }
    console.log(`[Notifications] Reprogramación '${scope}': ${count} alertas (${plan.length} candidatas).`);
  } catch (e) {
    console.warn('[Notifications] Error al reprogramar:', e);
  }
}

// ── Notificación de prueba (panel admin) ───────────────────────

/** Programa una notificación de prueba en TEST_NOTIFICATION_DELAY_S segundos, dentro de la cola exclusiva. */
export function triggerTestNotification(amountCents: number, note: string, isIncome: boolean): Promise<void> {
  if (!NATIVE_SUPPORTED) {
    return Promise.reject(new Error('notifications_unsupported'));
  }
  return runExclusive(async () => {
    if (!(await ensureNotificationPermissions())) {
      throw new Error('notifications_permission_denied');
    }
    const amount = fmtMXN(amountCents);
    await Notifications.scheduleNotificationAsync({
      identifier: `${TEST_PREFIX}${Date.now()}`,
      content: {
        title: isIncome ? 'Ingreso próximo (Prueba)' : 'Pago próximo (Prueba)',
        body: `Prueba: Se acerca tu ${isIncome ? 'ingreso' : 'pago'} de ${amount} para: ${note}.`,
        sound: true,
        data: { kind: 'test' },
      },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL,
        seconds: TEST_NOTIFICATION_DELAY_S,
        channelId: NOTIFICATION_CHANNEL_ID,
      },
    });
  });
}
