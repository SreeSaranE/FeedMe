import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Image } from 'expo-image';
import * as WebBrowser from 'expo-web-browser';
import { Ionicons } from '@expo/vector-icons';
import { useQuery } from '@tanstack/react-query';

import { SignificanceCallout } from '../../../components/article/SignificanceCallout';
import { TakeawayList } from '../../../components/article/TakeawayList';
import { EmptyState } from '../../../components/EmptyState';
import { getLocalArticleById } from '../../../db/database';
import { apiClient } from '../../../sync/apiClient';
import { useSync } from '../../../sync/SyncProvider';
import { radius, spacing, type, useTheme } from '../../../theme';
import { formatFullDate } from '../../../utils/date';

const READ_AFTER_MS = 15_000;

function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export default function ArticleDetailScreen() {
  const { colors } = useTheme();
  const router = useRouter();
  const { markArticleState } = useSync();
  const { id } = useLocalSearchParams<{ id: string }>();

  const [optimisticBookmark, setOptimisticBookmark] = useState<boolean | null>(null);

  const { data: article, isLoading, error, refetch } = useQuery({
    queryKey: ['local-article', id],
    queryFn: async () => {
      const local = await getLocalArticleById(id!);
      if (local) return local;
      return apiClient.getArticle(id!);
    },
    enabled: Boolean(id),
  });

  const isBookmarked = optimisticBookmark ?? article?.is_bookmarked ?? false;

  // Auto-mark read after 15s of active foreground viewing (offline-safe via outbox)
  useEffect(() => {
    if (!article || article.is_read) return;
    let active = AppState.currentState === 'active';
    const sub = AppState.addEventListener('change', (state) => {
      active = state === 'active';
    });
    const timer = setTimeout(() => {
      if (active) {
        markArticleState(article.id, { is_read: true }).catch(() => undefined);
      }
    }, READ_AFTER_MS);
    return () => {
      clearTimeout(timer);
      sub.remove();
    };
  }, [article, markArticleState]);

  const toggleBookmark = () => {
    if (!article) return;
    const next = !isBookmarked;
    setOptimisticBookmark(next);
    markArticleState(article.id, { is_bookmarked: next })
      .catch(() => undefined)
      .finally(() => setOptimisticBookmark(null));
  };

  const handleShare = async () => {
    if (!article) return;
    await Share.share({
      title: article.title,
      message: `${article.title}\n${article.canonical_url}`,
      url: article.canonical_url,
    }).catch(() => undefined);
  };

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { borderBottomColor: colors.separator }]}>
        <Pressable onPress={() => router.back()} hitSlop={10} accessibilityLabel="Go back">
          <Ionicons name="arrow-back" size={22} color={colors.text} />
        </Pressable>
        <View style={styles.headerActions}>
          <Pressable onPress={toggleBookmark} hitSlop={10} accessibilityLabel="Toggle bookmark">
            <Ionicons
              name={isBookmarked ? 'bookmark' : 'bookmark-outline'}
              size={22}
              color={isBookmarked ? colors.accent : colors.text}
            />
          </Pressable>
          <Pressable onPress={handleShare} hitSlop={10} accessibilityLabel="Share article">
            <Ionicons name="share-outline" size={22} color={colors.text} />
          </Pressable>
        </View>
      </View>

      {isLoading ? (
        <View style={styles.center}>
          <ActivityIndicator color={colors.accent} />
        </View>
      ) : error || !article ? (
        <EmptyState
          icon="alert-circle-outline"
          title="Article Unavailable"
          message={error instanceof Error ? error.message : 'Could not load article.'}
          actionLabel="Retry"
          onAction={() => {
            void refetch();
          }}
        />
      ) : (
        <ScrollView contentContainerStyle={styles.content}>
          {article.image_url ? (
            <Image
              source={{ uri: article.image_url }}
              style={[styles.hero, { backgroundColor: colors.surface }]}
              contentFit="cover"
            />
          ) : null}

          <View style={styles.titleBlock}>
            <Text style={[type.caption, { color: colors.accent, fontWeight: '600' }]}>
              {[article.source_name, formatFullDate(article.published_at)]
                .filter(Boolean)
                .join(' · ')}
            </Text>
            <Text style={[type.title, { color: colors.text, fontSize: 24, lineHeight: 32 }]}>
              {article.title}
            </Text>
          </View>

          <TakeawayList bullets={article.bullet_summary} />
          <SignificanceCallout significance={article.significance} />

          <Pressable
            onPress={() => {
              if (!isSafeHttpUrl(article.canonical_url)) {
                Alert.alert('Unsupported Link', 'Only HTTP and HTTPS article links can be opened.');
                return;
              }
              WebBrowser.openBrowserAsync(article.canonical_url).catch(() => undefined);
            }}
            style={[styles.readButton, { backgroundColor: colors.accent }]}
          >
            <Text style={[type.label, { color: colors.onAccent }]}>Read Original Article</Text>
            <Ionicons name="open-outline" size={16} color={colors.onAccent} />
          </Pressable>
        </ScrollView>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  content: {
    padding: spacing.md,
    gap: spacing.lg,
    paddingBottom: spacing.xl * 2,
  },
  hero: {
    width: '100%',
    height: 200,
    borderRadius: radius.md,
  },
  titleBlock: {
    gap: spacing.xs + 2,
  },
  readButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.sm + 6,
    borderRadius: radius.md,
    marginTop: spacing.sm,
  },
});
