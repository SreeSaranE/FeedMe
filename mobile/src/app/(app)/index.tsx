import React, { useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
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

import { ArticleCard } from '../../components/ArticleCard';
import { EmptyState } from '../../components/EmptyState';
import { queryLocalArticles } from '../../db/database';
import { useSync } from '../../sync/SyncProvider';
import { radius, spacing, type, useTheme } from '../../theme';

type FeedFilter = 'all' | 'unread' | 'bookmarked';

export default function FeedHomeScreen() {
  const { colors } = useTheme();
  const router = useRouter();
  const { isSyncing, isOffline, syncError, syncNow } = useSync();

  const [filter, setFilter] = useState<FeedFilter>('all');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  const trimmedQuery = searchQuery.trim();

  // Offline-first: UI reads strictly from local expo-sqlite (<50ms instant launch)
  const { data: articles = [], isLoading } = useQuery({
    queryKey: ['local-articles', filter, trimmedQuery],
    queryFn: () => queryLocalArticles({ filter, searchQuery: trimmedQuery, limit: 250 }),
    staleTime: 0,
  });

  const statusText = isOffline
    ? 'Offline — showing cached articles'
    : isSyncing
      ? 'Syncing latest digests...'
      : syncError
        ? 'Sync paused — pull to retry'
        : null;

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { borderBottomColor: colors.separator }]}>
        <Text style={[type.headline, { color: colors.text }]}>FeedMe</Text>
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

      {isLoading ? (
        <View style={styles.center}>
          <ActivityIndicator color={colors.accent} />
        </View>
      ) : (
        <FlatList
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
