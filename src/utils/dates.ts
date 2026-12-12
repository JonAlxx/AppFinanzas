/**
 * Aritmética de calendario local inmune a cambios de horario (DST).
 * Nunca se suman 86 400 000 ms para "avanzar un día": un día local puede durar 23 o 25 horas.
 */

/** 00:00 local del día que contiene `ms`. */
export function startOfDay(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** 00:00 local del día `n` días después (o antes si n < 0) del día que contiene `ms`. */
export function addDays(ms: number, n: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n).getTime();
}

/** Días de calendario entre los días locales de `a` y `b` (b − a). */
export function diffCalendarDays(a: number, b: number): number {
  const da = new Date(a);
  const db = new Date(b);
  const ua = Date.UTC(da.getFullYear(), da.getMonth(), da.getDate());
  const ub = Date.UTC(db.getFullYear(), db.getMonth(), db.getDate());
  return Math.round((ub - ua) / 86_400_000);
}

/** Clave `YYYY-MM-DD` del día local. */
export function localDateKey(ms: number): string {
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}
