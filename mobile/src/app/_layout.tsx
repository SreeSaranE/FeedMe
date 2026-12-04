import React, { useEffect, useMemo } from 'react';
import { View } from 'react-native';
import { DarkTheme, DefaultTheme, Stack, ThemeProvider } from 'expo-router';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import * as SystemUI from 'expo-system-ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useFonts } from '@expo-google-fonts/poppins/useFonts';
import { Poppins_400Regular } from '@expo-google-fonts/poppins/400Regular';
import { Poppins_500Medium } from '@expo-google-fonts/poppins/500Medium';
import { Poppins_600SemiBold } from '@expo-google-fonts/poppins/600SemiBold';
import { Poppins_700Bold } from '@expo-google-fonts/poppins/700Bold';

import { AuthProvider, useAuth } from '../auth/AuthContext';
import { SyncProvider } from '../sync/SyncProvider';
import { useTheme } from '../theme';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      staleTime: 60_000,
    },
  },
});

function RootNavigator() {
  const { colors, scheme } = useTheme();
  const { session, isLoading, onboardingCompleted } = useAuth();

  const [fontsLoaded, fontError] = useFonts({
    Poppins_400Regular,
    Poppins_500Medium,
    Poppins_600SemiBold,
    Poppins_700Bold,
  });

  const navTheme = useMemo(
    () => ({
      ...(scheme === 'dark' ? DarkTheme : DefaultTheme),
      colors: {
        ...(scheme === 'dark' ? DarkTheme.colors : DefaultTheme.colors),
        background: colors.background,
        card: colors.background,
      },
    }),
    [scheme, colors.background]
  );

  useEffect(() => {
    SystemUI.setBackgroundColorAsync(colors.background).catch(() => undefined);
  }, [colors.background]);

  const isReady = (fontsLoaded || fontError !== null) && !isLoading;
  if (!isReady) {
    return <View style={{ flex: 1, backgroundColor: colors.background }} />;
  }

  const isAuthenticated = Boolean(session);

  return (
    <ThemeProvider value={navTheme}>
      <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.background } }}>
        <Stack.Protected
          guard={!isAuthenticated}
          redirectTo={onboardingCompleted ? '/' : '/welcome'}
        >
          <Stack.Screen name="(auth)" />
        </Stack.Protected>
        <Stack.Protected
          guard={isAuthenticated && !onboardingCompleted}
          redirectTo={isAuthenticated ? '/' : '/sign-in'}
        >
          <Stack.Screen name="(onboarding)" />
        </Stack.Protected>
        <Stack.Protected
          guard={isAuthenticated && onboardingCompleted}
          redirectTo={isAuthenticated ? '/welcome' : '/sign-in'}
        >
          <Stack.Screen name="(app)" />
        </Stack.Protected>
      </Stack>
    </ThemeProvider>
  );
}

export default function RootLayout() {
  const { colors } = useTheme();

  return (
    <SafeAreaProvider style={{ backgroundColor: colors.background }}>
      <StatusBar style="auto" />
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <SyncProvider>
            <RootNavigator />
          </SyncProvider>
        </AuthProvider>
      </QueryClientProvider>
    </SafeAreaProvider>
  );
}
