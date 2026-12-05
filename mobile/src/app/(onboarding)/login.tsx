import React, { useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Animated,
  Keyboard,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAuth } from '../../auth/AuthContext';
import { supabase } from '../../auth/supabase';
import { StepShell, PrimaryButton, SecondaryButton } from '../../features/onboarding/StepShell';
import { useTheme, spacing, radius, type } from '../../theme';

export default function LoginScreen() {
  const router = useRouter();
  const { colors } = useTheme();
  const { signInWithEmail, signUpWithEmail, signInWithGoogle, refreshProfile } = useAuth();

  const passwordRef = useRef<React.ComponentRef<typeof TextInput>>(null);
  const [isSignUp, setIsSignUp] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  const [reduceMotion, setReduceMotion] = useState(false);
  const [actionFade] = useState(() => new Animated.Value(1));

  useEffect(() => {
    let mounted = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((enabled) => {
        if (mounted) setReduceMotion(enabled);
      })
      .catch(() => {});

    const motionSub = AccessibilityInfo.addEventListener(
      'reduceMotionChanged',
      (enabled: boolean) => {
        setReduceMotion(enabled);
      }
    );

    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';

    const showSub = Keyboard.addListener(showEvent, () => setKeyboardVisible(true));
    const hideSub = Keyboard.addListener(hideEvent, () => setKeyboardVisible(false));

    return () => {
      mounted = false;
      motionSub?.remove?.();
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  useEffect(() => {
    if (reduceMotion) {
      actionFade.setValue(1);
      return;
    }
    actionFade.setValue(0);
    const anim = Animated.timing(actionFade, {
      toValue: 1,
      duration: 160,
      useNativeDriver: true,
    });
    anim.start();
    return () => anim.stop();
  }, [keyboardVisible, reduceMotion, actionFade]);

  const canSubmit = email.trim().length > 0 && password.length > 0;

  const proceedAfterAuth = async () => {
    const profile = await refreshProfile();
    // Returning users who already completed onboarding are redirected to (app) by RootNavigator.
    if (!profile?.onboarding_completed) {
      router.push('/finish');
    }
  };

  const handleSubmit = async () => {
    if (submitting) return;
    const trimmedEmail = email.trim();
    if (!trimmedEmail || !trimmedEmail.includes('@')) {
      setError('Enter a valid email address.');
      return;
    }
    if (isSignUp ? password.length < 8 : !password) {
      setError(
        isSignUp
          ? 'Enter a valid email and a password of at least 8 characters.'
          : 'Enter both email and password.'
      );
      return;
    }

    Keyboard.dismiss();
    setSubmitting(true);
    setError('');
    setInfo('');
    try {
      if (isSignUp) {
        const { needsEmailConfirm } = await signUpWithEmail(trimmedEmail, password);
        if (needsEmailConfirm) {
          setInfo('Check your inbox to confirm your email, then sign in.');
          return;
        }
      } else {
        await signInWithEmail(trimmedEmail, password);
      }
      await proceedAfterAuth();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : isSignUp
            ? 'Unable to create account.'
            : 'Unable to sign in.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleGoogle = async () => {
    if (submitting) return;
    Keyboard.dismiss();
    setSubmitting(true);
    setError('');
    setInfo('');
    try {
      await signInWithGoogle();
      const { data } = await supabase.auth.getSession();
      if (!data.session) return; // User cancelled Google sign-in
      await proceedAfterAuth();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Google Sign-In failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const toggleMode = () => {
    setIsSignUp((prev) => !prev);
    setError('');
    setInfo('');
  };

  return (
    <StepShell
      step={2}
      title={isSignUp ? 'Create account' : 'Sign in'}
      subtitle={
        isSignUp
          ? 'Create an account to save your topics and sync AI-summarized digests.'
          : 'Sign in to save your topics and sync AI-summarized digests across your devices.'
      }
      footer={
        keyboardVisible ? null : (
          <>
            <SecondaryButton
              label={isSignUp ? 'Already have an account? Sign in' : 'Create account'}
              disabled={submitting}
              onPress={toggleMode}
            />
            <PrimaryButton
              label="Continue"
              disabled={!canSubmit}
              loading={submitting}
              onPress={handleSubmit}
            />
          </>
        )
      }
    >
      <View style={styles.form}>
        <TextInput
          style={[type.body, styles.input, { backgroundColor: colors.surface, color: colors.text }]}
          placeholder="Email"
          placeholderTextColor={colors.textTertiary}
          value={email}
          onChangeText={(text) => {
            setEmail(text);
            setError('');
          }}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="email-address"
          autoComplete="email"
          returnKeyType="next"
          onSubmitEditing={() => passwordRef.current?.focus()}
          accessibilityLabel="Email"
        />

        <TextInput
          ref={passwordRef}
          style={[type.body, styles.input, { backgroundColor: colors.surface, color: colors.text }]}
          placeholder={isSignUp ? 'Password (min 8 characters)' : 'Password'}
          placeholderTextColor={colors.textTertiary}
          value={password}
          onChangeText={(text) => {
            setPassword(text);
            setError('');
          }}
          autoCapitalize="none"
          autoCorrect={false}
          secureTextEntry
          autoComplete={isSignUp ? 'new-password' : 'password'}
          returnKeyType="done"
          onSubmitEditing={handleSubmit}
          accessibilityLabel="Password"
        />

        {error ? (
          <Text style={[type.caption, { color: colors.danger }]} accessibilityRole="alert">
            {error}
          </Text>
        ) : null}

        {info ? (
          <Text style={[type.caption, { color: colors.accent }]} accessibilityLiveRegion="polite">
            {info}
          </Text>
        ) : null}

        <Animated.View style={{ opacity: actionFade }}>
          {keyboardVisible ? (
            <View style={styles.inlineContinue}>
              <PrimaryButton
                label="Continue"
                disabled={!canSubmit}
                loading={submitting}
                onPress={handleSubmit}
              />
            </View>
          ) : (
            <View style={styles.googleSection}>
              <View style={styles.divider}>
                <View style={[styles.dividerLine, { backgroundColor: colors.separator }]} />
                <Text style={[type.caption, { color: colors.textTertiary }]}>or</Text>
                <View style={[styles.dividerLine, { backgroundColor: colors.separator }]} />
              </View>

              <Pressable
                onPress={handleGoogle}
                disabled={submitting}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.googleButton,
                  {
                    backgroundColor: colors.surface,
                    borderColor: colors.separator,
                    opacity: submitting ? 0.45 : pressed ? 0.75 : 1,
                  },
                ]}
              >
                <Ionicons name="logo-google" size={18} color={colors.text} />
                <Text style={[type.label, { color: colors.text }]}>Continue with Google</Text>
              </Pressable>
            </View>
          )}
        </Animated.View>
      </View>
    </StepShell>
  );
}

const styles = StyleSheet.create({
  form: {
    gap: spacing.sm + 4,
    marginTop: spacing.sm,
  },
  input: {
    height: 48,
    borderRadius: radius.md,
    borderCurve: 'continuous',
    paddingHorizontal: spacing.md,
  },
  inlineContinue: {
    marginTop: spacing.xs,
  },
  googleSection: {
    gap: spacing.sm + 4,
  },
  divider: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm + 4,
    marginVertical: spacing.xs,
  },
  dividerLine: {
    flex: 1,
    height: StyleSheet.hairlineWidth,
  },
  googleButton: {
    height: 48,
    borderRadius: radius.md,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
  },
});
