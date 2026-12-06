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
import {
  StaggeredTransitionItem,
  type StaggeredTransitionController,
  useStaggeredPageTransition,
} from '../../features/transitions/useStaggeredPageTransition';
import { apiClient } from '../../sync/apiClient';
import { useSync } from '../../sync/SyncProvider';
import { type Colors, spacing, useTheme } from '../../theme';
import type { Article } from '../../types';

type SidebarView = 'home' | 'saved' | 'read';

const SCROLL_DELTA = 6;
const SEARCH_DEBOUNCE_MS = 180;
const SIDEBAR_EDGE_PX = 36;
const VIEWABILITY_CONFIG = { itemVisiblePercentThreshold: 10 };

const keyExtractor = (item: Article) => item.id;

function isArticleRowEqual(a: Article, b: Article): boolean {
  if (a === b) return true;
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.published_at === b.published_at &&
    a.source_name === b.source_name &&
    a.image_url === b.image_url &&
    a.is_read === b.is_read &&
    a.is_bookmarked === b.is_bookmarked
  );
}

interface ArticleListRowProps {
  article: Article;
  index: number;
  colors: Colors;
  onPress: (id: string) => void;
  controller: StaggeredTransitionController;
}

const ArticleListRow = React.memo<ArticleListRowProps>(
  ({ article, index, colors, onPress, controller }) => (
    <StaggeredTransitionItem index={index} controller={controller}>
      <ArticleCard article={article} colors={colors} onPress={onPress} />
    </StaggeredTransitionItem>
  ),
  (prev, next) => {
    if (
      !isArticleRowEqual(prev.article, next.article) ||
      prev.index !== next.index ||
      prev.colors !== next.colors ||
      prev.onPress !== next.onPress
    ) {
      return false;
    }
    if (prev.controller === next.controller) return true;
    // Skip re-render if both previous and next states are idle
    if (prev.controller.phase === 'idle' && next.controller.phase === 'idle') {
      return true;
    }
    return false;
  }
);
ArticleListRow.displayName = 'ArticleListRow';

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
  const [activeCategoryKey, setActiveCategoryKey] = useState<string | null>(null);
  const [activeSourceId, setActiveSourceId] = useState<string | null>(null);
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

  const setRevealed = useCallback(
    (show: boolean) => {
      if (isRevealed.current === show) return;
      isRevealed.current = show;
      Animated.timing(reveal, {
        toValue: show ? 1 : 0,
        duration: 200,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }).start();
    },
    [reveal]
  );

  const handleContentSizeChange = useCallback((_w: number, h: number) => {
    if (h < lastContentHeight.current) ignoreScrollUntil.current = Date.now() + 400;
    lastContentHeight.current = h;
  }, []);

  const handleCollapsibleLayout = (e: LayoutChangeEvent) => {
    setCollapsibleHeight(e.nativeEvent.layout.height);
  };

  const { data: topics = [] } = useQuery({
    queryKey: ['topics'],
    queryFn: () => apiClient.listTopics(),
    staleTime: 1000 * 60 * 30,
  });

  const { data: localSubscriptions = [], isFetched: subsFetched } = useQuery({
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

  const activeSection = useMemo(
    () => (activeCategoryKey ? sections.find((s) => s.key === activeCategoryKey) ?? null : null),
    [activeCategoryKey, sections]
  );

  const activeSubscription = useMemo(
    () =>
      activeSourceId
        ? localSubscriptions.find((s) => s.source_id === activeSourceId) ?? null
        : null,
    [activeSourceId, localSubscriptions]
  );

  // Gracefully fall back to Home if the selected feed or category was deleted/disabled
  const effectiveSourceId =
    activeSourceId && (!subsFetched || activeSubscription !== null) ? activeSourceId : null;
  const effectiveCategoryKey =
    activeCategoryKey && (!subsFetched || activeSection !== null) ? activeCategoryKey : null;

  const activeCategorySourceIds = useMemo(
    () =>
      view === 'home' && activeSection && effectiveCategoryKey && !effectiveSourceId
        ? activeSection.feeds.map((f) => f.sourceId)
        : null,
    [view, activeSection, effectiveCategoryKey, effectiveSourceId]
  );

  const effectiveFilter: 'unread' | 'bookmarked' | 'read' =
    view === 'saved' ? 'bookmarked' : view === 'read' ? 'read' : 'unread';

  const pageKey = `${view}|${effectiveCategoryKey ?? ''}|${effectiveSourceId ?? ''}`;

  // Offline-first: UI reads strictly from local expo-sqlite (<50ms instant launch)
  const { data: articles = [], isLoading } = useQuery({
    queryKey: [
      'local-articles',
      effectiveFilter,
      effectiveCategoryKey,
      activeCategorySourceIds,
      effectiveSourceId,
      debouncedQuery,
    ],
    queryFn: () =>
      queryLocalArticles({
        filter: effectiveFilter,
        sourceId: view === 'home' ? effectiveSourceId : null,
        sourceIds: activeCategorySourceIds,
        searchQuery: debouncedQuery,
        limit: 250,
      }),
    staleTime: 0,
  });

  const handleRestoreScroll = useCallback(
    (offset: number) => {
      lastScrollY.current = offset;
      ignoreScrollUntil.current = Date.now() + 250;
      setRevealed(offset <= collapsibleHeight);
    },
    [collapsibleHeight, setRevealed]
  );

  const transition = useStaggeredPageTransition({
    pageKey,
    items: articles,
    isLoading,
    listRef,
    onRestoreScroll: handleRestoreScroll,
  });

  const recordScrollOffset = transition.recordScrollOffset;
  const handleScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      const y = e.nativeEvent.contentOffset.y;
      recordScrollOffset(y);
      const dy = y - lastScrollY.current;
      lastScrollY.current = y;
      if (Date.now() < ignoreScrollUntil.current && y > 0) return;
      if (y <= 0) setRevealed(true);
      else if (dy > SCROLL_DELTA && y > collapsibleHeight) setRevealed(false);
      else if (dy < -SCROLL_DELTA) setRevealed(true);
    },
    [collapsibleHeight, recordScrollOffset, setRevealed]
  );

  const isEmptyList = transition.displayedItems.length === 0;
  const listContentContainerStyle = useMemo(
    () => [
      isEmptyList ? styles.emptyContainer : styles.listContent,
      { paddingTop: collapsibleHeight },
    ],
    [isEmptyList, collapsibleHeight]
  );

  const handleOpenArticle = useCallback(
    (id: string) => {
      router.push(`/article/${id}`);
    },
    [router]
  );

  const renderArticleItem = useCallback(
    ({ item, index }: { item: Article; index: number }) => (
      <ArticleListRow
        article={item}
        index={index}
        colors={colors}
        onPress={handleOpenArticle}
        controller={transition.controller}
      />
    ),
    [colors, handleOpenArticle, transition.controller]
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
    if (effectiveSourceId && activeSubscription) {
      return activeSubscription.custom_name || activeSubscription.title;
    }
    if (effectiveCategoryKey && activeSection) return activeSection.label;
    if (effectiveCategoryKey) {
      const topic = topics.find((t) => t.id === effectiveCategoryKey);
      if (topic) return topic.label;
      return effectiveCategoryKey;
    }
    return 'FeedMe';
  }, [view, effectiveSourceId, activeSubscription, activeSection, effectiveCategoryKey, topics]);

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

  const handleCloseSidebar = useCallback(() => {
    setIsSidebarOpen(false);
  }, []);

  const handleSidebarClosed = useCallback(() => {
    if (pendingSettingsRef.current) {
      pendingSettingsRef.current = false;
      router.push('/settings');
    }
  }, [router]);

  const handleOpenSettings = useCallback(() => {
    pendingSettingsRef.current = true;
    setIsSidebarOpen(false);
  }, []);

  const selectHome = useCallback(() => {
    setView('home');
    setActiveCategoryKey(null);
    setActiveSourceId(null);
    setIsSidebarOpen(false);
  }, []);

  const selectSaved = useCallback(() => {
    setView((prev) => {
      if (prev === 'saved') return 'home';
      setActiveCategoryKey(null);
      setActiveSourceId(null);
      return 'saved';
    });
    setIsSidebarOpen(false);
  }, []);

  const selectRead = useCallback(() => {
    setView((prev) => {
      if (prev === 'read') return 'home';
      setActiveCategoryKey(null);
      setActiveSourceId(null);
      return 'read';
    });
    setIsSidebarOpen(false);
  }, []);

  const selectCategory = useCallback((sectionKey: string) => {
    setView('home');
    setActiveCategoryKey(sectionKey);
    setActiveSourceId(null);
    setIsSidebarOpen(false);
  }, []);

  const selectFeed = useCallback((sourceId: string) => {
    setView('home');
    setActiveCategoryKey(null);
    setActiveSourceId(sourceId);
    setIsSidebarOpen(false);
  }, []);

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
          articleCount={transition.displayedItems.length}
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
          {transition.showInitialLoader ? (
            <View style={styles.center}>
              <ActivityIndicator color={colors.accent} />
            </View>
          ) : (
            <View
              style={styles.safe}
              pointerEvents={transition.isTransitioning ? 'none' : 'auto'}
            >
              <FlatList
                ref={listRef}
                data={transition.displayedItems}
                extraData={transition.controller}
                keyExtractor={keyExtractor}
                contentContainerStyle={listContentContainerStyle}
                showsVerticalScrollIndicator={false}
                keyboardShouldPersistTaps="handled"
                keyboardDismissMode="on-drag"
                scrollEnabled={!transition.isTransitioning}
                scrollEventThrottle={16}
                initialNumToRender={10}
                maxToRenderPerBatch={10}
                updateCellsBatchingPeriod={30}
                windowSize={9}
                onScroll={handleScroll}
                onContentSizeChange={handleContentSizeChange}
                viewabilityConfig={VIEWABILITY_CONFIG}
                onViewableItemsChanged={transition.onViewableItemsChanged}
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
                  <StaggeredTransitionItem index={0} controller={transition.controller}>
                    {debouncedQuery ? (
                      <EmptyState
                        icon="search-outline"
                        title="No Matching Articles"
                        message={`No articles matched "${debouncedQuery}".`}
                        actionLabel="Clear Search"
                        onAction={() => setSearchQuery('')}
                      />
                    ) : view === 'saved' ? (
                      <EmptyState
                        icon="bookmark-outline"
                        title="No Bookmarks Yet"
                        message="Bookmark articles while reading to save them here for later."
                      />
                    ) : view === 'read' ? (
                      <EmptyState
                        icon="checkmark-done-outline"
                        title="No Reading History Yet"
                        message="Articles you read will appear here."
                      />
                    ) : (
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
                    )}
                  </StaggeredTransitionItem>
                }
              />
            </View>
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
              onSearchChange={setSearchQuery}
            />
          </Animated.View>
        </View>
      </SafeAreaView>

      <Sidebar
        visible={isSidebarOpen}
        onClose={handleCloseSidebar}
        onClosed={handleSidebarClosed}
        sections={sections}
        view={view}
        activeCategoryKey={effectiveCategoryKey}
        activeSourceId={effectiveSourceId}
        onSelectHome={selectHome}
        onSelectSaved={selectSaved}
        onSelectRead={selectRead}
        onSelectCategory={selectCategory}
        onSelectFeed={selectFeed}
        onOpenSettings={handleOpenSettings}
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
