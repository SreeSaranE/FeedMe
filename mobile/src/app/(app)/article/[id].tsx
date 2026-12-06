import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Animated,
  AppState,
  Easing,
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
import { PAGE_TRANSITION_CONFIG } from '../../../features/transitions/config';
import { useReduceMotion } from '../../../features/transitions/useReduceMotion';
import { apiClient } from '../../../sync/apiClient';
import { useSync } from '../../../sync/SyncProvider';
import { fonts, radius, spacing, type, useTheme } from '../../../theme';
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
  const reduceMotion = useReduceMotion();

  const [contentEnter] = useState(() => new Animated.Value(0));
  const [optimisticBookmark, setOptimisticBookmark] = useState<{ id: string; value: boolean } | null>(null);
  const [optimisticRead, setOptimisticRead] = useState<{ id: string; value: boolean } | null>(null);
  const autoReadEligibleRef = useRef<{ articleId: string; eligible: boolean } | null>(null);
  const readReqIdRef = useRef(0);
  const bookmarkReqIdRef = useRef(0);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const { data: article, isLoading, error, refetch } = useQuery({
    queryKey: ['local-article', id],
    queryFn: async () => {
      const local = await getLocalArticleById(id!);
      if (local) return local;
      return apiClient.getArticle(id!);
    },
    enabled: Boolean(id),
  });

  const articleId = article?.id;
  const articleImageUrl = article?.image_url;
  const heroSource = useMemo(
    () => (articleImageUrl && isSafeHttpUrl(articleImageUrl) ? { uri: articleImageUrl } : null),
    [articleImageUrl]
  );

  // Subtle horizontal + opacity entrance once article content is ready
  useEffect(() => {
    if (!articleId) return;
    if (reduceMotion) {
      contentEnter.setValue(1);
      return;
    }
    contentEnter.setValue(0);
    const anim = Animated.timing(contentEnter, {
      toValue: 1,
      duration: PAGE_TRANSITION_CONFIG.itemDurationMs,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    });
    anim.start();
    return () => anim.stop();
  }, [articleId, reduceMotion, contentEnter]);

  const contentTranslateX = contentEnter.interpolate({
    inputRange: [0, 1],
    outputRange: [reduceMotion ? 0 : 18, 0],
  });
  const articleIsRead = article?.is_read ?? false;
  const isBookmarked =
    (optimisticBookmark && optimisticBookmark.id === articleId
      ? optimisticBookmark.value
      : undefined) ??
    article?.is_bookmarked ??
    false;
  const isRead =
    (optimisticRead && optimisticRead.id === articleId
      ? optimisticRead.value
      : undefined) ??
    articleIsRead;

  // Auto-mark read after 15s of active foreground viewing (offline-safe via outbox).
  // Manual read/unread toggles disable auto-mark for the current article visit.
  useEffect(() => {
    if (!articleId) return;
    if (!autoReadEligibleRef.current || autoReadEligibleRef.current.articleId !== articleId) {
      autoReadEligibleRef.current = { articleId, eligible: !articleIsRead };
    }
    if (!autoReadEligibleRef.current.eligible || articleIsRead) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const start = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (
          !autoReadEligibleRef.current ||
          autoReadEligibleRef.current.articleId !== articleId ||
          !autoReadEligibleRef.current.eligible
        ) {
          return;
        }
        autoReadEligibleRef.current.eligible = false;
        const reqId = ++readReqIdRef.current;
        setOptimisticRead({ id: articleId, value: true });
        markArticleState(articleId, { is_read: true })
          .catch(() => undefined)
          .finally(() => {
            if (isMountedRef.current && readReqIdRef.current === reqId) {
              setOptimisticRead((prev) => (prev?.id === articleId ? null : prev));
            }
          });
      }, READ_AFTER_MS);
    };
    const stop = () => clearTimeout(timer);

    if (AppState.currentState === 'active') start();
    const sub = AppState.addEventListener('change', (state) => {
      stop();
      if (state === 'active') start();
    });
    return () => {
      stop();
      sub.remove();
    };
  }, [articleId, articleIsRead, markArticleState]);

  const toggleRead = () => {
    if (!article) return;
    autoReadEligibleRef.current = { articleId: article.id, eligible: false };
    const next = !isRead;
    const targetId = article.id;
    const reqId = ++readReqIdRef.current;
    setOptimisticRead({ id: targetId, value: next });
    markArticleState(targetId, { is_read: next })
      .catch((err) => {
        if (isMountedRef.current && readReqIdRef.current === reqId) {
          Alert.alert(
            'Update Failed',
            err instanceof Error ? err.message : 'Unable to update read status.'
          );
        }
      })
      .finally(() => {
        if (isMountedRef.current && readReqIdRef.current === reqId) {
          setOptimisticRead((prev) => (prev?.id === targetId ? null : prev));
        }
      });
  };

  const toggleBookmark = () => {
    if (!article) return;
    const next = !isBookmarked;
    const targetId = article.id;
    const reqId = ++bookmarkReqIdRef.current;
    setOptimisticBookmark({ id: targetId, value: next });
    markArticleState(targetId, { is_bookmarked: next })
      .catch((err) => {
        if (isMountedRef.current && bookmarkReqIdRef.current === reqId) {
          Alert.alert(
            'Update Failed',
            err instanceof Error ? err.message : 'Unable to update bookmark status.'
          );
        }
      })
      .finally(() => {
        if (isMountedRef.current && bookmarkReqIdRef.current === reqId) {
          setOptimisticBookmark((prev) => (prev?.id === targetId ? null : prev));
        }
      });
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
        <Pressable
          onPress={() => router.back()}
          style={styles.headerIconButton}
          accessibilityRole="button"
          accessibilityLabel="Go back"
        >
          <Ionicons name="arrow-back" size={22} color={colors.text} />
        </Pressable>
        <View style={styles.headerActions}>
          <Pressable
            onPress={toggleRead}
            disabled={!article}
            style={styles.headerIconButton}
            accessibilityRole="button"
            accessibilityLabel={isRead ? 'Mark as unread' : 'Mark as read'}
            accessibilityState={{ selected: isRead, disabled: !article }}
          >
            <Ionicons
              name={isRead ? 'checkmark-done-circle' : 'checkmark-done-circle-outline'}
              size={22}
              color={isRead ? colors.accent : colors.text}
            />
          </Pressable>
          <Pressable
            onPress={toggleBookmark}
            disabled={!article}
            style={styles.headerIconButton}
            accessibilityRole="button"
            accessibilityLabel={isBookmarked ? 'Remove bookmark' : 'Bookmark article'}
            accessibilityState={{ selected: isBookmarked, disabled: !article }}
          >
            <Ionicons
              name={isBookmarked ? 'bookmark' : 'bookmark-outline'}
              size={22}
              color={isBookmarked ? colors.accent : colors.text}
            />
          </Pressable>
          <Pressable
            onPress={handleShare}
            disabled={!article}
            style={styles.headerIconButton}
            accessibilityRole="button"
            accessibilityLabel="Share article"
            accessibilityState={{ disabled: !article }}
          >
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
        <Animated.View
          style={[
            styles.safe,
            {
              opacity: contentEnter,
              transform: [{ translateX: contentTranslateX }],
            },
          ]}
        >
          <ScrollView contentContainerStyle={styles.content}>
            {heroSource ? (
              <Image
                source={heroSource}
                style={[styles.hero, { backgroundColor: colors.surface }]}
                contentFit="cover"
                cachePolicy="memory-disk"
              />
            ) : null}

            <View style={styles.titleBlock}>
              <Text style={[type.caption, { color: colors.accent, fontFamily: fonts.semiBold }]}>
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
              accessibilityRole="link"
              accessibilityLabel="Read Original Article"
              style={({ pressed }) => [
                styles.readButton,
                { backgroundColor: colors.accent, opacity: pressed ? 0.85 : 1 },
              ]}
            >
              <Text style={[type.label, { color: colors.onAccent }]}>Read Original Article</Text>
              <Ionicons name="open-outline" size={16} color={colors.onAccent} />
            </Pressable>
          </ScrollView>
        </Animated.View>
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
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  headerIconButton: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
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
