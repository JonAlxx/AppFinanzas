import { Account, AppNotification, AppState, Budget, Category, Recurring, SavingsGoal, Transaction, UserProfile } from '../data/types';
import { SEED_ACCOUNTS, SEED_BUDGETS, SEED_GOALS, SEED_NOTIFICATIONS, SEED_TRANSACTIONS } from '../data/seed';
import { capNotifications, mergeAlertLog } from './inAppAlerts';
import { migrateLegacyDebtPairs } from '../data/cashflow';
import { applyGoalEffect, migrateLegacyGoalWithdrawals } from '../data/goals';
import { planAccountDeletion } from './accountDeletion';

function addTransaction(state: AppState, tx: Transaction): AppState {
  if (state.transactions.some(t => t.id === tx.id)) {
    return state;
  }
  return {
    ...state,
    transactions: [tx, ...state.transactions],
    goals: applyGoalEffect(state.goals, tx, 1),
  };
}

const legacyStamp = (id: string, prefix: string): number | null => {
  if (!id.startsWith(prefix)) return null;
  const n = Number(id.slice(prefix.length));
  return Number.isFinite(n) ? n : null;
};

/**
 * Contraparte de un pago de TDC antiguo sin `transferPairId` (ids `t-exp-X` ↔ `t-inc-X` o `t-inc-X+1`).
 * Solo se acepta si ambos son `cat-debt` y tienen el mismo monto.
 */
function legacyPartnerIds(tx: Transaction, txs: Transaction[]): string[] {
  const exp = legacyStamp(tx.id, 't-exp-');
  const inc = legacyStamp(tx.id, 't-inc-');
  const candidates = exp !== null
    ? [`t-inc-${exp}`, `t-inc-${exp + 1}`]
    : inc !== null
      ? [`t-exp-${inc}`, `t-exp-${inc - 1}`]
      : [];
  for (const id of candidates) {
    const other = txs.find(t => t.id === id);
    if (other && !other.transferPairId && other.amount === tx.amount
      && other.categoryId === 'cat-debt' && tx.categoryId === 'cat-debt') {
      return [other.id];
    }
  }
  return [];
}

export type Action =
  | { type: 'ADD_TX'; tx: Transaction }
  /** Alta atómica de varios movimientos (p. ej. ambos lados de un pago de TDC). */
  | { type: 'ADD_TXS'; txs: Transaction[] }
  | { type: 'UPDATE_TX'; tx: Transaction }
  | { type: 'DELETE_TX'; id: string }
  | { type: 'ADD_ACC'; acc: Account }
  | { type: 'UPDATE_ACC'; acc: Account }
  | { type: 'DELETE_ACC'; id: string }
  | { type: 'ADD_RECURRING'; rule: Recurring }
  | { type: 'UPDATE_RECURRING'; rule: Recurring }
  | { type: 'DELETE_RECURRING'; id: string }
  | { type: 'TOGGLE_RECURRING_ACTIVE'; id: string }
  | { type: 'ADD_BUDGET'; budget: Budget }
  | { type: 'UPDATE_BUDGET'; budget: Budget }
  | { type: 'DELETE_BUDGET'; id: string }
  | { type: 'APPLY_MATERIALIZATION'; newTxs: Transaction[]; updatedRules: Recurring[] }
  | { type: 'ADD_GOAL'; goal: SavingsGoal }
  | { type: 'UPDATE_GOAL'; goal: SavingsGoal }
  | { type: 'DELETE_GOAL'; id: string }
  | { type: 'ADD_CATEGORY'; cat: Category }
  | { type: 'UPDATE_CATEGORY'; cat: Category }
  | { type: 'DELETE_CATEGORY'; id: string }
  | { type: 'SET_CURRENCY'; currency: string }
  | { type: 'SET_BIOMETRIC_LOCK'; enabled: boolean }
  | { type: 'TOGGLE_THEME' }
  | { type: 'SET_THEME'; dark: boolean }
  | { type: 'TOGGLE_HIDE' }
  | { type: 'SET_BALANCE_HIDDEN'; hidden: boolean }
  | { type: 'TOGGLE_CARD_VISIBILITY'; cardType: string }
  | { type: 'MARK_ALL_READ' }
  | { type: 'UPDATE_PROFILE'; profile: UserProfile }
  | { type: 'SET_CARD_ORDER'; order: string[] }
  | { type: 'ADD_NOTIFICATIONS'; notifications: AppNotification[]; dedupeKeys?: string[] }
  | { type: 'IMPORT_STATE'; state: AppState }
  | { type: 'TOGGLE_PUSH_NOTIFICATIONS' }
  | { type: 'UPDATE_NOTIFICATION_SETTINGS'; daysBefore: number; hour: number; minute: number; hour2: number; minute2: number; frequency: 'once' | 'twice' | string }
  | { type: 'ADD_CUSTOM_BRAND'; brand: { id: string; name: string; color: string } }
  | { type: 'UPDATE_CUSTOM_BRAND'; brand: { id: string; name: string; color: string } }
  | { type: 'DELETE_CUSTOM_BRAND'; id: string }
  | { type: 'RESET' };

export function initialState(dark = false): AppState {
  return {
    accounts: SEED_ACCOUNTS,
    transactions: SEED_TRANSACTIONS,
    budgets: SEED_BUDGETS,
    goals: SEED_GOALS,
    notifications: SEED_NOTIFICATIONS,
    recurring: [],
    customCategories: [],
    currency: 'MXN',
    biometricLock: false,
    dark,
    balanceHidden: false,
    profile: {
      name: 'Tu Perfil',
      email: 'Finanzas Personales',
      phone: '',
    },
    cardOrder: ['debit', 'cash', 'credit'],
    hiddenCards: [],
    pushNotificationsEnabled: true,
    notificationDaysBefore: 3,
    notificationHour: 9,
    notificationMinute: 0,
    notificationHour2: 21,
    notificationMinute2: 0,
    notificationFrequency: 'twice',
    customBrands: [],
    alertLog: {},
  };
}

export function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case 'ADD_TX':
      return addTransaction(state, action.tx);
    case 'ADD_TXS':
      return action.txs.reduce(addTransaction, state);
    case 'UPDATE_TX': {
      const oldTx = state.transactions.find(t => t.id === action.tx.id);
      if (!oldTx) return state;

      // En pares (pago de TDC) las cuentas, el tipo y el vínculo no se pueden cambiar desde una edición simple.
      const pairId = oldTx.transferPairId;
      const next: Transaction = pairId
        ? {
            ...action.tx,
            type: oldTx.type,
            accountId: oldTx.accountId,
            destinationAccountId: oldTx.destinationAccountId ?? null,
            transferPairId: pairId,
          }
        : action.tx;

      // Efecto simétrico sobre metas: revertir el anterior y aplicar el nuevo.
      const goals = applyGoalEffect(applyGoalEffect(state.goals, oldTx, -1), next, 1);

      // Sincronizar el otro lado del par: monto, desfase de fecha y nota.
      const dateDelta = next.date - oldTx.date;
      const amountChanged = oldTx.amount !== next.amount;
      const noteChanged = (oldTx.note ?? null) !== (next.note ?? null);
      return {
        ...state,
        transactions: state.transactions.map(t => {
          if (t.id === next.id) return next;
          if (pairId && t.transferPairId === pairId && (amountChanged || dateDelta !== 0 || noteChanged)) {
            return {
              ...t,
              amount: next.amount,
              date: t.date + dateDelta,
              ...(noteChanged ? { note: next.note } : {}),
            };
          }
          return t;
        }),
        goals,
      };
    }
    case 'DELETE_TX': {
      const oldTx = state.transactions.find(t => t.id === action.id);
      if (!oldTx) return state;

      const idsToDelete = new Set<string>([action.id]);
      if (oldTx.transferPairId) {
        for (const t of state.transactions) {
          if (t.transferPairId === oldTx.transferPairId) {
            idsToDelete.add(t.id);
          }
        }
      } else {
        // Fallback para pares antiguos sin transferPairId (t-exp-X ↔ t-inc-X | t-inc-X+1).
        for (const id of legacyPartnerIds(oldTx, state.transactions)) idsToDelete.add(id);
      }

      // Revertir abonos y retiros de metas de todos los movimientos eliminados.
      let newGoals = state.goals;
      for (const t of state.transactions) {
        if (idsToDelete.has(t.id)) newGoals = applyGoalEffect(newGoals, t, -1);
      }

      // Revert early settlement if deleted transaction was the trigger
      const updatedTxs = state.transactions
        .filter(t => !idsToDelete.has(t.id))
        .map(t => {
          if (t.settledByTxId && idsToDelete.has(t.settledByTxId)) {
            const { isEarlySettled, settledByTxId, ...rest } = t;
            return rest as Transaction;
          }
          return t;
        });

      // Rollback recurring payment state if the deleted transaction was materialized from a rule
      let updatedRecurring = state.recurring;
      if (action.id.startsWith('tx-rec-')) {
        const rule = state.recurring.find(r => action.id.startsWith(`tx-rec-${r.id}-`));
        if (rule) {
          const remainingTxs = updatedTxs.filter(
            t => t.id.startsWith(`tx-rec-${rule.id}-`)
          );
          const maxDate = remainingTxs.length > 0 ? Math.max(...remainingTxs.map(t => t.date)) : null;
          updatedRecurring = state.recurring.map(r =>
            r.id === rule.id
              ? { ...r, lastGenerated: maxDate, active: r.frequency === 'once' ? true : r.active }
              : r
          );
        }
      }

      return {
        ...state,
        transactions: updatedTxs,
        goals: newGoals,
        recurring: updatedRecurring,
      };
    }
    case 'ADD_ACC':
      return { ...state, accounts: [...state.accounts, action.acc] };
    case 'UPDATE_ACC':
      return { ...state, accounts: state.accounts.map(a => a.id === action.acc.id ? action.acc : a) };
    case 'DELETE_ACC': {
      // Borrado seguro: no altera saldos de cuentas supervivientes (ver accountDeletion.ts).
      const plan = planAccountDeletion(state, action.id);
      return {
        ...state,
        accounts: state.accounts.filter(a => a.id !== action.id),
        transactions: plan.transactions,
        recurring: plan.recurring,
        goals: plan.goals,
      };
    }
    case 'ADD_RECURRING':
      return { ...state, recurring: [...state.recurring, action.rule] };
    case 'UPDATE_RECURRING':
      return { ...state, recurring: state.recurring.map(r => r.id === action.rule.id ? action.rule : r) };
    case 'DELETE_RECURRING': {
      const rule = state.recurring.find(r => r.id === action.id);
      const ccId = rule?.autoCreditCardId;
      return {
        ...state,
        recurring: state.recurring.filter(r => r.id !== action.id),
        // Borrar la regla automática de una TDC apaga su recordatorio para que no se recree.
        accounts: ccId
          ? state.accounts.map(a => (a.id === ccId ? { ...a, autoPayReminder: false } : a))
          : state.accounts,
      };
    }
    case 'TOGGLE_RECURRING_ACTIVE':
      return { ...state, recurring: state.recurring.map(r => r.id === action.id ? { ...r, active: !r.active } : r) };
    case 'ADD_GOAL':
      return { ...state, goals: [...state.goals, action.goal] };
    case 'UPDATE_GOAL':
      return { ...state, goals: state.goals.map(g => g.id === action.goal.id ? action.goal : g) };
    case 'DELETE_GOAL':
      return { ...state, goals: state.goals.filter(g => g.id !== action.id) };
    case 'ADD_BUDGET':
      return { ...state, budgets: [...state.budgets, action.budget] };
    case 'UPDATE_BUDGET':
      return { ...state, budgets: state.budgets.map(b => b.id === action.budget.id ? action.budget : b) };
    case 'DELETE_BUDGET':
      return { ...state, budgets: state.budgets.filter(b => b.id !== action.id) };
    case 'APPLY_MATERIALIZATION': {
      const uniqueNewTxs = action.newTxs.filter(
        newTx => !state.transactions.some(existingTx => existingTx.id === newTx.id)
      );
      const txIds = action.newTxs.map(tx => tx.id);
      const updatedNotifications = state.notifications.map(n => {
        const expectedTxId = n.id.replace('recurring-', 'tx-rec-');
        if (txIds.includes(expectedTxId)) {
          return { ...n, read: true };
        }
        return n;
      });
      return {
        ...state,
        transactions: [...uniqueNewTxs, ...state.transactions],
        recurring: action.updatedRules,
        notifications: updatedNotifications,
      };
    }
    case 'ADD_CATEGORY':
      return { ...state, customCategories: [...state.customCategories, action.cat] };
    case 'UPDATE_CATEGORY':
      return { ...state, customCategories: state.customCategories.map(c => c.id === action.cat.id ? action.cat : c) };
    case 'DELETE_CATEGORY':
      return { ...state, customCategories: state.customCategories.filter(c => c.id !== action.id) };
    case 'SET_CURRENCY':
      return { ...state, currency: action.currency };
    case 'SET_BIOMETRIC_LOCK':
      return { ...state, biometricLock: action.enabled };
    case 'TOGGLE_THEME':
      return { ...state, dark: !state.dark };
    case 'SET_THEME':
      return { ...state, dark: action.dark };
    case 'TOGGLE_HIDE':
      return { ...state, balanceHidden: !state.balanceHidden };
    case 'SET_BALANCE_HIDDEN':
      return { ...state, balanceHidden: action.hidden };
    case 'TOGGLE_CARD_VISIBILITY': {
      const hiddenCards = state.hiddenCards || [];
      const updated = hiddenCards.includes(action.cardType)
        ? hiddenCards.filter(c => c !== action.cardType)
        : [...hiddenCards, action.cardType];
      return { ...state, hiddenCards: updated };
    }
    case 'MARK_ALL_READ':
      return { ...state, notifications: state.notifications.map(n => ({ ...n, read: true })) };
    case 'UPDATE_PROFILE':
      return { ...state, profile: action.profile };
    case 'SET_CARD_ORDER':
      return { ...state, cardOrder: action.order };
    case 'ADD_NOTIFICATIONS': {
      const filtered = action.notifications.filter(
        newN => !state.notifications.some(existingN => existingN.id === newN.id)
      );
      const keys = [...(action.dedupeKeys ?? []), ...filtered.map(n => n.id)];
      const newKeys = keys.filter(k => !state.alertLog?.[k]);
      if (filtered.length === 0 && newKeys.length === 0) return state;
      return {
        ...state,
        notifications: filtered.length > 0
          ? capNotifications([...filtered, ...state.notifications])
          : state.notifications,
        alertLog: newKeys.length > 0 ? mergeAlertLog(state.alertLog, newKeys) : state.alertLog,
      };
    }
    case 'IMPORT_STATE': {
      const importedAccounts = Array.isArray(action.state.accounts) ? action.state.accounts : [];
      const importedTxs = Array.isArray(action.state.transactions) ? action.state.transactions : [];
      return {
        ...action.state,
        accounts: importedAccounts,
        transactions: migrateLegacyGoalWithdrawals(
          Array.isArray(action.state.goals) ? action.state.goals : [],
          migrateLegacyDebtPairs(importedAccounts, importedTxs),
        ),
        recurring: action.state.recurring ?? [],
        customCategories: action.state.customCategories ?? [],
        currency: action.state.currency ?? 'MXN',
        biometricLock: action.state.biometricLock ?? false,
        dark: action.state.dark ?? state.dark,
        balanceHidden: action.state.balanceHidden ?? false,
        profile: action.state.profile ?? state.profile,
        cardOrder: action.state.cardOrder ?? ['debit', 'cash', 'credit'],
        hiddenCards: action.state.hiddenCards ?? [],
        pushNotificationsEnabled: action.state.pushNotificationsEnabled ?? true,
        notificationDaysBefore: action.state.notificationDaysBefore ?? 3,
        notificationHour: action.state.notificationHour ?? 9,
        notificationMinute: action.state.notificationMinute ?? 0,
        notificationHour2: action.state.notificationHour2 ?? 21,
        notificationMinute2: action.state.notificationMinute2 ?? 0,
        notificationFrequency: action.state.notificationFrequency ?? 'twice',
        customBrands: action.state.customBrands ?? [],
        notifications: capNotifications(Array.isArray(action.state.notifications) ? action.state.notifications : []),
        alertLog: action.state.alertLog ?? {},
      };
    }
    case 'TOGGLE_PUSH_NOTIFICATIONS':
      return { ...state, pushNotificationsEnabled: !(state.pushNotificationsEnabled ?? true) };
    case 'UPDATE_NOTIFICATION_SETTINGS':
      return {
        ...state,
        notificationDaysBefore: action.daysBefore,
        notificationHour: action.hour,
        notificationMinute: action.minute,
        notificationHour2: action.hour2,
        notificationMinute2: action.minute2,
        notificationFrequency: action.frequency,
      };
    case 'ADD_CUSTOM_BRAND':
      return {
        ...state,
        customBrands: [...(state.customBrands || []), action.brand],
      };
    case 'UPDATE_CUSTOM_BRAND':
      return {
        ...state,
        customBrands: (state.customBrands || []).map(b => b.id === action.brand.id ? action.brand : b),
      };
    case 'DELETE_CUSTOM_BRAND':
      return {
        ...state,
        customBrands: (state.customBrands || []).filter(b => b.id !== action.id),
      };
    case 'RESET':
      return initialState(state.dark);
    default:
      return state;
  }
}
