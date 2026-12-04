import React, { useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';

import { useAuth } from '../../auth/AuthContext';
import { apiClient } from '../../sync/apiClient';
import { useSync } from '../../sync/SyncProvider';
import { radius, spacing, type, useTheme } from '../../theme';

export default function FinishOnboardingScreen() {
  const { colors } = useTheme();
  const { setOnboardingCompleted, refreshProfile } = useAuth();
  const { syncNow } = useSync();
  const params = useLocalSearchParams<{ topics?: string }>();
  const topicIds = params.topics ? params.topics.split(',').filter(Boolean) : [];

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleComplete = async () => {
    setSaving(true);
    setError(null);
    try {
      if (topicIds.length > 0) {
        await apiClient.replaceMyTopics(topicIds, true);
      }
      await apiClient.updateMe({ onboarding_completed: true });
      await refreshProfile();
      syncNow().catch(() => undefined);
      setOnboardingCompleted(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save preferences. Please retry.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: colors.background }]}>
      <View style={styles.content}>
        <View style={[styles.iconBadge, { backgroundColor: colors.surface }]}>
          <Ionicons name="checkmark-circle" size={36} color={colors.accent} />
        </View>
        <Text style={[type.title, { color: colors.text }]}>You are all set</Text>
        <Text style={[type.body, { color: colors.textSecondary }]}>
          {topicIds.length > 0
            ? `${topicIds.length} topics selected. We will subscribe you to curated feeds automatically.`
            : 'Your personalized AI-summarized feed is ready.'}
        </Text>
        {error ? (
          <Text style={[type.caption, { color: colors.danger }]}>{error}</Text>
        ) : null}
      </View>

      <View style={styles.footer}>
        <Pressable
          onPress={handleComplete}
          disabled={saving}
          style={[styles.button, { backgroundColor: colors.accent, opacity: saving ? 0.6 : 1 }]}
        >
          {saving ? (
            <ActivityIndicator color={colors.onAccent} />
          ) : (
            <Text style={[type.label, { color: colors.onAccent }]}>Open My Feed</Text>
          )}
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  content: {
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: spacing.lg,
    gap: spacing.md,
  },
  iconBadge: {
    width: 64,
    height: 64,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  footer: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.lg,
  },
  button: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: spacing.sm + 6,
    borderRadius: radius.md,
  },
});
