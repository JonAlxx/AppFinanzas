import type { Route } from './routes';

/**
 * Ciclo de vida de deep links `finanzasapp://...` a nivel de proceso JS.
 *
 * - `getInitialURL()` se consulta UNA sola vez por proceso: si `NavigationProvider` se desmonta y
 *   vuelve a montar (p. ej. al pasar por LockScreen) no se re-dispara el deep link del arranque.
 * - Los eventos `url` (widget tocado con la app en segundo plano) siempre se procesan.
 * - Si llega un deep link sin pantalla montada que lo atienda (app bloqueada), queda pendiente
 *   y se entrega al primer suscriptor.
 *
 * No importa react-native: `Linking` se inyecta para poder probarlo con Jest.
 */

export interface LinkingLike {
  getInitialURL(): Promise<string | null>;
  addEventListener(type: 'url', handler: (event: { url: string }) => void): { remove(): void };
}

type DeepLinkHandler = (routes: Route[]) => void;

const SCHEME = 'finanzasapp://';

/** Rutas a apilar para un deep link de la app, o null si no es reconocido. */
export function routesForDeepLink(url: string | null | undefined): Route[] | null {
  if (!url || !url.startsWith(SCHEME)) return null;
  const path = url.slice(SCHEME.length).split(/[?#]/)[0].replace(/\/+$/, '');
  switch (path) {
    case 'add-transaction':
      return [{ screen: 'dashboard' }, { screen: 'add-transaction', type: 'EXPENSE' }];
    default:
      return null;
  }
}

let started = false;
let initialUrlConsumed = false;
let pending: Route[] | null = null;
const handlers = new Set<DeepLinkHandler>();

function deliver(url: string | null) {
  const routes = routesForDeepLink(url);
  if (!routes) return;
  if (handlers.size === 0) {
    pending = routes;
    return;
  }
  for (const h of handlers) h(routes);
}

/** Idempotente: registra el listener de `url` y consume la URL inicial una sola vez por proceso. */
export function startDeepLinkTracking(linking: LinkingLike): void {
  if (started) return;
  started = true;
  linking.addEventListener('url', e => deliver(e.url));
  if (!initialUrlConsumed) {
    initialUrlConsumed = true;
    linking.getInitialURL().then(deliver).catch(() => {});
  }
}

/** Suscribe un manejador; recibe de inmediato un deep link pendiente si lo hay. */
export function subscribeDeepLinks(handler: DeepLinkHandler): () => void {
  handlers.add(handler);
  if (pending) {
    const routes = pending;
    pending = null;
    handler(routes);
  }
  return () => {
    handlers.delete(handler);
  };
}

/** Solo para pruebas. */
export function __resetDeepLinksForTests(): void {
  started = false;
  initialUrlConsumed = false;
  pending = null;
  handlers.clear();
}
