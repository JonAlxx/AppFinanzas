/** Tiempo mínimo en segundo plano para volver a exigir biometría. */
export const RELOCK_AFTER_MS = 30_000;

/**
 * ¿Hay que bloquear al volver a primer plano?
 * Solo si el bloqueo está activo, la app estuvo en 'background' (no basta 'inactive')
 * y pasó al menos `RELOCK_AFTER_MS`.
 */
export function shouldRelock(
  lockEnabled: boolean,
  backgroundedAt: number | null,
  now: number,
  thresholdMs = RELOCK_AFTER_MS,
): boolean {
  if (!lockEnabled || backgroundedAt === null) return false;
  return now - backgroundedAt >= thresholdMs;
}
