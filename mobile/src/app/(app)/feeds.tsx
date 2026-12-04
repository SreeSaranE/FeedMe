import React, { useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { EmptyState } from '../../components/EmptyState';
import { apiClient } from '../../sync/apiClient';
import { useSync } from '../../sync/SyncProvider';
import { radius, spacing, type, useTheme } from '../../theme';

export default function ManageFeedsScreen() {
  const { colors } = useTheme();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { syncNow } = useSync();

  const [customUrl, setCustomUrl] = useState('');
  const [urlError, setUrlError] = useState<string | null>(null);

  const { data: subscriptions = [], isLoading } = useQuery({
    queryKey: ['subscriptions'],
    queryFn: () => apiClient.listSubscriptions(),
  });

  const addMutation = useMutation({
    mutationFn: (url: string) => apiClient.addCustomFeed(url),
    onSuccess: () => {
      setCustomUrl('');
      setUrlError(null);
      queryClient.invalidateQueries({ queryKey: ['subscriptions'] });
      queryClient.invalidateQueries({ queryKey: ['local-articles'] });
      syncNow().catch(() => undefined);
    },
    onError: (err) => {
      setUrlError(err instanceof Error ? err.message : 'Invalid RSS URL.');
    },
  });

  const toggleMutation = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      apiClient.updateSubscription(id, { is_enabled: enabled }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['subscriptions'] });
      queryClient.invalidateQueries({ queryKey: ['local-articles'] });
      syncNow().catch(() => undefined);
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => apiClient.deleteSubscription(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['subscriptions'] });
      queryClient.invalidateQueries({ queryKey: ['local-articles'] });
      syncNow().catch(() => undefined);
    },
  });

  const handleAdd = () => {
    const cleaned = customUrl.trim();
    if (!cleaned) return;
    setUrlError(null);
    addMutation.mutate(cleaned);
  };

  const confirmDelete = (id: string, title: string) => {
    Alert.alert('Remove Feed', `Unsubscribe from ${title}?`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Remove', style: 'destructive', onPress: () => deleteMutation.mutate(id) },
    ]);
  };

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { borderBottomColor: colors.separator }]}>
        <Pressable onPress={() => router.back()} hitSlop={10} accessibilityLabel="Go back">
          <Ionicons name="arrow-back" size={22} color={colors.text} />
        </Pressable>
        <Text style={[type.headline, { color: colors.text }]}>Manage Feeds</Text>
        <View style={{ width: 22 }} />
      </View>

      <View style={[styles.addSection, { borderBottomColor: colors.separator }]}>
        <View style={styles.addRow}>
          <TextInput
            value={customUrl}
            onChangeText={setCustomUrl}
            placeholder="https://example.com/feed.xml"
            placeholderTextColor={colors.textTertiary}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            style={[styles.input, { backgroundColor: colors.surface, color: colors.text }]}
          />
          <Pressable
            onPress={handleAdd}
            disabled={addMutation.isPending || !customUrl.trim()}
            style={[
              styles.addButton,
              {
                backgroundColor: colors.accent,
                opacity: addMutation.isPending || !customUrl.trim() ? 0.5 : 1,
              },
            ]}
          >
            {addMutation.isPending ? (
              <ActivityIndicator color={colors.onAccent} size="small" />
            ) : (
              <Text style={[type.label, { color: colors.onAccent }]}>Add</Text>
            )}
          </Pressable>
        </View>
        {urlError ? (
          <Text style={[type.caption, { color: colors.danger }]}>{urlError}</Text>
        ) : null}
      </View>

      {isLoading ? (
        <View style={styles.center}>
          <ActivityIndicator color={colors.accent} />
        </View>
      ) : (
        <FlatList
          data={subscriptions}
          keyExtractor={(item) => item.subscription_id}
          contentContainerStyle={subscriptions.length === 0 ? styles.emptyContainer : styles.list}
          renderItem={({ item }) => {
            const title = item.custom_name || item.source.title;
            return (
              <View style={[styles.subRow, { borderBottomColor: colors.separator }]}>
                <View style={styles.subInfo}>
                  <Text style={[type.label, { color: colors.text }]} numberOfLines={1}>
                    {title}
                  </Text>
                  <Text style={[type.caption, { color: colors.textSecondary }]} numberOfLines={1}>
                    {item.source.canonical_url}
                  </Text>
                </View>
                <Switch
                  value={item.is_enabled}
                  onValueChange={(enabled) =>
                    toggleMutation.mutate({ id: item.subscription_id, enabled })
                  }
                />
                <Pressable
                  onPress={() => confirmDelete(item.subscription_id, title)}
                  hitSlop={8}
                  accessibilityLabel={`Remove ${title}`}
                >
                  <Ionicons name="trash-outline" size={18} color={colors.textTertiary} />
                </Pressable>
              </View>
            );
          }}
          ListEmptyComponent={
            <EmptyState
              icon="logo-rss"
              title="No Subscriptions"
              message="Add a custom RSS URL above to start receiving AI digests."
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
  addSection: {
    padding: spacing.md,
    gap: spacing.xs + 2,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  addRow: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  input: {
    flex: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
    borderRadius: radius.md,
    fontSize: 14,
  },
  addButton: {
    paddingHorizontal: spacing.md,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  list: {
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.xl,
  },
  emptyContainer: {
    flexGrow: 1,
  },
  subRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm + 4,
    paddingVertical: spacing.sm + 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  subInfo: {
    flex: 1,
    gap: 2,
  },
});
