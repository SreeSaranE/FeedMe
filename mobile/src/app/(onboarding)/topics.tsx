import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { useQuery } from '@tanstack/react-query';

import { apiClient } from '../../sync/apiClient';
import { radius, spacing, type, useTheme } from '../../theme';
import type { TopicItem } from '../../types';

const DEFAULT_TOPICS: TopicItem[] = [
  { id: 'ai', label: 'AI', icon: 'sparkles', sort_order: 0, feed_count: 11 },
  { id: 'engineering', label: 'Engineering', icon: 'construct', sort_order: 1, feed_count: 9 },
  { id: 'open-source', label: 'Open Source', icon: 'git-branch', sort_order: 2, feed_count: 6 },
  { id: 'security', label: 'Security', icon: 'shield-checkmark', sort_order: 3, feed_count: 5 },
  { id: 'startups', label: 'Startups', icon: 'rocket', sort_order: 4, feed_count: 5 },
  { id: 'science', label: 'Science', icon: 'flask', sort_order: 5, feed_count: 5 },
  { id: 'space', label: 'Space', icon: 'planet', sort_order: 6, feed_count: 5 },
  { id: 'health', label: 'Health', icon: 'medkit', sort_order: 7, feed_count: 5 },
  { id: 'fitness', label: 'Fitness', icon: 'barbell', sort_order: 8, feed_count: 5 },
  { id: 'sports', label: 'Sports', icon: 'football', sort_order: 9, feed_count: 5 },
  { id: 'business', label: 'Business', icon: 'briefcase', sort_order: 10, feed_count: 5 },
  { id: 'finance', label: 'Finance', icon: 'trending-up', sort_order: 11, feed_count: 5 },
  { id: 'world', label: 'World News', icon: 'globe', sort_order: 12, feed_count: 5 },
  { id: 'gaming', label: 'Gaming', icon: 'game-controller', sort_order: 13, feed_count: 5 },
  { id: 'movies', label: 'Movies & TV', icon: 'film', sort_order: 14, feed_count: 5 },
  { id: 'music', label: 'Music', icon: 'musical-notes', sort_order: 15, feed_count: 5 },
];

function safeIconName(name: string): keyof typeof Ionicons.glyphMap {
  if (name in Ionicons.glyphMap) {
    return name as keyof typeof Ionicons.glyphMap;
  }
  return 'pricetag-outline';
}

export default function TopicsOnboardingScreen() {
  const { colors } = useTheme();
  const router = useRouter();
  const [selected, setSelected] = useState<string[]>(['ai', 'engineering', 'open-source']);

  const { data: topics = DEFAULT_TOPICS } = useQuery({
    queryKey: ['topics'],
    queryFn: apiClient.listTopics,
    placeholderData: DEFAULT_TOPICS,
    staleTime: 10 * 60_000,
  });

  const toggle = (id: string) => {
    setSelected((prev) => {
      if (prev.includes(id)) return prev.filter((item) => item !== id);
      if (prev.length >= 10) return prev;
      return [...prev, id];
    });
  };

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: colors.background }]}>
      <View style={styles.header}>
        <Text style={[type.title, { color: colors.text }]}>Pick Your Topics</Text>
        <Text style={[type.body, { color: colors.textSecondary }]}>
          Select 1 to 10 topics. We will auto-subscribe you to curated feeds for each.
        </Text>
      </View>

      <ScrollView contentContainerStyle={styles.grid}>
        {topics.map((topic) => {
          const active = selected.includes(topic.id);
          return (
            <Pressable
              key={topic.id}
              onPress={() => toggle(topic.id)}
              style={[
                styles.chip,
                {
                  backgroundColor: active ? colors.accent : colors.surface,
                  borderColor: active ? colors.accent : colors.separator,
                },
              ]}
            >
              <Ionicons
                name={safeIconName(topic.icon)}
                size={16}
                color={active ? colors.onAccent : colors.textSecondary}
              />
              <Text style={[type.label, { color: active ? colors.onAccent : colors.text }]}>
                {topic.label}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>

      <View style={styles.footer}>
        <Pressable
          disabled={selected.length === 0}
          onPress={() =>
            router.push({
              pathname: '/finish',
              params: { topics: selected.join(',') },
            })
          }
          style={[
            styles.button,
            { backgroundColor: colors.accent, opacity: selected.length === 0 ? 0.5 : 1 },
          ]}
        >
          <Text style={[type.label, { color: colors.onAccent }]}>
            Continue ({selected.length})
          </Text>
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  header: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    gap: spacing.xs,
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.lg,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
    borderRadius: radius.full,
    borderWidth: StyleSheet.hairlineWidth,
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
