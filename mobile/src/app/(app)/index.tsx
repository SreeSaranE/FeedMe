import React, { useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  PanResponder,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { useQuery } from '@tanstack/react-query';

import { useAuth } from '../../auth/AuthContext';
import { ArticleCard } from '../../components/ArticleCard';
import { EmptyState } from '../../components/EmptyState';
import { Sidebar } from '../../components/sidebar/Sidebar';
import {
  queryLocalArticles,
  queryLocalSubscriptions,
  queryLocalUnreadCountsBySource,
} from '../../db/database';
import { buildSidebarSections } from '../../features/sidebar/sections';
import { apiClient } from '../../sync/apiClient';
import { useSync } from '../../sync/SyncProvider';
import { radius, spacing, type, useTheme } from '../../theme';
import type { Article } from '../../types';

type FeedFilter = 'all' | 'unread' | 'bookmarked';
type SidebarView = 'home' | 'saved' | 'read';

export default function FeedHomeScreen() {
  const { colors } = useTheme();
  const router = useRouter();
  const { profile } = useAuth();
  const { isSyncing, isOffline, syncError, syncNow } = useSync();

  const listRef = useRef<FlatList<Article>>(null);
  const pendingSettingsRef = useRef(false);

  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [view, setView] = useState<SidebarView>('home');
  const [activeTopicId, setActiveTopicId] = useState<string | null>(null);
  const [activeSourceId, setActiveSourceId] = useState<string | null>(null);
  const [activeSourceName, setActiveSourceName] = useState<string | null>(null);

  const [filter, setFilter] = useState<FeedFilter>('all');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  const trimmedQuery = searchQuery.trim();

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

  const sections = useMemo(
    () =>
      buildSidebarSections(
        topics,
        profile?.selected_topics ?? [],
        localSubscriptions,
        unreadBySource
      ),
    [topics, profile?.selected_topics, localSubscriptions, unreadBySource]
  );

  const effectiveFilter: 'all' | 'unread' | 'bookmarked' | 'read' =
    view === 'saved' ? 'bookmarked' : view === 'read' ? 'read' : filter;

  // Offline-first: UI reads strictly from local expo-sqlite (<50ms instant launch)
  const { data: articles = [], isLoading } = useQuery({
    queryKey: [
      'local-articles',
      effectiveFilter,
      activeTopicId,
      activeSourceId,
      trimmedQuery,
    ],
    queryFn: () =>
      queryLocalArticles({
        filter: effectiveFilter,
        topicId: view === 'home' ? activeTopicId : null,
        sourceId: view === 'home' ? activeSourceId : null,
        searchQuery: trimmedQuery,
        limit: 250,
      }),
    staleTime: 0,
  });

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

  // Swiping left-to-right across the feed screen opens the sidebar
  const openPanResponder = useMemo(() => {
    return PanResponder.create({
      onStartShouldSetPanResponder: () => false,
      onStartShouldSetPanResponderCapture: () => false,
      onMoveShouldSetPanResponderCapture: () => false,
      onMoveShouldSetPanResponder: (_, gestureState) => {
        if (isSidebarOpen) return false;
        return (
          gestureState.dx > 20 &&
          Math.abs(gestureState.dx) > Math.abs(gestureState.dy) * 1.5
        );
      },
      onPanResponderGrant: () => {
        setIsSidebarOpen(true);
      },
    });
  }, [isSidebarOpen]);

  const resetListPosition = () => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  };

  const selectHome = () => {
    resetListPosition();
    setView('home');
    setActiveTopicId(null);
    setActiveSourceId(null);
    setActiveSourceName(null);
    if (filter === 'bookmarked') setFilter('all');
    setIsSidebarOpen(false);
  };

  const selectSaved = () => {
    resetListPosition();
    if (view === 'saved') {
      setView('home');
      setFilter('all');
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
      setFilter('all');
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
    if (filter === 'bookmarked') setFilter('all');
    setIsSidebarOpen(false);
  };

  const selectFeed = (sourceId: string, feedName: string) => {
    resetListPosition();
    setView('home');
    setActiveTopicId(null);
    setActiveSourceId(sourceId);
    setActiveSourceName(feedName);
    if (filter === 'bookmarked') setFilter('all');
    setIsSidebarOpen(false);
  };

  const statusText = isOffline
    ? 'Offline — showing cached articles'
    : isSyncing
      ? 'Syncing latest digests...'
      : syncError
        ? 'Sync paused — pull to retry'
        : null;

  return (
    <View style={[styles.safe, { backgroundColor: colors.background }]} {...openPanResponder.panHandlers}>
      <SafeAreaView style={[styles.safe, { backgroundColor: colors.background }]}>
        <View style={[styles.header, { borderBottomColor: colors.separator }]}>
          <View style={styles.headerLeft}>
            <Pressable
              onPress={() => setIsSidebarOpen(true)}
              accessibilityRole="button"
              accessibilityLabel="Open menu"
              hitSlop={10}
            >
              <Ionicons name="menu-outline" size={24} color={colors.text} />
            </Pressable>
            <Text style={[type.headline, styles.headerTitle, { color: colors.text }]} numberOfLines={1}>
              {navbarTitle}
            </Text>
          </View>
          <View style={styles.headerActions}>
            <Pressable
              onPress={() => {
                setSearchOpen((prev) => !prev);
                if (searchOpen) setSearchQuery('');
              }}
              accessibilityLabel="Toggle search"
              hitSlop={10}
            >
              <Ionicons
                name={searchOpen ? 'close' : 'search-outline'}
                size={22}
                color={colors.text}
              />
            </Pressable>
            <Pressable
              onPress={() => router.push('/feeds')}
              accessibilityLabel="Manage feeds"
              hitSlop={10}
            >
              <Ionicons name="add-circle-outline" size={22} color={colors.text} />
            </Pressable>
            <Pressable
              onPress={() => router.push('/settings')}
              accessibilityLabel="Open settings"
              hitSlop={10}
            >
              <Ionicons name="settings-outline" size={22} color={colors.text} />
            </Pressable>
          </View>
        </View>

        {statusText ? (
          <View style={[styles.statusBanner, { backgroundColor: colors.surface }]}>
            {isSyncing ? <ActivityIndicator size="small" color={colors.accent} /> : null}
            <Text style={[type.caption, { color: colors.textSecondary }]}>{statusText}</Text>
          </View>
        ) : null}

        {searchOpen ? (
          <View style={[styles.searchRow, { borderBottomColor: colors.separator }]}>
            <TextInput
              value={searchQuery}
              onChangeText={setSearchQuery}
              placeholder="Search cached summaries..."
              placeholderTextColor={colors.textTertiary}
              autoFocus
              returnKeyType="search"
              style={[styles.searchInput, { backgroundColor: colors.surface, color: colors.text }]}
            />
          </View>
        ) : null}

        {view === 'home' ? (
          <View style={[styles.filterRow, { borderBottomColor: colors.separator }]}>
            {(['all', 'unread', 'bookmarked'] as FeedFilter[]).map((key) => {
              const active = filter === key;
              const label = key === 'all' ? 'All' : key === 'unread' ? 'Unread' : 'Saved';
              return (
                <Pressable
                  key={key}
                  onPress={() => setFilter(key)}
                  style={[
                    styles.filterChip,
                    { backgroundColor: active ? colors.accent : colors.surface },
                  ]}
                >
                  <Text style={[type.caption, { color: active ? colors.onAccent : colors.text }]}>
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {isLoading ? (
          <View style={styles.center}>
            <ActivityIndicator color={colors.accent} />
          </View>
        ) : (
          <FlatList
            ref={listRef}
            data={articles}
            keyExtractor={(item) => item.id}
            contentContainerStyle={articles.length === 0 ? styles.emptyContainer : styles.listContent}
            renderItem={({ item }) => (
              <ArticleCard
                article={item}
                onPress={(id) => router.push(`/article/${id}`)}
              />
            )}
            refreshControl={
              <RefreshControl
                refreshing={isSyncing}
                onRefresh={() => {
                  void syncNow();
                }}
                tintColor={colors.accent}
              />
            }
            ListEmptyComponent={
              <EmptyState
                icon={isOffline ? 'cloud-offline-outline' : 'newspaper-outline'}
                title={isOffline ? 'No Cached Articles' : 'No Articles Yet'}
                message={
                  isOffline
                    ? 'Connect to the internet once to download your AI digests.'
                    : 'Pull down to sync or manage your feed subscriptions.'
                }
                actionLabel={isOffline ? undefined : 'Sync Now'}
                onAction={isOffline ? undefined : () => void syncNow()}
              />
            }
          />
        )}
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
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm + 4,
    marginRight: spacing.sm,
  },
  headerTitle: {
    flexShrink: 1,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  statusBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.xs + 2,
    paddingHorizontal: spacing.md,
  },
  searchRow: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  searchInput: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    fontSize: 15,
  },
  filterRow: {
    flexDirection: 'row',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  filterChip: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
    borderRadius: radius.full,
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
