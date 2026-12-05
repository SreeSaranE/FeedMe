import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  ToastAndroid,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as Clipboard from 'expo-clipboard';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { useAuth } from '../../auth/AuthContext';
import { CategoryPicker } from '../../components/CategoryPicker';
import { EmptyState } from '../../components/EmptyState';
import {
  createCustomCategory,
  deleteCustomCategory,
  getSubscriptionCategoryMap,
  listCustomCategories,
  renameCustomCategory,
  setSubscriptionCategory,
} from '../../db/database';
import { apiClient } from '../../sync/apiClient';
import { useSync } from '../../sync/SyncProvider';
import { createFeedToggleQueue, type FeedToggleQueue } from '../../features/feeds/toggleQueue';
import { radius, spacing, type, useTheme } from '../../theme';
import type { CustomCategory, SubscriptionItem, TopicItem } from '../../types';
import { getFeedLogoUrl } from '../../utils/feedLogo';
import { areFeedUrlsEqual, normalizeFeedUrl } from '../../utils/url';

const DEFAULT_CATEGORY = 'Default';
const MAX_TOPICS = 10;

type TabKey = 'feeds' | 'categories';

function safeIconName(name: string): keyof typeof Ionicons.glyphMap {
  if (name in Ionicons.glyphMap) {
    return name as keyof typeof Ionicons.glyphMap;
  }
  return 'pricetag-outline';
}

export default function ManageFeedsScreen() {
  const { colors, scheme } = useTheme();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { profile, refreshProfile } = useAuth();
  const { syncNow } = useSync();

  const [activeTab, setActiveTab] = useState<TabKey>('feeds');
  const [optimisticEnabled, setOptimisticEnabled] = useState<Record<string, boolean>>({});
  const isMountedRef = useRef(true);
  const syncNowRef = useRef(syncNow);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    syncNowRef.current = syncNow;
  }, [syncNow]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  // Add Feed form state
  const [showAdd, setShowAdd] = useState(false);
  const [feedName, setFeedName] = useState('');
  const [feedUrl, setFeedUrl] = useState('');
  const [feedCategory, setFeedCategory] = useState(DEFAULT_CATEGORY);
  const [isCreatingAddCat, setIsCreatingAddCat] = useState(false);
  const [newAddCatName, setNewAddCatName] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Edit Feed modal state
  const [editingSub, setEditingSub] = useState<SubscriptionItem | null>(null);
  const [editFeedName, setEditFeedName] = useState('');
  const [editFeedCategory, setEditFeedCategory] = useState(DEFAULT_CATEGORY);
  const [isCreatingEditCat, setIsCreatingEditCat] = useState(false);
  const [newEditCatName, setNewEditCatName] = useState('');

  // Categories tab state
  const [newCategoryInput, setNewCategoryInput] = useState('');
  const [editingCatId, setEditingCatId] = useState<string | null>(null);
  const [editingCatName, setEditingCatName] = useState('');
  const [selectedTopicsDraft, setSelectedTopicsDraft] = useState<string[] | null>(null);
  const [topicLimitHit, setTopicLimitHit] = useState(false);

  const { data: subscriptions = [], isLoading: subsLoading } = useQuery({
    queryKey: ['subscriptions'],
    queryFn: () => apiClient.listSubscriptions(),
  });

  const { data: topics = [] } = useQuery({
    queryKey: ['topics'],
    queryFn: () => apiClient.listTopics(),
    staleTime: 1000 * 60 * 30,
  });

  const { data: customCategories = [] } = useQuery({
    queryKey: ['custom-categories'],
    queryFn: () => listCustomCategories(),
    staleTime: 0,
  });

  const { data: categoryOverrides = {} } = useQuery({
    queryKey: ['subscription-categories'],
    queryFn: () => getSubscriptionCategoryMap(),
    staleTime: 0,
  });

  const topicLabelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const t of topics) map.set(t.id, t.label);
    return map;
  }, [topics]);

  const curatedTopicLabels = useMemo(
    () => topics.map((t) => t.label),
    [topics]
  );

  // Resolve effective category label for a subscription
  const getEffectiveCategory = (sub: SubscriptionItem): string => {
    const override = categoryOverrides[sub.subscription_id]?.trim();
    if (override) return override;
    if (sub.source.default_topic_id) {
      return topicLabelById.get(sub.source.default_topic_id) ?? sub.source.default_topic_id;
    }
    return DEFAULT_CATEGORY;
  };

  // Available categories for dropdowns: Default + curated topics + custom categories + any override
  const availableCategories = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    const pushUnique = (label: string) => {
      const cleaned = label.trim();
      if (!cleaned) return;
      const lower = cleaned.toLowerCase();
      if (seen.has(lower)) return;
      seen.add(lower);
      list.push(cleaned);
    };

    pushUnique(DEFAULT_CATEGORY);
    for (const t of [...topics].sort((a, b) => a.sort_order - b.sort_order)) {
      pushUnique(t.label);
    }
    for (const c of customCategories) {
      pushUnique(c.name);
    }
    for (const val of Object.values(categoryOverrides)) {
      pushUnique(val);
    }
    return list;
  }, [topics, customCategories, categoryOverrides]);

  const effectiveSubscriptions = useMemo(
    () =>
      subscriptions.map((sub) => {
        const override = optimisticEnabled[sub.subscription_id];
        return override === undefined || override === sub.is_enabled
          ? sub
          : { ...sub, is_enabled: override };
      }),
    [subscriptions, optimisticEnabled]
  );

  // Group subscriptions by their effective category
  const groupedFeeds = useMemo(() => {
    const map = new Map<string, SubscriptionItem[]>();
    for (const sub of effectiveSubscriptions) {
      const cat = getEffectiveCategory(sub);
      const list = map.get(cat) ?? [];
      list.push(sub);
      map.set(cat, list);
    }
    const keys = Array.from(map.keys()).sort((a, b) => {
      if (a === DEFAULT_CATEGORY) return -1;
      if (b === DEFAULT_CATEGORY) return 1;
      return a.localeCompare(b);
    });
    return keys.map((category) => ({
      category,
      feeds: (map.get(category) ?? []).sort((a, b) =>
        (a.custom_name || a.source.title).localeCompare(b.custom_name || b.source.title)
      ),
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveSubscriptions, categoryOverrides, topicLabelById]);

  const invalidateAllFeedData = () => {
    queryClient.invalidateQueries({ queryKey: ['subscriptions'] });
    queryClient.invalidateQueries({ queryKey: ['local-subscriptions'] });
    queryClient.invalidateQueries({ queryKey: ['local-articles'] });
    queryClient.invalidateQueries({ queryKey: ['local-unread-counts'] });
    queryClient.invalidateQueries({ queryKey: ['subscription-categories'] });
    queryClient.invalidateQueries({ queryKey: ['custom-categories'] });
  };

  // Resolve and persist category name if user created a new custom category inline
  const resolveAndEnsureCategory = async (
    selectedCat: string,
    creatingNew: boolean,
    newCatInput: string
  ): Promise<string> => {
    const raw = creatingNew
      ? newCatInput.trim() || DEFAULT_CATEGORY
      : selectedCat.trim() || DEFAULT_CATEGORY;

    const existingMatch = availableCategories.find(
      (c) => c.toLowerCase() === raw.toLowerCase()
    );
    const resolved = existingMatch ?? raw;

    const isCurated = curatedTopicLabels.some(
      (label) => label.toLowerCase() === resolved.toLowerCase()
    );
    if (resolved !== DEFAULT_CATEGORY && !isCurated) {
      await createCustomCategory(resolved);
    }
    return resolved;
  };

  const resetAddForm = () => {
    Keyboard.dismiss();
    setFeedName('');
    setFeedUrl('');
    setFeedCategory(DEFAULT_CATEGORY);
    setIsCreatingAddCat(false);
    setNewAddCatName('');
  };

  // Mutations: Feeds
  const addFeedMutation = useMutation({
    mutationFn: async () => {
      const normalized = normalizeFeedUrl(feedUrl);
      if (!normalized) {
        throw new Error('Please enter an RSS feed URL.');
      }
      const duplicate = subscriptions.find((s) =>
        areFeedUrlsEqual(s.source.canonical_url, normalized)
      );
      if (duplicate) {
        const dupCat = getEffectiveCategory(duplicate);
        const dupName = duplicate.custom_name || duplicate.source.title;
        throw new Error(`This RSS link already exists in "${dupCat}" as "${dupName}".`);
      }

      const created = await apiClient.addCustomFeed(
        normalized,
        feedName.trim() || undefined
      );
      const resolvedCat = await resolveAndEnsureCategory(
        feedCategory,
        isCreatingAddCat,
        newAddCatName
      );
      await setSubscriptionCategory(
        created.subscription_id,
        resolvedCat === DEFAULT_CATEGORY ? null : resolvedCat
      );
      return created;
    },
    onSuccess: () => {
      resetAddForm();
      setShowAdd(false);
      invalidateAllFeedData();
      refreshProfile().catch(() => undefined);
      syncNow().catch(() => undefined);
    },
    onError: (err) => {
      Alert.alert(
        'Could Not Add Feed',
        err instanceof Error ? err.message : 'Unable to add RSS feed.'
      );
    },
  });

  const editFeedMutation = useMutation({
    mutationFn: async () => {
      if (!editingSub) return;
      const trimmedName = editFeedName.trim();
      const currentName = editingSub.custom_name || editingSub.source.title;
      if (trimmedName && trimmedName !== currentName) {
        await apiClient.updateSubscription(editingSub.subscription_id, {
          custom_name: trimmedName,
        });
      }

      const resolvedCat = await resolveAndEnsureCategory(
        editFeedCategory,
        isCreatingEditCat,
        newEditCatName
      );
      const defaultTopicLabel = editingSub.source.default_topic_id
        ? topicLabelById.get(editingSub.source.default_topic_id)
        : null;

      // Clear override if matching the feed's built-in default topic or Default with no topic
      if (
        (defaultTopicLabel && resolvedCat.toLowerCase() === defaultTopicLabel.toLowerCase()) ||
        (!defaultTopicLabel && resolvedCat === DEFAULT_CATEGORY)
      ) {
        await setSubscriptionCategory(editingSub.subscription_id, null);
      } else {
        await setSubscriptionCategory(editingSub.subscription_id, resolvedCat);
      }
    },
    onSuccess: () => {
      setEditingSub(null);
      setIsCreatingEditCat(false);
      setNewEditCatName('');
      invalidateAllFeedData();
      syncNow().catch(() => undefined);
    },
    onError: (err) => {
      Alert.alert(
        'Update Failed',
        err instanceof Error ? err.message : 'Unable to update feed.'
      );
    },
  });

  const toggleQueueRef = useRef<FeedToggleQueue | null>(null);

  const handleToggleFeed = useCallback(
    (sub: SubscriptionItem, enabled: boolean) => {
      if (toggleQueueRef.current === null) {
        toggleQueueRef.current = createFeedToggleQueue<SubscriptionItem>({
          updateRemote: (id, nextEnabled) =>
            apiClient.updateSubscription(id, { is_enabled: nextEnabled }),
          getResultEnabled: (updated) => updated.is_enabled,
          onOptimisticChange: (id, nextEnabled) => {
            if (!isMountedRef.current) return;
            setOptimisticEnabled((prev) => {
              if (nextEnabled === undefined) {
                if (!(id in prev)) return prev;
                const next = { ...prev };
                delete next[id];
                return next;
              }
              if (prev[id] === nextEnabled) return prev;
              return { ...prev, [id]: nextEnabled };
            });
          },
          onConfirmed: (id, updated, isSettled) => {
            queryClient.setQueryData<SubscriptionItem[]>(['subscriptions'], (prev) =>
              prev?.map((item) => (item.subscription_id === id ? updated : item))
            );
            if (isSettled) {
              syncNowRef.current().catch(() => undefined);
            }
          },
          onReverted: (id, confirmedEnabled, err) => {
            queryClient.setQueryData<SubscriptionItem[]>(['subscriptions'], (prev) =>
              prev?.map((item) =>
                item.subscription_id === id && item.is_enabled !== confirmedEnabled
                  ? { ...item, is_enabled: confirmedEnabled }
                  : item
              )
            );
            Alert.alert(
              'Update Failed',
              err instanceof Error ? err.message : 'Unable to update feed status.'
            );
          },
        });
      }

      const serverSub = subscriptions.find((item) => item.subscription_id === sub.subscription_id);
      toggleQueueRef.current.toggle(
        sub.subscription_id,
        enabled,
        serverSub?.is_enabled ?? sub.is_enabled
      );
    },
    [queryClient, subscriptions]
  );

  const deleteFeedMutation = useMutation({
    mutationFn: async (id: string) => {
      await apiClient.deleteSubscription(id);
      await setSubscriptionCategory(id, null);
    },
    onSuccess: () => {
      invalidateAllFeedData();
      refreshProfile().catch(() => undefined);
      syncNow().catch(() => undefined);
    },
    onError: (err) => {
      Alert.alert(
        'Remove Failed',
        err instanceof Error ? err.message : 'Unable to remove feed.'
      );
    },
  });

  // Mutations: Categories
  const createCategoryMutation = useMutation({
    mutationFn: async (rawName: string) => {
      const trimmed = rawName.trim();
      if (!trimmed) throw new Error('Enter a category name.');
      if (trimmed.toLowerCase() === DEFAULT_CATEGORY.toLowerCase()) {
        throw new Error('"Default" is a reserved category name.');
      }
      const isCurated = curatedTopicLabels.some(
        (label) => label.toLowerCase() === trimmed.toLowerCase()
      );
      if (isCurated) {
        throw new Error(`"${trimmed}" already exists as a curated topic.`);
      }
      const existingCustom = customCategories.find(
        (c) => c.name.toLowerCase() === trimmed.toLowerCase()
      );
      if (existingCustom) {
        throw new Error(`Category "${existingCustom.name}" already exists.`);
      }
      return createCustomCategory(trimmed);
    },
    onSuccess: () => {
      Keyboard.dismiss();
      setNewCategoryInput('');
      invalidateAllFeedData();
    },
    onError: (err) => {
      Alert.alert('Category Error', err instanceof Error ? err.message : 'Unable to create category.');
    },
  });

  const renameCategoryMutation = useMutation({
    mutationFn: async ({ id, name }: { id: string; name: string }) => {
      const trimmed = name.trim();
      if (!trimmed) throw new Error('Category name cannot be empty.');
      if (trimmed.toLowerCase() === DEFAULT_CATEGORY.toLowerCase()) {
        throw new Error('"Default" is a reserved category name.');
      }
      const isCurated = curatedTopicLabels.some(
        (label) => label.toLowerCase() === trimmed.toLowerCase()
      );
      if (isCurated) {
        throw new Error(`"${trimmed}" already exists as a curated topic.`);
      }
      return renameCustomCategory(id, trimmed);
    },
    onSuccess: () => {
      Keyboard.dismiss();
      setEditingCatId(null);
      setEditingCatName('');
      invalidateAllFeedData();
    },
    onError: (err) => {
      Alert.alert('Rename Failed', err instanceof Error ? err.message : 'Unable to rename category.');
    },
  });

  const deleteCategoryMutation = useMutation({
    mutationFn: (id: string) => deleteCustomCategory(id),
    onSuccess: () => {
      invalidateAllFeedData();
    },
    onError: (err) => {
      Alert.alert(
        'Delete Failed',
        err instanceof Error ? err.message : 'Unable to delete category.'
      );
    },
  });

  // Mutations: Curated Topics
  const currentSelectedTopics = selectedTopicsDraft ?? profile?.selected_topics ?? [];
  const topicsDirty =
    selectedTopicsDraft !== null &&
    (selectedTopicsDraft.length !== (profile?.selected_topics?.length ?? 0) ||
      selectedTopicsDraft.some((id) => !(profile?.selected_topics ?? []).includes(id)));

  const saveTopicsMutation = useMutation({
    mutationFn: async (topicIds: string[]) => {
      if (topicIds.length === 0) {
        throw new Error('Select at least 1 topic.');
      }
      await apiClient.replaceMyTopics(topicIds, true);
      await refreshProfile();
    },
    onSuccess: () => {
      setSelectedTopicsDraft(null);
      setTopicLimitHit(false);
      invalidateAllFeedData();
      syncNow().catch(() => undefined);
    },
    onError: (err) => {
      Alert.alert('Could Not Save Topics', err instanceof Error ? err.message : 'Please try again.');
    },
  });

  const handleToggleTopic = (topicId: string) => {
    const base = selectedTopicsDraft ?? profile?.selected_topics ?? [];
    if (base.includes(topicId)) {
      if (base.length <= 1) {
        Alert.alert('Minimum 1 Topic', 'Keep at least one topic selected.');
        return;
      }
      setTopicLimitHit(false);
      setSelectedTopicsDraft(base.filter((id) => id !== topicId));
    } else if (base.length >= MAX_TOPICS) {
      setTopicLimitHit(true);
    } else {
      setTopicLimitHit(false);
      setSelectedTopicsDraft([...base, topicId]);
    }
  };

  const copyFeedUrl = async (id: string, url: string) => {
    await Clipboard.setStringAsync(url);
    setCopiedId(id);
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      if (isMountedRef.current) {
        setCopiedId((prev) => (prev === id ? null : prev));
      }
    }, 2000);
    if (Platform.OS === 'android') {
      ToastAndroid.show('Feed URL copied', ToastAndroid.SHORT);
    }
  };

  const openEditFeed = (sub: SubscriptionItem) => {
    setEditingSub(sub);
    setEditFeedName(sub.custom_name || sub.source.title);
    setEditFeedCategory(getEffectiveCategory(sub));
    setIsCreatingEditCat(false);
    setNewEditCatName('');
  };

  const confirmDeleteFeed = (sub: SubscriptionItem) => {
    const title = sub.custom_name || sub.source.title;
    Alert.alert('Remove Feed', `Unsubscribe from "${title}"?`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Remove',
        style: 'destructive',
        onPress: () => deleteFeedMutation.mutate(sub.subscription_id),
      },
    ]);
  };

  const confirmDeleteCategory = (cat: CustomCategory, feedCount: number) => {
    const detail =
      feedCount > 0
        ? `Delete "${cat.name}"? ${feedCount} assigned feed${feedCount === 1 ? '' : 's'} will return to Default.`
        : `Delete "${cat.name}"?`;
    Alert.alert('Delete Category', detail, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: () => deleteCategoryMutation.mutate(cat.id),
      },
    ]);
  };

  const enabledCount = effectiveSubscriptions.filter((s) => s.is_enabled).length;

  const inputStyle = [
    type.body,
    styles.input,
    { backgroundColor: colors.grouped, color: colors.text },
  ];

  const cardStyle = [
    styles.card,
    { backgroundColor: colors.card, borderColor: colors.separator },
    scheme === 'light' && styles.cardShadow,
  ];

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: colors.grouped }]}>
      <View
        style={[
          styles.header,
          { borderBottomColor: colors.separator, backgroundColor: colors.background },
        ]}
      >
        <Pressable onPress={() => router.back()} hitSlop={10} accessibilityLabel="Go back">
          <Ionicons name="arrow-back" size={22} color={colors.text} />
        </Pressable>
        <Text style={[type.headline, { color: colors.text }]}>Manage Feeds</Text>
        <View style={{ width: 22 }} />
      </View>

      {/* Segmented control: Feeds | Categories */}
      <View
        style={[
          styles.segmentWrapper,
          { backgroundColor: colors.background, borderBottomColor: colors.separator },
        ]}
      >
        <View style={[styles.segmentBar, { backgroundColor: colors.surface }]}>
          {(['feeds', 'categories'] as TabKey[]).map((tab) => {
            const active = activeTab === tab;
            return (
              <Pressable
                key={tab}
                onPress={() => setActiveTab(tab)}
                style={[
                  styles.segmentButton,
                  active && { backgroundColor: colors.card },
                ]}
              >
                <Text
                  style={[
                    type.label,
                    { color: active ? colors.text : colors.textSecondary },
                  ]}
                >
                  {tab === 'feeds' ? 'Feeds' : 'Categories'}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={styles.safe}
      >
        {activeTab === 'feeds' ? (
          <ScrollView
            contentContainerStyle={styles.page}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            <View style={styles.sectionHeaderRow}>
              <Text style={[type.caption, styles.sectionLabel, { color: colors.textSecondary }]}>
                {`FEEDS (${enabledCount}/${subscriptions.length})`}
              </Text>
              <Pressable
                onPress={() => {
                  if (showAdd) {
                    resetAddForm();
                    setShowAdd(false);
                  } else {
                    setShowAdd(true);
                  }
                }}
                hitSlop={8}
                accessibilityRole="button"
              >
                <Text style={[type.label, { color: colors.accent }]}>
                  {showAdd ? 'Cancel' : 'Add'}
                </Text>
              </Pressable>
            </View>

            {showAdd ? (
              <View style={[...cardStyle, styles.addCard]}>
                <View style={styles.addForm}>
                  <TextInput
                    style={inputStyle}
                    placeholder="Name (optional)"
                    placeholderTextColor={colors.textTertiary}
                    value={feedName}
                    onChangeText={setFeedName}
                  />
                  <TextInput
                    style={inputStyle}
                    placeholder="https://example.com/feed.xml"
                    placeholderTextColor={colors.textTertiary}
                    value={feedUrl}
                    onChangeText={setFeedUrl}
                    autoCapitalize="none"
                    autoCorrect={false}
                    keyboardType="url"
                  />

                  <CategoryPicker
                    categories={availableCategories}
                    value={feedCategory}
                    isCreatingNew={isCreatingAddCat}
                    newCategoryName={newAddCatName}
                    onSelectCategory={(cat) => {
                      setFeedCategory(cat);
                      setIsCreatingAddCat(false);
                      setNewAddCatName('');
                    }}
                    onStartCreateNew={() => setIsCreatingAddCat(true)}
                    onChangeNewCategoryName={setNewAddCatName}
                  />

                  <Pressable
                    onPress={() => addFeedMutation.mutate()}
                    disabled={addFeedMutation.isPending || !feedUrl.trim()}
                    style={({ pressed }) => [
                      styles.primaryButton,
                      {
                        backgroundColor: colors.accent,
                        opacity:
                          addFeedMutation.isPending || !feedUrl.trim() || pressed ? 0.6 : 1,
                      },
                    ]}
                  >
                    {addFeedMutation.isPending ? (
                      <View style={styles.validatingRow}>
                        <ActivityIndicator size="small" color={colors.onAccent} />
                        <Text style={[type.label, { color: colors.onAccent }]}>
                          Checking feed…
                        </Text>
                      </View>
                    ) : (
                      <Text style={[type.label, { color: colors.onAccent }]}>Add Feed</Text>
                    )}
                  </Pressable>
                </View>
              </View>
            ) : null}

            {subsLoading ? (
              <View style={styles.center}>
                <ActivityIndicator color={colors.accent} />
              </View>
            ) : groupedFeeds.length === 0 ? (
              <EmptyState
                icon="logo-rss"
                title="No Subscriptions"
                message="Tap Add above to subscribe to an RSS feed or pick topics in Categories."
              />
            ) : (
              groupedFeeds.map((group) => (
                <View key={group.category} style={styles.categoryGroup}>
                  <Text
                    style={[type.caption, styles.categoryLabel, { color: colors.textSecondary }]}
                  >
                    {group.category.toUpperCase()}
                  </Text>
                  <View style={cardStyle}>
                    {group.feeds.map((sub, idx) => {
                      const title = sub.custom_name || sub.source.title;
                      const logoUrl = getFeedLogoUrl({
                        iconUrl: sub.source.icon_url,
                        url: sub.source.site_url || sub.source.canonical_url,
                      });
                      return (
                        <React.Fragment key={sub.subscription_id}>
                          {idx > 0 ? (
                            <View
                              style={[styles.separator, { backgroundColor: colors.separator }]}
                            />
                          ) : null}
                          <View style={styles.feedRow}>
                            {logoUrl ? (
                              <Image
                                source={{ uri: logoUrl }}
                                style={styles.feedLogo}
                                contentFit="contain"
                                transition={100}
                              />
                            ) : null}
                            <Pressable
                              style={({ pressed }) => [
                                styles.feedInfo,
                                pressed && { opacity: 0.7 },
                              ]}
                              onPress={() => openEditFeed(sub)}
                              onLongPress={() =>
                                copyFeedUrl(sub.subscription_id, sub.source.canonical_url)
                              }
                              delayLongPress={350}
                              accessibilityRole="button"
                              accessibilityLabel={`Edit ${title}`}
                              accessibilityHint="Tap to edit, long press to copy feed URL"
                            >
                              <Text
                                style={[
                                  type.body,
                                  { color: sub.is_enabled ? colors.text : colors.textSecondary },
                                ]}
                                numberOfLines={1}
                              >
                                {title}
                              </Text>
                              {copiedId === sub.subscription_id ? (
                                <Text
                                  style={[type.caption, { color: colors.accent }]}
                                  numberOfLines={1}
                                >
                                  Copied to clipboard
                                </Text>
                              ) : (
                                <Text
                                  style={[type.caption, { color: colors.textTertiary }]}
                                  numberOfLines={1}
                                >
                                  {sub.source.canonical_url}
                                </Text>
                              )}
                            </Pressable>
                            <Pressable
                              onPress={() => openEditFeed(sub)}
                              hitSlop={8}
                              accessibilityRole="button"
                              accessibilityLabel={`Edit ${title}`}
                            >
                              <Ionicons
                                name="create-outline"
                                size={19}
                                color={colors.textSecondary}
                              />
                            </Pressable>
                            <Switch
                              value={sub.is_enabled}
                              onValueChange={(enabled) => handleToggleFeed(sub, enabled)}
                              trackColor={{ false: colors.separator, true: colors.accent }}
                            />
                            <Pressable
                              onPress={() => confirmDeleteFeed(sub)}
                              hitSlop={8}
                              accessibilityRole="button"
                              accessibilityLabel={`Remove ${title}`}
                            >
                              <Ionicons
                                name="trash-outline"
                                size={19}
                                color={colors.textSecondary}
                              />
                            </Pressable>
                          </View>
                        </React.Fragment>
                      );
                    })}
                  </View>
                </View>
              ))
            )}
          </ScrollView>
        ) : (
          <ScrollView
            contentContainerStyle={styles.page}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            {/* Custom Categories CRUD */}
            <Text style={[type.caption, styles.sectionLabel, { color: colors.textSecondary }]}>
              CUSTOM CATEGORIES
            </Text>
            <View style={[...cardStyle, styles.addCard]}>
              <View style={styles.createCatRow}>
                <TextInput
                  style={[
                    type.body,
                    styles.input,
                    styles.flexInput,
                    { backgroundColor: colors.grouped, color: colors.text },
                  ]}
                  placeholder="New category name"
                  placeholderTextColor={colors.textTertiary}
                  value={newCategoryInput}
                  onChangeText={setNewCategoryInput}
                  returnKeyType="done"
                  onSubmitEditing={() => {
                    if (newCategoryInput.trim()) {
                      createCategoryMutation.mutate(newCategoryInput);
                    }
                  }}
                />
                <Pressable
                  onPress={() => createCategoryMutation.mutate(newCategoryInput)}
                  disabled={createCategoryMutation.isPending || !newCategoryInput.trim()}
                  style={({ pressed }) => [
                    styles.inlineAddBtn,
                    {
                      backgroundColor: colors.accent,
                      opacity:
                        createCategoryMutation.isPending || !newCategoryInput.trim() || pressed
                          ? 0.5
                          : 1,
                    },
                  ]}
                >
                  <Text style={[type.label, { color: colors.onAccent }]}>Add</Text>
                </Pressable>
              </View>
            </View>

            {customCategories.length > 0 ? (
              <View style={[...cardStyle, styles.addCard]}>
                {customCategories.map((cat, idx) => {
                  const assignedCount = Object.values(categoryOverrides).filter(
                    (name) => name.toLowerCase() === cat.name.toLowerCase()
                  ).length;
                  const isEditing = editingCatId === cat.id;

                  return (
                    <React.Fragment key={cat.id}>
                      {idx > 0 ? (
                        <View
                          style={[styles.separator, { backgroundColor: colors.separator }]}
                        />
                      ) : null}
                      <View style={styles.catRow}>
                        {isEditing ? (
                          <View style={styles.renameRow}>
                            <TextInput
                              style={[
                                type.body,
                                styles.input,
                                styles.flexInput,
                                { backgroundColor: colors.grouped, color: colors.text },
                              ]}
                              value={editingCatName}
                              onChangeText={setEditingCatName}
                              autoFocus
                              returnKeyType="done"
                              onSubmitEditing={() =>
                                renameCategoryMutation.mutate({
                                  id: cat.id,
                                  name: editingCatName,
                                })
                              }
                            />
                            <Pressable
                              onPress={() =>
                                renameCategoryMutation.mutate({
                                  id: cat.id,
                                  name: editingCatName,
                                })
                              }
                              hitSlop={8}
                              accessibilityLabel="Save category name"
                            >
                              <Ionicons name="checkmark" size={22} color={colors.accent} />
                            </Pressable>
                            <Pressable
                              onPress={() => {
                                setEditingCatId(null);
                                setEditingCatName('');
                              }}
                              hitSlop={8}
                              accessibilityLabel="Cancel rename"
                            >
                              <Ionicons name="close" size={22} color={colors.textSecondary} />
                            </Pressable>
                          </View>
                        ) : (
                          <>
                            <View style={styles.feedInfo}>
                              <Text style={[type.body, { color: colors.text }]} numberOfLines={1}>
                                {cat.name}
                              </Text>
                              <Text style={[type.caption, { color: colors.textTertiary }]}>
                                {assignedCount} feed{assignedCount === 1 ? '' : 's'}
                              </Text>
                            </View>
                            <Pressable
                              onPress={() => {
                                setEditingCatId(cat.id);
                                setEditingCatName(cat.name);
                              }}
                              hitSlop={8}
                              accessibilityLabel={`Rename ${cat.name}`}
                            >
                              <Ionicons
                                name="create-outline"
                                size={19}
                                color={colors.textSecondary}
                              />
                            </Pressable>
                            <Pressable
                              onPress={() => confirmDeleteCategory(cat, assignedCount)}
                              hitSlop={8}
                              accessibilityLabel={`Delete ${cat.name}`}
                            >
                              <Ionicons
                                name="trash-outline"
                                size={19}
                                color={colors.textSecondary}
                              />
                            </Pressable>
                          </>
                        )}
                      </View>
                    </React.Fragment>
                  );
                })}
              </View>
            ) : (
              <Text
                style={[type.caption, styles.helperText, { color: colors.textSecondary }]}
              >
                No custom categories yet. Create one above or while adding a feed.
              </Text>
            )}

            {/* Curated Topics */}
            <View style={[styles.sectionHeaderRow, styles.topicsHeader]}>
              <Text style={[type.caption, styles.sectionLabel, { color: colors.textSecondary }]}>
                CURATED TOPICS
              </Text>
              {topicsDirty ? (
                <Pressable
                  onPress={() => saveTopicsMutation.mutate(currentSelectedTopics)}
                  disabled={saveTopicsMutation.isPending}
                  hitSlop={8}
                >
                  <Text style={[type.label, { color: colors.accent }]}>
                    {saveTopicsMutation.isPending ? 'Saving…' : 'Save'}
                  </Text>
                </Pressable>
              ) : null}
            </View>
            <View style={cardStyle}>
              <View style={styles.topicsBody}>
                <Text style={[type.caption, { color: colors.textSecondary }]}>
                  Selected topics auto-subscribe you to curated feeds. Your custom feeds are kept.
                </Text>
                <View style={styles.topicsGrid}>
                  {topics.map((topic: TopicItem) => {
                    const selected = currentSelectedTopics.includes(topic.id);
                    return (
                      <Pressable
                        key={topic.id}
                        onPress={() => handleToggleTopic(topic.id)}
                        style={[
                          styles.topicChip,
                          {
                            backgroundColor: selected ? colors.accent : colors.grouped,
                            borderColor: selected ? colors.accent : colors.separator,
                          },
                        ]}
                      >
                        <Ionicons
                          name={safeIconName(topic.icon)}
                          size={15}
                          color={selected ? colors.onAccent : colors.textSecondary}
                        />
                        <Text
                          style={[
                            type.caption,
                            {
                              color: selected ? colors.onAccent : colors.text,
                              fontWeight: '500',
                            },
                          ]}
                        >
                          {topic.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
                <Text
                  style={[
                    type.caption,
                    { color: topicLimitHit ? colors.danger : colors.textSecondary },
                  ]}
                >
                  {topicLimitHit
                    ? `You can pick up to ${MAX_TOPICS} topics. Remove one to add another.`
                    : `${currentSelectedTopics.length}/${MAX_TOPICS} selected`}
                </Text>
              </View>
            </View>
          </ScrollView>
        )}
      </KeyboardAvoidingView>

      {/* Edit Feed Modal */}
      <Modal
        visible={Boolean(editingSub)}
        transparent
        animationType="fade"
        onRequestClose={() => setEditingSub(null)}
      >
        <View style={styles.modalBackdrop}>
          <KeyboardAvoidingView
            behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
            style={styles.modalCenter}
          >
            <View
              style={[
                styles.modalCard,
                { backgroundColor: colors.card, borderColor: colors.separator },
              ]}
            >
              <View style={styles.modalHeader}>
                <Text style={[type.headline, { color: colors.text }]}>Edit Feed</Text>
                <Pressable onPress={() => setEditingSub(null)} hitSlop={8}>
                  <Ionicons name="close" size={22} color={colors.textSecondary} />
                </Pressable>
              </View>

              <Text style={[type.caption, { color: colors.textTertiary }]} numberOfLines={1}>
                {editingSub?.source.canonical_url}
              </Text>

              <TextInput
                style={inputStyle}
                placeholder="Feed name"
                placeholderTextColor={colors.textTertiary}
                value={editFeedName}
                onChangeText={setEditFeedName}
              />

              <CategoryPicker
                categories={availableCategories}
                value={editFeedCategory}
                isCreatingNew={isCreatingEditCat}
                newCategoryName={newEditCatName}
                onSelectCategory={(cat) => {
                  setEditFeedCategory(cat);
                  setIsCreatingEditCat(false);
                  setNewEditCatName('');
                }}
                onStartCreateNew={() => setIsCreatingEditCat(true)}
                onChangeNewCategoryName={setNewEditCatName}
              />

              <View style={styles.modalActions}>
                <Pressable
                  onPress={() => setEditingSub(null)}
                  style={[styles.modalBtn, { backgroundColor: colors.grouped }]}
                >
                  <Text style={[type.label, { color: colors.text }]}>Cancel</Text>
                </Pressable>
                <Pressable
                  onPress={() => editFeedMutation.mutate()}
                  disabled={editFeedMutation.isPending}
                  style={[
                    styles.modalBtn,
                    {
                      backgroundColor: colors.accent,
                      opacity: editFeedMutation.isPending ? 0.6 : 1,
                    },
                  ]}
                >
                  {editFeedMutation.isPending ? (
                    <ActivityIndicator size="small" color={colors.onAccent} />
                  ) : (
                    <Text style={[type.label, { color: colors.onAccent }]}>Save</Text>
                  )}
                </Pressable>
              </View>
            </View>
          </KeyboardAvoidingView>
        </View>
      </Modal>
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
  segmentWrapper: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  segmentBar: {
    flexDirection: 'row',
    padding: 3,
    borderRadius: radius.sm + 2,
  },
  segmentButton: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: spacing.xs + 3,
    borderRadius: radius.sm,
  },
  page: {
    paddingHorizontal: spacing.md,
    paddingTop: spacing.md,
    paddingBottom: spacing.xl * 2,
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.sm,
  },
  sectionLabel: {
    fontWeight: '500',
    letterSpacing: 0.5,
    marginLeft: spacing.xs,
  },
  card: {
    borderRadius: radius.md,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  cardShadow: {
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.05,
    shadowRadius: 3,
    elevation: 1,
  },
  addCard: {
    marginBottom: spacing.md,
  },
  addForm: {
    gap: spacing.sm,
    padding: spacing.md,
  },
  input: {
    height: 44,
    paddingHorizontal: spacing.md,
    borderRadius: radius.sm,
    borderCurve: 'continuous',
  },
  flexInput: {
    flex: 1,
  },
  primaryButton: {
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.sm,
    borderCurve: 'continuous',
  },
  validatingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  categoryGroup: {
    marginBottom: spacing.md,
  },
  categoryLabel: {
    fontWeight: '500',
    letterSpacing: 0.5,
    marginBottom: spacing.sm,
    marginLeft: spacing.xs,
  },
  separator: {
    height: StyleSheet.hairlineWidth,
    marginLeft: spacing.md,
  },
  feedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm + 2,
    paddingVertical: spacing.sm + 2,
    paddingHorizontal: spacing.md,
  },
  feedLogo: {
    width: 20,
    height: 20,
    borderRadius: 4,
  },
  feedInfo: {
    flex: 1,
    gap: 2,
  },
  center: {
    paddingVertical: spacing.xl,
    alignItems: 'center',
    justifyContent: 'center',
  },
  createCatRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    padding: spacing.md,
  },
  inlineAddBtn: {
    height: 44,
    paddingHorizontal: spacing.md,
    borderRadius: radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  catRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.sm + 4,
    paddingHorizontal: spacing.md,
  },
  renameRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  helperText: {
    marginLeft: spacing.xs,
    marginBottom: spacing.md,
  },
  topicsHeader: {
    marginTop: spacing.md,
  },
  topicsBody: {
    padding: spacing.md,
    gap: spacing.md,
  },
  topicsGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  topicChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
    paddingHorizontal: spacing.sm + 4,
    paddingVertical: spacing.xs + 4,
    borderRadius: radius.full,
    borderWidth: StyleSheet.hairlineWidth,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.45)',
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
  },
  modalCenter: {
    width: '100%',
  },
  modalCard: {
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.md,
    gap: spacing.sm + 2,
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  modalActions: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  modalBtn: {
    flex: 1,
    height: 44,
    borderRadius: radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
