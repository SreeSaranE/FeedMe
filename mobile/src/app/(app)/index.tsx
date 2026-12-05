import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  Easing,
  FlatList,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  PanResponder,
  RefreshControl,
  StyleSheet,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useQuery } from '@tanstack/react-query';

import { useAuth } from '../../auth/AuthContext';
import { ArticleCard } from '../../components/ArticleCard';
import { EmptyState } from '../../components/EmptyState';
import { FilterBar } from '../../components/FilterBar';
import { ActionBar } from '../../components/Header';
import { Sidebar } from '../../components/sidebar/Sidebar';
import {
  getSubscriptionCategoryMap,
  queryLocalArticles,
  queryLocalSubscriptions,
  queryLocalUnreadCountsBySource,
} from '../../db/database';
import { buildSidebarSections } from '../../features/sidebar/sections';
import { apiClient } from '../../sync/apiClient';
import { useSync } from '../../sync/SyncProvider';
import { spacing, useTheme } from '../../theme';
import type { Article } from '../../types';

type SidebarView = 'home' | 'saved' | 'read';

const SCROLL_DELTA = 6;
const SEARCH_DEBOUNCE_MS = 180;
const SIDEBAR_EDGE_PX = 36;

export default function FeedHomeScreen() {
  const { colors } = useTheme();
  const router = useRouter();
  const { profile } = useAuth();
  const { isSyncing, isOffline, syncError, syncNotice, processingStatus, refreshAndSync } =
    useSync();

  const listRef = useRef<FlatList<Article>>(null);
  const pendingSettingsRef = useRef(false);

  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [view, setView] = useState<SidebarView>('home');
  const [activeTopicId, setActiveTopicId] = useState<string | null>(null);
  const [activeSourceId, setActiveSourceId] = useState<string | null>(null);
  const [activeSourceName, setActiveSourceName] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [isManualRefreshing, setIsManualRefreshing] = useState(false);

  useEffect(() => {
    const trimmed = searchQuery.trim();
    const timer = setTimeout(
      () => setDebouncedQuery(trimmed),
      trimmed ? SEARCH_DEBOUNCE_MS : 0
    );
    return () => clearTimeout(timer);
  }, [searchQuery]);

  // Collapsible search bar: hides on scroll down, reveals on scroll up
  const [collapsibleHeight, setCollapsibleHeight] = useState(56);
  const [reveal] = useState(() => new Animated.Value(1));
  const lastScrollY = useRef(0);
  const lastContentHeight = useRef(0);
  const ignoreScrollUntil = useRef(0);
  const isRevealed = useRef(true);

  const setRevealed = (show: boolean) => {
    if (isRevealed.current === show) return;
    isRevealed.current = show;
    Animated.timing(reveal, {
      toValue: show ? 1 : 0,
      duration: 200,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  };

  const resetListPosition = () => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
    lastScrollY.current = 0;
    setRevealed(true);
  };

  const handleScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const y = e.nativeEvent.contentOffset.y;
    const dy = y - lastScrollY.current;
    lastScrollY.current = y;
    if (Date.now() < ignoreScrollUntil.current && y > 0) return;
    if (y <= 0) setRevealed(true);
    else if (dy > SCROLL_DELTA && y > collapsibleHeight) setRevealed(false);
    else if (dy < -SCROLL_DELTA) setRevealed(true);
  };

  const handleContentSizeChange = (_w: number, h: number) => {
    if (h < lastContentHeight.current) ignoreScrollUntil.current = Date.now() + 400;
    lastContentHeight.current = h;
  };

  const handleCollapsibleLayout = (e: LayoutChangeEvent) => {
    setCollapsibleHeight(e.nativeEvent.layout.height);
  };

  const { data: topics = [] } = useQuery({
    queryKey: ['topics'],
    queryFn: () => apiClient.listTopics(),
    staleTime: 1000 * 60 * 30,
  });

  const { data: localSubscriptions = [] } = useQuery({
    queryKey: ['local-subscriptions'],
    queryFn: () => queryLocalSubscriptions(),
    staleTime: 0,
  });

  const { data: unreadBySource = {} } = useQuery({
    queryKey: ['local-unread-counts'],
    queryFn: () => queryLocalUnreadCountsBySource(),
    staleTime: 0,
  });

  const { data: categoryOverrides = {} } = useQuery({
    queryKey: ['subscription-categories'],
    queryFn: () => getSubscriptionCategoryMap(),
    staleTime: 0,
  });

  const sections = useMemo(
    () =>
      buildSidebarSections(
        topics,
        profile?.selected_topics ?? [],
        localSubscriptions,
        unreadBySource,
        undefined,
        categoryOverrides
      ),
    [
      topics,
      profile?.selected_topics,
      localSubscriptions,
      unreadBySource,
      categoryOverrides,
    ]
  );

  const effectiveFilter: 'unread' | 'bookmarked' | 'read' =
    view === 'saved' ? 'bookmarked' : view === 'read' ? 'read' : 'unread';

  // Offline-first: UI reads strictly from local expo-sqlite (<50ms instant launch)
  const { data: articles = [], isLoading } = useQuery({
    queryKey: [
      'local-articles',
      effectiveFilter,
      activeTopicId,
      activeSourceId,
      debouncedQuery,
    ],
    queryFn: () =>
      queryLocalArticles({
        filter: effectiveFilter,
        topicId: view === 'home' ? activeTopicId : null,
        sourceId: view === 'home' ? activeSourceId : null,
        searchQuery: debouncedQuery,
        limit: 250,
      }),
    staleTime: 0,
  });

  const handleOpenArticle = useCallback(
    (id: string) => {
      router.push(`/article/${id}`);
    },
    [router]
  );

  const renderArticleItem = useCallback(
    ({ item }: { item: Article }) => (
      <ArticleCard article={item} onPress={handleOpenArticle} />
    ),
    [handleOpenArticle]
  );

  const handlePullRefresh = useCallback(async () => {
    setIsManualRefreshing(true);
    try {
      await refreshAndSync();
    } finally {
      setIsManualRefreshing(false);
    }
  }, [refreshAndSync]);

  const navbarTitle = useMemo(() => {
    if (view === 'saved') return 'Bookmarks';
    if (view === 'read') return 'History';
    if (activeSourceId && activeSourceName) return activeSourceName;
    if (activeTopicId) {
      const match = sections.find((s) => s.topicId === activeTopicId);
      if (match) return match.label;
      const topic = topics.find((t) => t.id === activeTopicId);
      if (topic) return topic.label;
      return activeTopicId;
    }
    return 'FeedMe';
  }, [view, activeSourceId, activeSourceName, activeTopicId, sections, topics]);

  // Swiping left-to-right from the left screen edge opens the sidebar
  const openPanResponder = useMemo(() => {
    return PanResponder.create({
      onStartShouldSetPanResponder: () => false,
      onStartShouldSetPanResponderCapture: () => false,
      onMoveShouldSetPanResponderCapture: () => false,
      onMoveShouldSetPanResponder: (_, gestureState) => {
        if (isSidebarOpen) return false;
        return (
          gestureState.x0 <= SIDEBAR_EDGE_PX &&
          gestureState.dx > 20 &&
          Math.abs(gestureState.dx) > Math.abs(gestureState.dy) * 1.5
        );
      },
      onPanResponderGrant: () => {
        setIsSidebarOpen(true);
      },
    });
  }, [isSidebarOpen]);

  const selectHome = () => {
    resetListPosition();
    setView('home');
    setActiveTopicId(null);
    setActiveSourceId(null);
    setActiveSourceName(null);
    setIsSidebarOpen(false);
  };

  const selectSaved = () => {
    resetListPosition();
    if (view === 'saved') {
      setView('home');
    } else {
      setView('saved');
      setActiveTopicId(null);
      setActiveSourceId(null);
      setActiveSourceName(null);
    }
    setIsSidebarOpen(false);
  };

  const selectRead = () => {
    resetListPosition();
    if (view === 'read') {
      setView('home');
    } else {
      setView('read');
      setActiveTopicId(null);
      setActiveSourceId(null);
      setActiveSourceName(null);
    }
    setIsSidebarOpen(false);
  };

  const selectCategory = (topicId: string) => {
    resetListPosition();
    setView('home');
    setActiveTopicId(topicId);
    setActiveSourceId(null);
    setActiveSourceName(null);
    setIsSidebarOpen(false);
  };

  const selectFeed = (sourceId: string, feedName: string) => {
    resetListPosition();
    setView('home');
    setActiveTopicId(null);
    setActiveSourceId(sourceId);
    setActiveSourceName(feedName);
    setIsSidebarOpen(false);
  };

  const processingText = processingStatus.is_processing
    ? processingStatus.pending_feeds > 0
      ? `Fetching ${processingStatus.pending_feeds} ${processingStatus.pending_feeds === 1 ? 'feed' : 'feeds'}...`
      : processingStatus.pending_articles > 0
        ? `Summarizing ${processingStatus.pending_articles} ${processingStatus.pending_articles === 1 ? 'article' : 'articles'}...`
        : 'Updating feeds...'
    : '';

  const statusText = isOffline
    ? 'Offline — showing cached articles'
    : isSyncing
      ? 'Syncing latest digests...'
      : processingText
        ? processingText
        : syncError
          ? 'Sync paused — pull to retry'
          : (syncNotice ?? '');

  const statusIsError =
    !isSyncing && !processingStatus.is_processing && (isOffline || Boolean(syncError));

  return (
    <View
      style={[styles.safe, { backgroundColor: colors.background }]}
      {...openPanResponder.panHandlers}
    >
      <SafeAreaView
        style={[styles.safe, { backgroundColor: colors.background }]}
        edges={['top', 'bottom', 'left', 'right']}
      >
        <ActionBar
          title={navbarTitle}
          articleCount={articles.length}
          statusText={statusText}
          statusIsError={statusIsError}
          isSyncing={isSyncing || processingStatus.is_processing}
          onSyncPress={() => {
            void refreshAndSync();
          }}
          onCustomizePress={() => router.push('/feeds')}
          onMenuPress={() => setIsSidebarOpen(true)}
        />

        <View style={styles.listArea}>
          {isLoading ? (
            <View style={styles.center}>
              <ActivityIndicator color={colors.accent} />
            </View>
          ) : (
            <FlatList
              ref={listRef}
              data={articles}
              keyExtractor={(item) => item.id}
              contentContainerStyle={
                articles.length === 0
                  ? [styles.emptyContainer, { paddingTop: collapsibleHeight }]
                  : [styles.listContent, { paddingTop: collapsibleHeight }]
              }
              showsVerticalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              scrollEventThrottle={16}
              onScroll={handleScroll}
              onContentSizeChange={handleContentSizeChange}
              renderItem={renderArticleItem}
              refreshControl={
                <RefreshControl
                  refreshing={isManualRefreshing}
                  onRefresh={() => {
                    void handlePullRefresh();
                  }}
                  progressViewOffset={collapsibleHeight}
                  tintColor={colors.textSecondary}
                  colors={[colors.accent]}
                />
              }
              ListEmptyComponent={
                <EmptyState
                  icon={isOffline ? 'cloud-offline-outline' : 'newspaper-outline'}
                  title={
                    isOffline
                      ? 'No Cached Articles'
                      : processingStatus.is_processing
                        ? 'Preparing Your Feed'
                        : 'No Articles Yet'
                  }
                  message={
                    isOffline
                      ? 'Connect to the internet once to download your AI digests.'
                      : processingStatus.is_processing
                        ? 'Fetching and summarizing your selected feeds. Articles will appear as each feed finishes.'
                        : 'Pull down to sync or manage your feed subscriptions.'
                  }
                  actionLabel={isOffline ? undefined : 'Sync Now'}
                  onAction={isOffline ? undefined : () => void refreshAndSync()}
                />
              }
            />
          )}

          <Animated.View
            onLayout={handleCollapsibleLayout}
            style={[
              styles.collapsible,
              {
                backgroundColor: colors.background,
                transform: [
                  {
                    translateY: reveal.interpolate({
                      inputRange: [0, 1],
                      outputRange: [-collapsibleHeight, 0],
                    }),
                  },
                ],
              },
            ]}
          >
            <FilterBar
              searchQuery={searchQuery}
              onSearchChange={(text) => {
                setSearchQuery(text);
                resetListPosition();
              }}
            />
          </Animated.View>
        </View>
      </SafeAreaView>

      <Sidebar
        visible={isSidebarOpen}
        onClose={() => setIsSidebarOpen(false)}
        onClosed={() => {
          if (pendingSettingsRef.current) {
            pendingSettingsRef.current = false;
            router.push('/settings');
          }
        }}
        sections={sections}
        view={view}
        activeTopicId={activeTopicId}
        activeSourceId={activeSourceId}
        onSelectHome={selectHome}
        onSelectSaved={selectSaved}
        onSelectRead={selectRead}
        onSelectCategory={selectCategory}
        onSelectFeed={selectFeed}
        onOpenSettings={() => {
          pendingSettingsRef.current = true;
          setIsSidebarOpen(false);
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  listArea: {
    flex: 1,
    overflow: 'hidden',
  },
  collapsible: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
  },
  listContent: {
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.xl,
  },
  emptyContainer: {
    flexGrow: 1,
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
