import React, { useState } from 'react';
import { Alert, Text, View, StyleSheet } from 'react-native';
import { useRouter } from 'expo-router';
import Ionicons from '@expo/vector-icons/Ionicons';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '../../auth/AuthContext';
import { StepShell, PrimaryButton } from '../../features/onboarding/StepShell';
import { useOnboarding } from '../../features/onboarding/OnboardingContext';
import { DEFAULT_TOPICS, resolveTopicLabels } from '../../features/onboarding/topicsCatalog';
import { apiClient } from '../../sync/apiClient';
import { useSync } from '../../sync/SyncProvider';
import { useTheme, spacing, radius, type } from '../../theme';

export default function FinishScreen() {
  const router = useRouter();
  const { colors } = useTheme();
  const { session, setOnboardingCompleted, refreshProfile } = useAuth();
  const { syncNow } = useSync();
  const { selectedTopics } = useOnboarding();
  const [saving, setSaving] = useState(false);

  const { data: topics = DEFAULT_TOPICS } = useQuery({
    queryKey: ['topics'],
    queryFn: apiClient.listTopics,
    enabled: Boolean(session),
    placeholderData: DEFAULT_TOPICS,
    staleTime: 10 * 60_000,
  });

  const topicLabels = resolveTopicLabels(selectedTopics, topics);

  const start = async () => {
    if (!session) {
      router.replace('/login');
      return;
    }
    setSaving(true);
    try {
      if (selectedTopics.length > 0) {
        await apiClient.replaceMyTopics(selectedTopics, true);
      }
      await apiClient.updateMe({ onboarding_completed: true });
      syncNow().catch(() => undefined);
      await refreshProfile();
      setOnboardingCompleted(true);
    } catch (err) {
      setSaving(false);
      Alert.alert(
        'Could not save',
        err instanceof Error
          ? err.message
          : 'Something went wrong saving your choices. Please try again.'
      );
    }
  };

  return (
    <StepShell
      step={3}
      title={
        <Text
          style={[type.title, styles.title, { color: colors.text }]}
          accessibilityRole="header"
        >
          {"That's it!\nYou're good to go."}
        </Text>
      }
      subtitle="Your feed is ready and waiting. Discover new stories, catch up on your favorite topics, and let FeedMe handle the lengthy reads."
      footer={
        <View style={styles.footerContainer}>
          <Text style={[type.caption, styles.happyReading, { color: colors.textSecondary }]}>
            Happy reading! ❤️
          </Text>
          <PrimaryButton label="Take me to my feed" onPress={start} loading={saving} />
        </View>
      }
    >
      <Text style={[type.body, styles.topicsList, { color: colors.textSecondary }]}>
        {topicLabels.join(' · ')}
      </Text>

      <View style={[styles.notice, { backgroundColor: colors.surface }]}>
        <Ionicons name="checkmark-circle" size={20} color={colors.accent} />
        <Text style={[type.caption, styles.noticeText, { color: colors.text }]}>
          {"You're signed in. Tap below to start your first sync."}
        </Text>
      </View>
    </StepShell>
  );
}

const styles = StyleSheet.create({
  title: {
    lineHeight: 36,
    letterSpacing: -0.5,
  },
  topicsList: {
    marginVertical: spacing.sm,
    lineHeight: 22,
  },
  notice: {
    flexDirection: 'row',
    gap: spacing.md,
    padding: spacing.md,
    borderRadius: radius.md,
    borderCurve: 'continuous',
    alignItems: 'flex-start',
  },
  noticeText: {
    flex: 1,
    lineHeight: 18,
  },
  footerContainer: {
    gap: spacing.sm,
    alignItems: 'center',
    width: '100%',
  },
  happyReading: {
    textAlign: 'center',
    marginTop: spacing.xs,
  },
});
