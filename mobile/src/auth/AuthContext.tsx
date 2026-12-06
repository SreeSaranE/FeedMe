import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Platform, TurboModuleRegistry } from 'react-native';
import type { Session, User } from '@supabase/supabase-js';
import { useQueryClient } from '@tanstack/react-query';

import { clearLocalDatabase, getSyncMeta, setSyncMeta } from '../db/database';
import { apiClient, setUnauthorizedHandler } from '../sync/apiClient';
import type { UserProfile } from '../types';
import { supabase } from './supabase';

interface NativeGoogleSigninModule {
  configure: (options: { webClientId?: string; iosClientId?: string }) => void;
  hasPlayServices: () => Promise<boolean>;
  signIn: () => Promise<{ type?: string; data?: { idToken?: string | null } | null }>;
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
    const iosClientId = process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID;
    if (webClientId || iosClientId) {
      googleSignin.configure({
        ...(webClientId ? { webClientId } : {}),
        ...(iosClientId ? { iosClientId } : {}),
      });
      googleConfigured = true;
    }
  }
  return googleSignin;
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const queryClient = useQueryClient();
  const prevUserIdRef = useRef<string | null>(null);
  const authEventSeqRef = useRef(0);
  const ensureDbPromiseRef = useRef<Promise<void> | null>(null);
  const refreshProfilePromiseRef = useRef<Promise<UserProfile | null> | null>(null);
  const unauthSignOutInFlightRef = useRef(false);
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [onboardingCompleted, setOnboardingCompletedState] = useState(false);

  const setOnboardingCompleted = useCallback((done: boolean) => {
    setOnboardingCompletedState(done);
    setSyncMeta('onboarding_completed', done ? 'true' : 'false').catch(() => undefined);
  }, []);

  const ensureLocalDbForUser = useCallback(
    async (userId: string) => {
      const work = (async () => {
        const lastUserId = await getSyncMeta('last_user_id').catch(() => null);
        if (lastUserId && lastUserId !== userId) {
          await clearLocalDatabase().catch(() => undefined);
          queryClient.clear();
        }
        await setSyncMeta('last_user_id', userId).catch(() => undefined);
      })();
      ensureDbPromiseRef.current = work;
      try {
        await work;
      } finally {
        if (ensureDbPromiseRef.current === work) {
          ensureDbPromiseRef.current = null;
        }
      }
    },
    [queryClient]
  );

  const refreshProfile = useCallback(async (): Promise<UserProfile | null> => {
    if (refreshProfilePromiseRef.current) {
      return refreshProfilePromiseRef.current;
    }
    const expectedSeq = authEventSeqRef.current;
    const expectedUserId = prevUserIdRef.current;
    let promise: Promise<UserProfile | null> | null = null;
    promise = (async () => {
      try {
        if (ensureDbPromiseRef.current) {
          await ensureDbPromiseRef.current;
        }
        if (
          authEventSeqRef.current !== expectedSeq ||
          (expectedUserId !== null && prevUserIdRef.current !== expectedUserId)
        ) {
          return null;
        }
        const next = await apiClient.getMe();
        if (
          authEventSeqRef.current !== expectedSeq ||
          (expectedUserId !== null && prevUserIdRef.current !== expectedUserId) ||
          (expectedUserId !== null && next.id && next.id !== expectedUserId)
        ) {
          return null;
        }
        setProfile(next);
        setOnboardingCompleted(next.onboarding_completed);
        setSyncMeta('auto_sync_on_start', next.auto_sync_on_start ? 'true' : 'false').catch(
          () => undefined
        );
        return next;
      } catch {
        // Offline or waking up: keep cached onboarding state without locking user out
        return null;
      } finally {
        if (refreshProfilePromiseRef.current === promise) {
          refreshProfilePromiseRef.current = null;
        }
      }
    })();
    refreshProfilePromiseRef.current = promise;
    return promise;
  }, [setOnboardingCompleted]);

  useEffect(() => {
    ensureGoogleConfigured();

    let mounted = true;
    supabase.auth
      .getSession()
      .then(async ({ data }) => {
        if (!mounted) return;
        const seq = authEventSeqRef.current;
        const initialUserId = data.session?.user?.id ?? null;
        prevUserIdRef.current = initialUserId;
        if (data.session && initialUserId) {
          // Ensure local SQLite is isolated for this user BEFORE exposing session to SyncProvider
          await ensureLocalDbForUser(initialUserId);
          if (!mounted || seq !== authEventSeqRef.current) return;
          setSession(data.session);
          // Hydrate cached onboarding status immediately so offline returning users enter (app) without waiting on getMe()
          const cachedOnboarding = await getSyncMeta('onboarding_completed').catch(() => null);
          if (!mounted || seq !== authEventSeqRef.current) return;
          if (cachedOnboarding === 'true') {
            setOnboardingCompletedState(true);
            setIsLoading(false);
            void refreshProfile();
            return;
          }
          await refreshProfile();
        } else {
          setSession(data.session);
        }
        if (mounted && seq === authEventSeqRef.current) setIsLoading(false);
      })
      .catch(() => {
        if (mounted) setIsLoading(false);
      });

    const { data: listener } = supabase.auth.onAuthStateChange((event, nextSession) => {
      if (event === 'INITIAL_SESSION') {
        return;
      }
      if (event === 'TOKEN_REFRESHED' && nextSession) {
        setSession(nextSession);
        return;
      }

      const nextUserId = nextSession?.user?.id ?? null;
      const switchedUser =
        nextUserId !== null &&
        prevUserIdRef.current !== null &&
        prevUserIdRef.current !== nextUserId;
      prevUserIdRef.current = nextUserId;

      if (!nextSession) {
        authEventSeqRef.current += 1;
        refreshProfilePromiseRef.current = null;
        setSession(null);
        setProfile(null);
        setOnboardingCompletedState(false);
        queryClient.clear();
        void clearLocalDatabase().catch(() => undefined);
        return;
      }

      if (switchedUser) {
        authEventSeqRef.current += 1;
        refreshProfilePromiseRef.current = null;
        setProfile(null);
        setOnboardingCompletedState(false);
        queryClient.clear();
      }

      const seq = authEventSeqRef.current;

      void (async () => {
        if (nextUserId) {
          // Isolate SQLite before exposing new user's session to SyncProvider
          await ensureLocalDbForUser(nextUserId);
        }
        if (!mounted || seq !== authEventSeqRef.current) return;
        const nextProfile = await refreshProfile();
        if (!mounted || seq !== authEventSeqRef.current) return;
        if (!nextProfile) {
          const cachedOnboarding = await getSyncMeta('onboarding_completed').catch(() => null);
          if (!mounted || seq !== authEventSeqRef.current) return;
          if (cachedOnboarding === 'true') {
            setOnboardingCompletedState(true);
          }
        }
        setSession(nextSession);
      })();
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
  }, [refreshProfile, ensureLocalDbForUser, queryClient]);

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
    let response: { type?: string; data?: { idToken?: string | null } | null };
    try {
      response = await googleSignin.signIn();
    } catch (err: unknown) {
      const code = (err as { code?: string | number } | null)?.code;
      if (code === 'SIGN_IN_CANCELLED' || code === '12501' || code === 12501 || code === -5) {
        return;
      }
      throw err;
    }
    if (response?.type === 'cancelled') {
      return;
    }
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

  const performSignOut = useCallback(
    async (localOnly: boolean) => {
      try {
        try {
          const googleSignin = getGoogleSignin();
          if (googleSignin && googleConfigured) {
            await googleSignin.signOut();
          }
        } catch {
          // Ignore Google SDK sign-out errors if user signed in via email
        }

        if (localOnly) {
          await supabase.auth.signOut({ scope: 'local' }).catch(() => undefined);
        } else {
          const { error } = await supabase.auth.signOut();
          if (error) {
            await supabase.auth.signOut({ scope: 'local' }).catch(() => undefined);
          }
        }
      } finally {
        authEventSeqRef.current += 1;
        refreshProfilePromiseRef.current = null;
        await clearLocalDatabase().catch(() => undefined);
        queryClient.clear();
        prevUserIdRef.current = null;
        setSession(null);
        setProfile(null);
        setOnboardingCompletedState(false);
      }
    },
    [queryClient]
  );

  const signOut = useCallback(async () => {
    await performSignOut(false);
  }, [performSignOut]);

  const deleteAccount = useCallback(async () => {
    await apiClient.deleteMe();
    await performSignOut(true);
  }, [performSignOut]);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      if (unauthSignOutInFlightRef.current || !prevUserIdRef.current) return;
      unauthSignOutInFlightRef.current = true;
      void performSignOut(true).finally(() => {
        unauthSignOutInFlightRef.current = false;
      });
    });
    return () => {
      setUnauthorizedHandler(null);
    };
  }, [performSignOut]);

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
