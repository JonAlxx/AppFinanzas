/**
 * Consumidores con dependencias nativas: widgets (NativeModules) y plan de notificaciones (expo-notifications).
 * Se mockean los módulos nativos; solo se valida la lógica contable que reciben.
 */
const updateFullWidgetDataWithLists = jest.fn();

jest.mock('react-native', () => ({
  Platform: { OS: 'android' },
  NativeModules: { WidgetSyncModule: { updateFullWidgetDataWithLists } },
}));
jest.mock('expo-notifications', () => ({
  setNotificationHandler: jest.fn(),
  SchedulableTriggerInputTypes: { DATE: 'date', TIME_INTERVAL: 'timeInterval' },
  AndroidImportance: { HIGH: 6 },
  setNotificationChannelAsync: jest.fn(() => Promise.resolve(null)),
  deleteNotificationChannelAsync: jest.fn(() => Promise.resolve()),
  getPermissionsAsync: jest.fn(() => Promise.resolve({ granted: true, canAskAgain: true })),
  requestPermissionsAsync: jest.fn(() => Promise.resolve({ granted: true })),
}));

import * as Notifications from 'expo-notifications';
import { updateWidgetData } from '../utils/widgetSync';
import { buildCreditCardPlan, ensureNotificationPermissions, LEGACY_CHANNEL_ID, NOTIFICATION_CHANNEL_ID } from '../utils/notifications';
import { at, card, cardPayment, debit, expense, legacyCardPayment, stateWith } from './helpers/factories';

const NOW = at(2026, 5, 15, 12);
const money = (cents: number) => `$${(cents / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  updateFullWidgetDataWithLists.mockClear();
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('widgetSync: sin doble conteo de pagos de TDC', () => {
  it.each([
    ['moderno', cardPayment],
    ['antiguo', legacyCardPayment],
  ])('pago %s: gastos de hoy, semana y por categoría solo cuentan la compra', (_n, makePair) => {
    const deb = debit({ initial: 1_000_000 });
    const cc = card();
    const purchase = expense(cc.id, 30_000, NOW - 60 * 60_000);
    const pair = makePair(deb.id, cc.id, 30_000, NOW - 30 * 60_000);
    updateWidgetData(stateWith({ accounts: [deb, cc], transactions: [purchase, ...pair] }));

    const args = updateFullWidgetDataWithLists.mock.calls[0];
    // (theme, hidden, available, variation, cutoff, today, weekly, ..., categoryTotal en índice 18)
    expect(args[5]).toBe(money(30_000));
    expect(args[6]).toBe(money(30_000));
    expect(args[18]).toBe(money(30_000));
    // Saldo disponible sí refleja el pago (débito 1,000,000 − 30,000).
    expect(args[2]).toBe(money(970_000));
    // "Movimientos recientes": compra + 1 sola fila del pago (índice 30 = recentTxsJson).
    const recent = JSON.parse(args[30]) as { title: string }[];
    expect(recent).toHaveLength(2);
    expect(args[26]).not.toBe('Abono por pago recibido');
  });
});

describe('canal legacy de Android', () => {
  it('crea el canal nuevo y elimina el canal "default" una sola vez', async () => {
    jest.useRealTimers();
    await ensureNotificationPermissions();
    await ensureNotificationPermissions();
    expect(Notifications.setNotificationChannelAsync).toHaveBeenCalledTimes(1);
    expect((Notifications.setNotificationChannelAsync as jest.Mock).mock.calls[0][0]).toBe(NOTIFICATION_CHANNEL_ID);
    expect(Notifications.deleteNotificationChannelAsync).toHaveBeenCalledTimes(1);
    expect(Notifications.deleteNotificationChannelAsync).toHaveBeenCalledWith(LEGACY_CHANNEL_ID);
  });
});

describe('notificaciones de TDC', () => {
  const settings = { enabled: true, daysBefore: 3, hour: 9, minute: 0, hour2: 21, minute2: 0, frequency: 'twice' };

  it('usa el pago para no generar intereses y la fecha límite real (día 31 → 30 de junio)', () => {
    const cc = card({ statementDay: 10, paymentDay: 31 });
    const txs = [
      expense(cc.id, 40_000, at(2026, 5, 5)),
      expense(cc.id, 90_000, at(2026, 5, 6), { msiMonths: 3 }),
      expense(cc.id, 5_000, at(2026, 5, 12)), // posterior al corte: no exigible
    ];
    const plan = buildCreditCardPlan({ recurring: [], accounts: [cc], transactions: txs, settings }, NOW);
    expect(plan.length).toBeGreaterThan(0);
    // $400 contado + $300 (1ª cuota MSI) = $700; ni la compra posterior al corte ni el capital MSI futuro.
    expect(plan.every(p => p.body.includes('$700.00'))).toBe(true);
    const due = new Date(plan[0].data.paymentDate as number);
    expect([due.getMonth(), due.getDate()]).toEqual([5, 30]);
    expect(plan.every(p => p.date > NOW + 10_000)).toBe(true);
  });

  it('sin saldo exigible no programa nada', () => {
    const cc = card({ statementDay: 10, paymentDay: 30 });
    const plan = buildCreditCardPlan({ recurring: [], accounts: [cc], transactions: [expense(cc.id, 5_000, at(2026, 5, 12))], settings }, NOW);
    expect(plan).toEqual([]);
  });
});
