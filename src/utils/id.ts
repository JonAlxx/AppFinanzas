/**
 * Generador único de ids: `<prefix>-<timestamp ms>-<contador base36><aleatorio>`.
 * - El timestamp decimal va primero para que `parseInt(id.replace('<prefix>-', ''))` siga
 *   devolviendo la fecha de creación (BudgetsScreen lo usa para saber si existe periodo previo).
 * - El contador monotónico evita colisiones dentro del mismo milisegundo.
 * - El sufijo aleatorio evita colisiones entre sesiones/dispositivos (importaciones).
 */
let counter = 0;
let lastMs = 0;

export function createId(prefix: string): string {
  const now = Date.now();
  if (now !== lastMs) {
    lastMs = now;
    counter = 0;
  }
  counter += 1;
  const rand = Math.random().toString(36).slice(2, 6).padEnd(4, '0');
  return `${prefix}-${now}-${counter.toString(36)}${rand}`;
}

/** Timestamp de creación codificado en un id de `createId` (o en ids antiguos `<prefix>-<ms>`). */
export function createdAtFromId(id: string, prefix: string): number | null {
  if (!id.startsWith(`${prefix}-`)) return null;
  const n = parseInt(id.slice(prefix.length + 1), 10);
  return Number.isFinite(n) ? n : null;
}
