import React, { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { AppState as RNAppState, NativeModules } from 'react-native';
import { AppState } from '../data/types';
import { calculateStatementBalance } from '../data/selectors';
import { migrateLegacyDebtPairs } from '../data/cashflow';
import { migrateLegacyGoalWithdrawals } from '../data/goals';
import { localDateKey } from '../utils/dates';
import { Action, initialState, reducer } from './reducer';
import { saveState } from './persistence';
import {
  NotificationSnapshot,
  RescheduleScope,
  requestNotificationReschedule,
} from '../utils/notifications';
import { updateWidgetData } from '../utils/widgetSync';
import { syncAutoCreditCardRule } from './autoCreditCardSync';
import { buildRecurringReminders, capNotifications, evaluateBudgetAlerts } from './inAppAlerts';

interface AppStateContextValue {
  state: AppState;
  dispatch: React.Dispatch<Action>;
}

const AppStateContext = createContext<AppStateContextValue | null>(null);

// ── Tiempos de debounce ────────────────────────────────────────
const PERSIST_DEBOUNCE_MS = 450;
const WIDGET_DEBOUNCE_MS = 600;
/** Cambios de calendario (recurrentes, cuentas, ajustes): se agrupan ediciones seguidas. */
const SCHEDULE_ALL_DEBOUNCE_MS = 1_500;
/** Cambios de saldo de TDC: debounce largo, solo reprograma las alertas `cc:*`. */
const SCHEDULE_CREDIT_DEBOUNCE_MS = 5_000;

/**
 * Firma de lo que afecta al calendario de recurrentes y a las fechas de TDC.
 * Excluye `transactions` y el `amount` de las reglas automáticas de TDC (que cambia con cada gasto).
 */
function calendarSignature(state: AppState): string {
  const rules = state.recurring
    .filter(r => !r.autoCreditCardId)
    .map(r => [
      r.id, r.type, r.amount, r.accountId, r.note ?? '', r.frequency, r.dayOfMonth, r.monthOfYear,
      r.dayOfWeek, r.startDate, r.lastGenerated ?? null, r.active, r.subscriptionBrand ?? '',
      r.biweeklyDay1, r.biweeklyDay2,
    ]);
  const accounts = state.accounts.map(a => [a.id, a.type, a.name, a.paymentDay, a.statementDay, a.limit]);
  const settings = [
    state.pushNotificationsEnabled ?? true,
    state.notificationDaysBefore ?? 3,
    state.notificationHour ?? 9,
    state.notificationMinute ?? 0,
    state.notificationHour2 ?? 21,
    state.notificationMinute2 ?? 0,
    state.notificationFrequency ?? 'twice',
    state.currency,
  ];
  return JSON.stringify([rules, accounts, settings]);
}

/** Firma del saldo exigible por TDC: solo cambia si cambia el monto que muestran las alertas `cc:*`. */
function creditBalanceSignature(state: AppState): string {
  return state.accounts
    .filter(a => a.type === 'CREDIT_CARD' && a.paymentDay)
    .map(a => `${a.id}:${calculateStatementBalance(a, state.transactions)}`)
    .join('|');
}

function snapshotOf(state: AppState): NotificationSnapshot {
  return {
    recurring: state.recurring,
    accounts: state.accounts,
    transactions: state.transactions,
    settings: {
      enabled: state.pushNotificationsEnabled ?? true,
      daysBefore: state.notificationDaysBefore ?? 3,
      hour: state.notificationHour ?? 9,
      minute: state.notificationMinute ?? 0,
      hour2: state.notificationHour2 ?? 21,
      minute2: state.notificationMinute2 ?? 0,
      frequency: state.notificationFrequency ?? 'twice',
    },
  };
}

export function AppStateProvider({
  initial,
  children,
}: { initial?: AppState; children: React.ReactNode }) {
  // Normalize persisted state (older versions might lack some fields)
  const seed: AppState = initial
    ? {
        ...initial,
        // Dedup por id + asignación idempotente de transferPairId a pagos de TDC antiguos.
        // + vínculo `sourceGoalId` a retiros de metas antiguos (para revertirlos al borrar).
        transactions: migrateLegacyGoalWithdrawals(
          initial.goals ?? [],
          migrateLegacyDebtPairs(
            initial.accounts ?? [],
            (initial.transactions ?? []).filter(
              (tx, index, self) => self.findIndex(t => t.id === tx.id) === index
            ),
          ),
        ),
        notifications: capNotifications(initial.notifications ?? []),
        recurring: initial.recurring ?? [],
        customCategories: initial.customCategories ?? [],
        currency: initial.currency ?? 'MXN',
        biometricLock: initial.biometricLock ?? false,
        profile: initial.profile ?? {
          name: 'Tu Perfil',
          email: 'Finanzas Personales',
          phone: '',
        },
        cardOrder: initial.cardOrder ?? ['debit', 'cash', 'credit'],
        alertLog: initial.alertLog ?? {},
      }
    : initialState(false);
  const [state, dispatch] = useReducer(reducer, seed);

  // Referencia siempre actualizada al estado (para flush y snapshots sin cerrar sobre valores viejos).
  const stateRef = useRef(state);
  stateRef.current = state;

  // ── Persistencia y widgets con debounce ──────────────────────
  const persistTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const widgetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const persistDirty = useRef(false);
  const widgetDirty = useRef(false);
  // Encadena escrituras para que nunca se resuelvan fuera de orden.
  const writeChain = useRef<Promise<void>>(Promise.resolve());

  const flushPersist = useCallback(() => {
    if (persistTimer.current) {
      clearTimeout(persistTimer.current);
      persistTimer.current = null;
    }
    if (!persistDirty.current) return;
    persistDirty.current = false;
    const snapshot = stateRef.current;
    writeChain.current = writeChain.current.then(() => saveState(snapshot));
  }, []);

  const flushWidgets = useCallback(() => {
    if (widgetTimer.current) {
      clearTimeout(widgetTimer.current);
      widgetTimer.current = null;
    }
    if (!widgetDirty.current) return;
    widgetDirty.current = false;
    updateWidgetData(stateRef.current);
  }, []);

  useEffect(() => {
    persistDirty.current = true;
    widgetDirty.current = true;
    if (persistTimer.current) clearTimeout(persistTimer.current);
    if (widgetTimer.current) clearTimeout(widgetTimer.current);
    persistTimer.current = setTimeout(flushPersist, PERSIST_DEBOUNCE_MS);
    widgetTimer.current = setTimeout(flushWidgets, WIDGET_DEBOUNCE_MS);
  }, [state, flushPersist, flushWidgets]);

  // ── Reprogramación de notificaciones OS (desacoplada de transactions) ──
  const scheduleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingScheduleScope = useRef<RescheduleScope | null>(null);

  const flushSchedule = useCallback(() => {
    if (scheduleTimer.current) {
      clearTimeout(scheduleTimer.current);
      scheduleTimer.current = null;
    }
    const scope = pendingScheduleScope.current;
    if (!scope) return;
    pendingScheduleScope.current = null;
    requestNotificationReschedule(scope, () => snapshotOf(stateRef.current));
  }, []);

  const queueSchedule = useCallback((scope: RescheduleScope) => {
    const merged: RescheduleScope =
      pendingScheduleScope.current === 'all' || scope === 'all' ? 'all' : 'credit';
    pendingScheduleScope.current = merged;
    if (scheduleTimer.current) clearTimeout(scheduleTimer.current);
    scheduleTimer.current = setTimeout(
      flushSchedule,
      merged === 'all' ? SCHEDULE_ALL_DEBOUNCE_MS : SCHEDULE_CREDIT_DEBOUNCE_MS,
    );
  }, [flushSchedule]);

  // ── Cambio de día con la app abierta ─────────────────────────
  // Al volver a foreground se compara la fecha local; si cambió (p. ej. se cruzó un corte a
  // medianoche) se re-evalúan la regla automática de TDC, las notificaciones y los widgets.
  const [dayKey, setDayKey] = useState(() => localDateKey(Date.now()));
  useEffect(() => {
    const sub = RNAppState.addEventListener('change', next => {
      if (next !== 'active') return;
      const key = localDateKey(Date.now());
      setDayKey(prev => (prev === key ? prev : key));
    });
    return () => sub.remove();
  }, []);

  const lastWidgetDay = useRef(dayKey);
  useEffect(() => {
    if (lastWidgetDay.current === dayKey) return;
    lastWidgetDay.current = dayKey;
    widgetDirty.current = true;
    if (widgetTimer.current) clearTimeout(widgetTimer.current);
    widgetTimer.current = setTimeout(flushWidgets, WIDGET_DEBOUNCE_MS);
  }, [dayKey, flushWidgets]);

  const calendarSig = useMemo(
    () => `${dayKey}|${calendarSignature(state)}`,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      dayKey, state.recurring, state.accounts, state.currency, state.pushNotificationsEnabled,
      state.notificationDaysBefore, state.notificationHour, state.notificationMinute,
      state.notificationHour2, state.notificationMinute2, state.notificationFrequency,
    ],
  );
  const creditSig = useMemo(
    () => creditBalanceSignature(state),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [state.accounts, state.transactions],
  );

  // Arranque: una reprogramación completa inmediata.
  useEffect(() => {
    pendingScheduleScope.current = 'all';
    flushSchedule();
  }, [flushSchedule]);

  const lastCalendarSig = useRef(calendarSig);
  useEffect(() => {
    if (lastCalendarSig.current === calendarSig) return;
    lastCalendarSig.current = calendarSig;
    queueSchedule('all');
  }, [calendarSig, queueSchedule]);

  const lastCreditSig = useRef(creditSig);
  useEffect(() => {
    if (lastCreditSig.current === creditSig) return;
    lastCreditSig.current = creditSig;
    queueSchedule('credit');
  }, [creditSig, queueSchedule]);

  // ── Flush al pasar a segundo plano / desmontar ───────────────
  useEffect(() => {
    const sub = RNAppState.addEventListener('change', next => {
      if (next === 'background' || next === 'inactive') {
        flushPersist();
        flushWidgets();
        flushSchedule();
      }
    });
    return () => {
      sub.remove();
      flushPersist();
      flushWidgets();
      flushSchedule();
    };
  }, [flushPersist, flushWidgets, flushSchedule]);

  // Auto-sync linked recurring rules for credit card accounts: crea la Regla_Recurrente_Automática_TDC
  // si no existe, y mantiene su amount sincronizado con el saldo de corte vigente
  // (calculateStatementBalance) en lugar de dejarlo congelado al momento de su creación.
  useEffect(() => {
    const actions = syncAutoCreditCardRule(state.accounts, state.recurring, state.transactions);
    for (const action of actions) {
      dispatch(action);
    }
  }, [state.accounts, state.recurring, state.transactions, dayKey]);

  // Reconciliación de balanceHidden: el Control_Ojo de los Widgets alterna balanceHidden
  // directamente en FinanzasWidgetPrefs (nativo, sin abrir la app). Al montar la app y cada
  // vez que vuelve a foreground, se lee ese valor real y se adopta como fuente de verdad,
  // evitando que el balanceHidden desincronizado en memoria de la app revierta el toggle
  // hecho desde un Widget mientras la app no estaba activa.
  useEffect(() => {
    const reconcileBalanceHidden = () => {
      if (!NativeModules.WidgetSyncModule?.getBalanceHidden) return;
      NativeModules.WidgetSyncModule.getBalanceHidden()
        .then((hidden: boolean) => {
          if (hidden !== stateRef.current.balanceHidden) {
            dispatch({ type: 'SET_BALANCE_HIDDEN', hidden });
          }
        })
        .catch(() => {});
    };

    reconcileBalanceHidden();
    const sub = RNAppState.addEventListener('change', nextState => {
      if (nextState === 'active') reconcileBalanceHidden();
    });
    return () => sub.remove();
  }, []);

  // Auto-materialization of recurring rules is disabled because the user requested manual confirmation.

  // ── Recordatorios in-app de recurrentes (próximos 7 días) ────
  // Solo se recalculan al cambiar las reglas/moneda o al volver a foreground (cambio de día),
  // nunca al cambiar `notifications`. Deduplicados por `recurring-<regla>-<fecha>` en alertLog.
  const emitRecurringReminders = useCallback(() => {
    const batch = buildRecurringReminders(stateRef.current);
    if (batch.notifications.length > 0) {
      dispatch({ type: 'ADD_NOTIFICATIONS', notifications: batch.notifications, dedupeKeys: batch.keys });
    }
  }, []);

  useEffect(() => {
    emitRecurringReminders();
  }, [state.recurring, state.currency, emitRecurringReminders]);

  useEffect(() => {
    const sub = RNAppState.addEventListener('change', next => {
      if (next === 'active') emitRecurringReminders();
    });
    return () => sub.remove();
  }, [emitRecurringReminders]);

  // ── Alertas reactivas de presupuesto (80% / 100%) ────────────
  // Compara el estado previo vs el nuevo y evalúa solo las categorías tocadas por el cambio.
  const prevForAlerts = useRef<AppState>(state);
  useEffect(() => {
    const prev = prevForAlerts.current;
    prevForAlerts.current = state;
    if (prev.transactions === state.transactions && prev.budgets === state.budgets) return;
    const batch = evaluateBudgetAlerts(prev, state);
    if (batch.keys.length > 0) {
      dispatch({ type: 'ADD_NOTIFICATIONS', notifications: batch.notifications, dedupeKeys: batch.keys });
    }
  }, [state]);

  const value = useMemo(() => ({ state, dispatch }), [state]);

  return (
    <AppStateContext.Provider value={value}>
      {children}
    </AppStateContext.Provider>
  );
}

export function useAppState() {
  const ctx = useContext(AppStateContext);
  if (!ctx) throw new Error('useAppState must be used inside AppStateProvider');
  return ctx;
}
