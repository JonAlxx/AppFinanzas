import {
  __resetDeepLinksForTests, LinkingLike, routesForDeepLink, startDeepLinkTracking, subscribeDeepLinks,
} from '../navigation/deepLinks';
import { RELOCK_AFTER_MS, shouldRelock } from '../security/lockPolicy';

/** Linking falso: URL inicial configurable y emisión manual de eventos `url`. */
function fakeLinking(initialUrl: string | null) {
  const listeners: ((e: { url: string }) => void)[] = [];
  const linking: LinkingLike & { emit(url: string): void; getInitialURL: jest.Mock } = {
    getInitialURL: jest.fn(() => Promise.resolve(initialUrl)),
    addEventListener: (_type, handler) => {
      listeners.push(handler);
      return { remove: () => listeners.splice(listeners.indexOf(handler), 1) };
    },
    emit: (url: string) => listeners.forEach(l => l({ url })),
  };
  return linking;
}
const flush = () => new Promise(r => setImmediate(r));

beforeEach(() => __resetDeepLinksForTests());

describe('routesForDeepLink', () => {
  it('reconoce add-transaction con o sin query/barra final y rechaza el resto', () => {
    const expected = [{ screen: 'dashboard' }, { screen: 'add-transaction', type: 'EXPENSE' }];
    expect(routesForDeepLink('finanzasapp://add-transaction')).toEqual(expected);
    expect(routesForDeepLink('finanzasapp://add-transaction?source=widget')).toEqual(expected);
    expect(routesForDeepLink('finanzasapp://add-transaction/')).toEqual(expected);
    expect(routesForDeepLink('finanzasapp://otra')).toBeNull();
    expect(routesForDeepLink('https://evil.example/add-transaction')).toBeNull();
    expect(routesForDeepLink(null)).toBeNull();
  });
});

describe('ciclo de vida del deep link', () => {
  it('la URL inicial se entrega una sola vez aunque NavigationProvider se remonte (LockScreen)', async () => {
    const linking = fakeLinking('finanzasapp://add-transaction?source=widget');
    const first = jest.fn();
    startDeepLinkTracking(linking);
    const unsubscribe = subscribeDeepLinks(first);
    await flush();
    expect(first).toHaveBeenCalledTimes(1);

    // Remontaje: se vuelve a llamar start (idempotente) y se suscribe un nuevo manejador.
    unsubscribe();
    const second = jest.fn();
    startDeepLinkTracking(linking);
    subscribeDeepLinks(second);
    await flush();
    expect(second).not.toHaveBeenCalled();
    expect(linking.getInitialURL).toHaveBeenCalledTimes(1);
  });

  it('abrir normalmente (sin URL) no navega', async () => {
    const handler = jest.fn();
    startDeepLinkTracking(fakeLinking(null));
    subscribeDeepLinks(handler);
    await flush();
    expect(handler).not.toHaveBeenCalled();
  });

  it('cada toque de "+ Registrar" con la app en segundo plano sí navega', async () => {
    const linking = fakeLinking(null);
    const handler = jest.fn();
    startDeepLinkTracking(linking);
    subscribeDeepLinks(handler);
    linking.emit('finanzasapp://add-transaction?source=widget');
    linking.emit('finanzasapp://add-transaction?source=widget');
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('un deep link recibido sin pantalla montada (app bloqueada) queda pendiente y se entrega al desbloquear', async () => {
    const linking = fakeLinking(null);
    startDeepLinkTracking(linking);
    linking.emit('finanzasapp://add-transaction');
    const handler = jest.fn();
    subscribeDeepLinks(handler);
    expect(handler).toHaveBeenCalledTimes(1);
    const later = jest.fn();
    subscribeDeepLinks(later);
    expect(later).not.toHaveBeenCalled();
  });
});

describe('shouldRelock (biometría en segundo plano)', () => {
  const t0 = 1_000_000;
  it.each([
    [true, t0, t0 + RELOCK_AFTER_MS, true],
    [true, t0, t0 + RELOCK_AFTER_MS + 5_000, true],
    [true, t0, t0 + RELOCK_AFTER_MS - 1, false],
    [true, null, t0 + 999_999, false], // nunca estuvo en background (solo 'inactive')
    [false, t0, t0 + 999_999, false], // bloqueo desactivado
  ])('lock=%s backgroundAt=%s now=%s → %s', (enabled, at, now, expected) => {
    expect(shouldRelock(enabled as boolean, at as number | null, now as number)).toBe(expected);
  });
});
