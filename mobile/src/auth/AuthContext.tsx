import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Platform, TurboModuleRegistry } from 'react-native';
import type { Session, User } from '@supabase/supabase-js';
import { useQueryClient } from '@tanstack/react-query';

import { clearLocalDatabase, getSyncMeta, setSyncMeta } from '../db/database';
import { apiClient } from '../sync/apiClient';
import type { UserProfile } from '../types';
import { supabase } from './supabase';

interface NativeGoogleSigninModule {
  configure: (options: { webClientId?: string }) => void;
  hasPlayServices: () => Promise<boolean>;
  signIn: () => Promise<{ data?: { idToken?: string | null } }>;
  signOut: () => Promise<null>;
}

let cachedGoogleSignin: NativeGoogleSigninModule | null | undefined;

function getGoogleSignin(): NativeGoogleSigninModule | null {
  if (cachedGoogleSignin !== undefined) return cachedGoogleSignin;
  if (Platform.OS === 'web' || TurboModuleRegistry.get('RNGoogleSignin') == null) {
    cachedGoogleSignin = null;
    return null;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('@react-native-google-signin/google-signin') as {
      GoogleSignin?: NativeGoogleSigninModule;
    };
    cachedGoogleSignin = mod.GoogleSignin ?? null;
  } catch {
    cachedGoogleSignin = null;
  }
  return cachedGoogleSignin;
}

interface AuthContextValue {
  session: Session | null;
  user: User | null;
  profile: UserProfile | null;
  isLoading: boolean;
  onboardingCompleted: boolean;
  setOnboardingCompleted: (done: boolean) => void;
  refreshProfile: () => Promise<UserProfile | null>;
  signInWithEmail: (email: string, password: string) => Promise<void>;
  signUpWithEmail: (email: string, password: string) => Promise<{ needsEmailConfirm: boolean }>;
  signInWithGoogle: () => Promise<void>;
  signOut: () => Promise<void>;
  deleteAccount: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

let googleConfigured = false;
function ensureGoogleConfigured(): NativeGoogleSigninModule | null {
  const googleSignin = getGoogleSignin();
  if (!googleSignin) return null;
  if (!googleConfigured) {
    const webClientId = process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID;
    if (webClientId) {
      googleSignin.configure({ webClientId });
      googleConfigured = true;
    }
  }
  return googleSignin;
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const queryClient = useQueryClient();
  const prevUserIdRef = useRef<string | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [onboardingCompleted, setOnboardingCompletedState] = useState(false);

  const setOnboardingCompleted = useCallback((done: boolean) => {
    setOnboardingCompletedState(done);
    setSyncMeta('onboarding_completed', done ? 'true' : 'false').catch(() => undefined);
  }, []);

  const refreshProfile = useCallback(async (): Promise<UserProfile | null> => {
    try {
      const next = await apiClient.getMe();
      setProfile(next);
      setOnboardingCompleted(next.onboarding_completed);
      return next;
    } catch {
      // Offline or waking up: keep cached onboarding state without locking user out
      return null;
    }
  }, [setOnboardingCompleted]);

  useEffect(() => {
    ensureGoogleConfigured();

    let mounted = true;
    supabase.auth
      .getSession()
      .then(async ({ data }) => {
        if (!mounted) return;
        setSession(data.session);
        if (data.session) {
          // Hydrate cached onboarding status immediately so offline returning users stay in (app)
          const cachedOnboarding = await getSyncMeta('onboarding_completed').catch(() => null);
          if (mounted && cachedOnboarding === 'true') {
            setOnboardingCompletedState(true);
          }
          await refreshProfile();
        }
        if (mounted) setIsLoading(false);
      })
      .catch(() => {
        if (mounted) setIsLoading(false);
      });

    const { data: listener } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      const nextUserId = nextSession?.user?.id ?? null;
      if (prevUserIdRef.current !== null && prevUserIdRef.current !== nextUserId) {
        queryClient.clear();
      }
      prevUserIdRef.current = nextUserId;

      setSession(nextSession);
      if (!nextSession) {
        setProfile(null);
        setOnboardingCompletedState(false);
        queryClient.clear();
      } else {
        refreshProfile().catch(() => undefined);
      }
    });

    const appStateSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        supabase.auth.startAutoRefresh();
      } else {
        supabase.auth.stopAutoRefresh();
      }
    });

    return () => {
      mounted = false;
      listener.subscription.unsubscribe();
      appStateSub.remove();
    };
  }, [refreshProfile, queryClient]);

  const signInWithEmail = useCallback(async (email: string, password: string) => {
    const { error } = await supabase.auth.signInWithPassword({
      email: email.trim(),
      password,
    });
    if (error) throw new Error(error.message);
  }, []);

  const signUpWithEmail = useCallback(async (email: string, password: string) => {
    const { data, error } = await supabase.auth.signUp({
      email: email.trim(),
      password,
    });
    if (error) throw new Error(error.message);
    return { needsEmailConfirm: !data.session };
  }, []);

  const signInWithGoogle = useCallback(async () => {
    if (Platform.OS === 'web') {
      throw new Error('Native Google Sign-In is only available on iOS and Android builds.');
    }
    const googleSignin = ensureGoogleConfigured();
    if (!googleSignin) {
      throw new Error(
        'Native Google Sign-In requires a Development or EAS build (not Expo Go). Use Email sign-in in Expo Go.'
      );
    }
    if (!googleConfigured) {
      throw new Error(
        'Google Sign-In is not configured (missing EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID).'
      );
    }

    await googleSignin.hasPlayServices();
    const response = await googleSignin.signIn();
    const idToken = response.data?.idToken;
    if (!idToken) {
      throw new Error('Google Sign-In did not return an ID token.');
    }

    const { error } = await supabase.auth.signInWithIdToken({
      provider: 'google',
      token: idToken,
    });
    if (error) throw new Error(error.message);
  }, []);

  const signOut = useCallback(async () => {
    try {
      const googleSignin = getGoogleSignin();
      if (googleSignin && googleConfigured) {
        await googleSignin.signOut();
      }
    } catch {
      // Ignore Google SDK sign-out errors if user signed in via email
    }
    const { error } = await supabase.auth.signOut();
    if (error) throw new Error(error.message);
    await clearLocalDatabase().catch(() => undefined);
    queryClient.clear();
    prevUserIdRef.current = null;
    setProfile(null);
    setOnboardingCompletedState(false);
  }, [queryClient]);

  const deleteAccount = useCallback(async () => {
    await apiClient.deleteMe();
    await signOut();
  }, [signOut]);

  const value = useMemo<AuthContextValue>(
    () => ({
      session,
      user: session?.user ?? null,
      profile,
      isLoading,
      onboardingCompleted,
      setOnboardingCompleted,
      refreshProfile,
      signInWithEmail,
      signUpWithEmail,
      signInWithGoogle,
      signOut,
      deleteAccount,
    }),
    [
      session,
      profile,
      isLoading,
      onboardingCompleted,
      setOnboardingCompleted,
      refreshProfile,
      signInWithEmail,
      signUpWithEmail,
      signInWithGoogle,
      signOut,
      deleteAccount,
    ]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
