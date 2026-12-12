import { dueDatesBetween, nextDueAfter } from '../data/selectors';
import { Recurring } from '../data/types';
import { getPeriodBounds } from '../utils/budget';
import { addDays, diffCalendarDays, localDateKey, startOfDay } from '../utils/dates';
import { createdAtFromId, createId } from '../utils/id';
import { at } from './helpers/factories';

describe('createId', () => {
  afterEach(() => jest.restoreAllMocks());

  it('no colisiona aunque se generen miles en el mismo milisegundo', () => {
    jest.spyOn(Date, 'now').mockReturnValue(1_765_000_000_000);
    const ids = Array.from({ length: 10_000 }, () => createId('tx'));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every(id => id.startsWith('tx-1765000000000-'))).toBe(true);
  });

  it('conserva la fecha de creación legible (presupuestos) y es compatible con ids antiguos', () => {
    jest.spyOn(Date, 'now').mockReturnValue(1_700_000_000_123);
    expect(createdAtFromId(createId('budget'), 'budget')).toBe(1_700_000_000_123);
    expect(createdAtFromId('budget-1600000000000', 'budget')).toBe(1_600_000_000_000);
    expect(createdAtFromId('otro-1', 'budget')).toBeNull();
    // parseInt sobre el formato nuevo (uso histórico en BudgetsScreen) sigue funcionando.
    expect(parseInt(createId('budget').replace('budget-', ''), 10)).toBe(1_700_000_000_123);
  });
});

describe('fechas inmunes a DST (America/New_York)', () => {
  it('la zona de pruebas tiene horario de verano', () => {
    expect(new Date(2026, 0, 15).getTimezoneOffset()).not.toBe(new Date(2026, 6, 15).getTimezoneOffset());
  });

  it('addDays avanza por calendario: el día del cambio dura 23 h / 25 h', () => {
    const mar7 = at(2026, 2, 7, 0, 0);
    const mar8 = addDays(mar7, 1);
    const mar9 = addDays(mar8, 1);
    expect(new Date(mar9).getDate()).toBe(9);
    expect(new Date(mar9).getHours()).toBe(0);
    expect(mar9 - mar8).toBe(23 * 3_600_000);
    const nov1 = at(2026, 10, 1, 0, 0);
    expect(addDays(nov1, 1) - nov1).toBe(25 * 3_600_000);
    expect(diffCalendarDays(mar7, at(2026, 2, 10, 23))).toBe(3);
    expect(startOfDay(at(2026, 10, 1, 23, 30))).toBe(nov1);
  });

  const weeklySunday: Recurring = {
    id: 'r', type: 'EXPENSE', amount: 100, accountId: 'a', frequency: 'weekly',
    dayOfWeek: 0, startDate: at(2026, 0, 1), active: true,
  };

  it.each([
    ['primavera (8 mar)', at(2026, 2, 1, 0, 0), at(2026, 2, 22), [1, 8, 15, 22]],
    ['otoño (1 nov)', at(2026, 9, 25, 0, 0), at(2026, 10, 15), [25, 1, 8, 15]],
  ])('dueDatesBetween en %s: fechas a medianoche, sin duplicados ni saltos', (_n, from, to, days) => {
    const dates = dueDatesBetween(weeklySunday, from, to);
    expect(dates.map(d => new Date(d).getDate())).toEqual(days);
    expect(dates.every(d => new Date(d).getHours() === 0 && new Date(d).getMinutes() === 0)).toBe(true);
    expect(new Set(dates).size).toBe(dates.length);
  });

  it('nextDueAfter tras lastGenerated en el día del cambio', () => {
    const rule = { ...weeklySunday, lastGenerated: at(2026, 10, 1, 0, 0) };
    const next = nextDueAfter(rule, at(2026, 10, 1, 12));
    expect(localDateKey(next as number)).toBe('2026-11-08');
  });

  it('presupuesto por duración (7 días) cruzando DST queda alineado a medianoche', () => {
    const b = getPeriodBounds('custom', at(2026, 2, 16, 12), undefined, undefined, 'duration',
      undefined, undefined, 7, 'days', at(2026, 2, 1, 9));
    expect(localDateKey(b.currentStart)).toBe('2026-03-15');
    expect(localDateKey(b.currentEnd)).toBe('2026-03-22');
    expect(new Date(b.currentStart).getHours()).toBe(0);
    expect(localDateKey(b.prevStart)).toBe('2026-03-08');
  });

  it('localDateKey detecta el cambio de día local', () => {
    expect(localDateKey(at(2026, 5, 30, 23, 59))).toBe('2026-06-30');
    expect(localDateKey(at(2026, 6, 1, 0, 0))).toBe('2026-07-01');
  });
});
