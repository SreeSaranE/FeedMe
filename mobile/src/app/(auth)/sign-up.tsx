import React, { useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { useAuth } from '../../auth/AuthContext';
import { radius, spacing, type, useTheme } from '../../theme';

export default function SignUpScreen() {
  const router = useRouter();
  const { colors } = useTheme();
  const { signUpWithEmail } = useAuth();

  const passwordRef = useRef<React.ComponentRef<typeof TextInput>>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  const handleSignUp = async () => {
    if (submitting) return;
    if (!email.trim() || password.length < 8) {
      setError('Enter a valid email and a password of at least 8 characters.');
      return;
    }
    setSubmitting(true);
    setError(null);
    setInfo(null);
    try {
      const { needsEmailConfirm } = await signUpWithEmail(email, password);
      if (needsEmailConfirm) {
        setInfo('Check your inbox to confirm your email, then sign in.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create account.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: colors.background }]}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={styles.flex}
      >
        <ScrollView
          contentContainerStyle={styles.container}
          keyboardShouldPersistTaps="handled"
          bounces={false}
          showsVerticalScrollIndicator={false}
        >
          <View style={styles.header}>
            <Text style={[type.title, styles.centeredText, { color: colors.text }]}>Create Account</Text>
            <Text style={[type.body, styles.centeredText, { color: colors.textSecondary }]}>
              No API keys required. Pick your topics and start reading.
            </Text>
          </View>

          {error ? (
            <View style={[styles.banner, { backgroundColor: colors.surface, borderColor: colors.danger }]}>
              <Text style={[type.caption, { color: colors.danger }]}>{error}</Text>
            </View>
          ) : null}

          {info ? (
            <View style={[styles.banner, { backgroundColor: colors.surface, borderColor: colors.accent }]}>
              <Text style={[type.caption, { color: colors.accent }]}>{info}</Text>
            </View>
          ) : null}

          <View style={styles.form}>
            <TextInput
              value={email}
              onChangeText={setEmail}
              placeholder="Email"
              placeholderTextColor={colors.textTertiary}
              autoCapitalize="none"
              keyboardType="email-address"
              autoComplete="email"
              returnKeyType="next"
              onSubmitEditing={() => passwordRef.current?.focus()}
              style={[styles.input, { backgroundColor: colors.surface, color: colors.text }]}
            />
            <TextInput
              ref={passwordRef}
              value={password}
              onChangeText={setPassword}
              placeholder="Password (min 8 characters)"
              placeholderTextColor={colors.textTertiary}
              secureTextEntry
              autoComplete="new-password"
              returnKeyType="done"
              onSubmitEditing={handleSignUp}
              style={[styles.input, { backgroundColor: colors.surface, color: colors.text }]}
            />

            <Pressable
              onPress={handleSignUp}
              disabled={submitting}
              style={[styles.primaryButton, { backgroundColor: colors.accent, opacity: submitting ? 0.6 : 1 }]}
            >
              {submitting ? (
                <ActivityIndicator color={colors.onAccent} />
              ) : (
                <Text style={[type.label, { color: colors.onAccent }]}>Create Account</Text>
              )}
            </Pressable>
          </View>

          <View style={styles.footer}>
            <Text style={[type.caption, { color: colors.textSecondary }]}>Already have an account? </Text>
            <Pressable
              onPress={() => {
                if (router.canGoBack()) {
                  router.back();
                } else {
                  router.replace('/sign-in');
                }
              }}
            >
              <Text style={[type.caption, { color: colors.accent, fontWeight: '600' }]}>Sign in</Text>
            </Pressable>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  flex: { flex: 1 },
  container: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.lg,
    gap: spacing.lg,
  },
  header: {
    alignItems: 'center',
    gap: spacing.xs,
  },
  centeredText: {
    textAlign: 'center',
  },
  banner: {
    padding: spacing.sm + 4,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
  },
  form: { gap: spacing.sm + 4 },
  input: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 6,
    borderRadius: radius.md,
    fontSize: 15,
  },
  primaryButton: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: spacing.sm + 6,
    borderRadius: radius.md,
    marginTop: spacing.xs,
  },
  footer: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
  },
});
