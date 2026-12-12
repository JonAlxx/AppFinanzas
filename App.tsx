import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, AppState as RNAppState, Keyboard, Linking, StatusBar, StyleSheet, View, LogBox } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import * as SplashScreen from 'expo-splash-screen';

// Ignore the expo-notifications warning about remote push notifications in Expo Go,
// since this app only uses local notifications which are fully supported.
LogBox.ignoreLogs([
  'expo-notifications: Android Push notifications',
  'Remote notifications functionality provided by expo-notifications was removed from Expo Go',
]);
import {
  useFonts,
  PlusJakartaSans_400Regular,
  PlusJakartaSans_500Medium,
  PlusJakartaSans_600SemiBold,
  PlusJakartaSans_700Bold,
  PlusJakartaSans_800ExtraBold,
} from '@expo-google-fonts/plus-jakarta-sans';

import { ThemeProvider } from './src/theme/ThemeContext';
import { THEME } from './src/theme/theme';
import { AppStateProvider, useAppState } from './src/state/AppStateContext';
import { NavigationProvider } from './src/navigation/NavigationContext';
import { AppRouter } from './src/navigation/AppRouter';
import { hasSeenOnboarding, loadState, markOnboardingSeen } from './src/state/persistence';
import { OnboardingScreen } from './src/screens/OnboardingScreen';
import { LockScreen } from './src/screens/LockScreen';
import { AppState } from './src/data/types';
import { Route } from './src/navigation/routes';
import { setCurrency } from './src/data/format';
import { startDeepLinkTracking } from './src/navigation/deepLinks';
import { shouldRelock } from './src/security/lockPolicy';

SplashScreen.preventAutoHideAsync().catch(() => {});

// Captura deep links desde el arranque (incluso si la app inicia bloqueada u en onboarding).
startDeepLinkTracking(Linking);

function ThemedApp({ initialRoute }: { initialRoute: Route }) {
  const { state } = useAppState();
  const t = state.dark ? THEME.dark : THEME.light;

  // Keep formatter in sync with selected currency
  useEffect(() => {
    setCurrency(state.currency || 'MXN');
  }, [state.currency]);

  return (
    <ThemeProvider dark={state.dark}>
      <SafeAreaView style={{ flex: 1, backgroundColor: t.bg }} edges={['top', 'bottom']}>
        <StatusBar barStyle={state.dark ? 'light-content' : 'dark-content'} backgroundColor={t.bg} />
        <NavigationProvider initial={initialRoute}>
          <AppRouter />
        </NavigationProvider>
      </SafeAreaView>
    </ThemeProvider>
  );
}

function ThemedOnboarding({ onComplete }: { onComplete: () => void }) {
  const { state } = useAppState();
  return (
    <ThemeProvider dark={state.dark}>
      <SafeAreaView style={{ flex: 1, backgroundColor: state.dark ? THEME.dark.bg : THEME.light.bg }} edges={['top', 'bottom']}>
        <StatusBar barStyle={state.dark ? 'light-content' : 'dark-content'} />
        <OnboardingScreen onComplete={onComplete} />
      </SafeAreaView>
    </ThemeProvider>
  );
}

function ThemedLock({ onUnlock }: { onUnlock: () => void }) {
  const { state } = useAppState();
  return (
    <ThemeProvider dark={state.dark}>
      <SafeAreaView style={{ flex: 1, backgroundColor: state.dark ? THEME.dark.bg : THEME.light.bg }} edges={['top', 'bottom']}>
        <StatusBar barStyle={state.dark ? 'light-content' : 'dark-content'} />
        <LockScreen onUnlock={onUnlock} />
      </SafeAreaView>
    </ThemeProvider>
  );
}

function AppContent({
  showOnboarding,
  onOnboardingDone,
}: {
  showOnboarding: boolean;
  onOnboardingDone: () => void;
}) {
  const { state } = useAppState();
  // Arranque en frío: bloqueado si el bloqueo está activo. Activarlo dentro de la app NO bloquea
  // de inmediato: `unlocked` ya es true y solo cambia al volver de background (>= 30 s).
  const [unlocked, setUnlocked] = useState(!state.biometricLock);
  const lockEnabledRef = useRef(state.biometricLock);
  lockEnabledRef.current = state.biometricLock;
  const backgroundedAt = useRef<number | null>(null);

  useEffect(() => {
    const sub = RNAppState.addEventListener('change', next => {
      if (next === 'background') {
        // 'inactive' (diálogos del sistema, prompt biométrico) no cuenta.
        backgroundedAt.current = lockEnabledRef.current ? Date.now() : null;
      } else if (next === 'active') {
        const since = backgroundedAt.current;
        backgroundedAt.current = null;
        if (shouldRelock(lockEnabledRef.current, since, Date.now())) {
          Keyboard.dismiss();
          setUnlocked(false);
        }
      }
    });
    return () => sub.remove();
  }, []);

  // Si el usuario desactiva el bloqueo, no debe quedar bloqueado.
  useEffect(() => {
    if (!state.biometricLock) setUnlocked(true);
  }, [state.biometricLock]);

  if (showOnboarding) {
    return <ThemedOnboarding onComplete={onOnboardingDone} />;
  }
  const locked = state.biometricLock && !unlocked;
  // La app permanece montada bajo el bloqueo: se conserva la navegación (y un formulario a medias)
  // y un deep link recibido estando bloqueada se aplica al desbloquear.
  return (
    <View style={{ flex: 1 }}>
      <View
        style={{ flex: 1 }}
        importantForAccessibility={locked ? 'no-hide-descendants' : 'auto'}
        accessibilityElementsHidden={locked}
      >
        <ThemedApp initialRoute={{ screen: 'dashboard' }} />
      </View>
      {locked ? (
        <View style={StyleSheet.absoluteFill}>
          <ThemedLock onUnlock={() => setUnlocked(true)} />
        </View>
      ) : null}
    </View>
  );
}

export default function App() {
  const [fontsLoaded, fontError] = useFonts({
    PlusJakartaSans_400Regular,
    PlusJakartaSans_500Medium,
    PlusJakartaSans_600SemiBold,
    PlusJakartaSans_700Bold,
    PlusJakartaSans_800ExtraBold,
  });

  const [bootstrap, setBootstrap] = useState<{
    ready: boolean;
    persistedState: AppState | null;
    showOnboarding: boolean;
  }>({ ready: false, persistedState: null, showOnboarding: false });

  useEffect(() => {
    Promise.all([loadState(), hasSeenOnboarding()])
      .then(([persisted, seen]) => {
        setBootstrap({ ready: true, persistedState: persisted, showOnboarding: !seen });
      })
      .catch(() => {
        setBootstrap({ ready: true, persistedState: null, showOnboarding: true });
      });
  }, []);

  useEffect(() => {
    if ((fontsLoaded || fontError) && bootstrap.ready) {
      SplashScreen.hideAsync().catch(() => {});
    }
  }, [fontsLoaded, fontError, bootstrap.ready]);

  if ((!fontsLoaded && !fontError) || !bootstrap.ready) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: THEME.light.bg }}>
        <ActivityIndicator size="large" color={THEME.light.indigo} />
      </View>
    );
  }

  return (
    <SafeAreaProvider>
      <AppStateProvider initial={bootstrap.persistedState || undefined}>
        <AppContent
          showOnboarding={bootstrap.showOnboarding}
          onOnboardingDone={() => {
            markOnboardingSeen();
            setBootstrap(b => ({ ...b, showOnboarding: false }));
          }}
        />
      </AppStateProvider>
    </SafeAreaProvider>
  );
}
