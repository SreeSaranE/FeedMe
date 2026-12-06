import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  BackHandler,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  SectionList,
  StyleSheet,
  Text,
  ToastAndroid,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as Clipboard from 'expo-clipboard';
import { Ionicons } from '@expo/vector-icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { useAuth } from '../../auth/AuthContext';
import { EmptyState } from '../../components/EmptyState';
import {
  createCustomCategory,
  deleteCustomCategory,
  getSubscriptionCategoryMap,
  listCustomCategories,
  renameCustomCategory,
  setSubscriptionCategory,
} from '../../db/database';
import {
  AddFeedCard,
  AddFeedPayload,
  DEFAULT_CATEGORY,
} from '../../features/feeds/AddFeedCard';
import { CategoriesTab } from '../../features/feeds/CategoriesTab';
import { EditFeedModal, EditFeedPayload } from '../../features/feeds/EditFeedModal';
import { FeedRow } from '../../features/feeds/FeedRow';
import { createFeedToggleQueue, FeedToggleQueue } from '../../features/feeds/toggleQueue';
import { MAX_TOPICS } from '../../features/onboarding/topicsCatalog';
import { apiClient } from '../../sync/apiClient';
import { useSync } from '../../sync/SyncProvider';
import { fonts, radius, spacing, type, useTheme } from '../../theme';
import { CustomCategory, SubscriptionItem } from '../../types';
import { areFeedUrlsEqual, normalizeFeedUrl } from '../../utils/url';

type TabKey = 'feeds' | 'categories';

interface FeedSection {
  title: string;
  data: SubscriptionItem[];
}

export default function ManageFeedsScreen() {
  const { colors, scheme } = useTheme();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { profile, refreshProfile } = useAuth();
  const { syncNow } = useSync();

  const [activeTab, setActiveTab] = useState<TabKey>('feeds');
  const [optimisticEnabled, setOptimisticEnabled] = useState<Record<string, boolean>>({});
  const [showAdd, setShowAdd] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [editingSub, setEditingSub] = useState<SubscriptionItem | null>(null);
  const [selectedTopicsDraft, setSelectedTopicsDraft] = useState<string[] | null>(null);
  const [topicLimitHit, setTopicLimitHit] = useState(false);

  const isMountedRef = useRef(true);
  const syncNowRef = useRef(syncNow);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toggleQueueRef = useRef<FeedToggleQueue | null>(null);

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

  const curatedTopicLabels = useMemo(() => topics.map((t) => t.label), [topics]);

  const getEffectiveCategory = useCallback(
    (sub: SubscriptionItem): string => {
      const override = categoryOverrides[sub.subscription_id]?.trim();
      if (override) return override;
      if (sub.source.default_topic_id) {
        return topicLabelById.get(sub.source.default_topic_id) ?? sub.source.default_topic_id;
      }
      return DEFAULT_CATEGORY;
    },
    [categoryOverrides, topicLabelById]
  );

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

  const feedSections = useMemo<FeedSection[]>(() => {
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
    return keys.map((title) => ({
      title,
      data: (map.get(title) ?? []).sort((a, b) =>
        (a.custom_name || a.source.title).localeCompare(b.custom_name || b.source.title)
      ),
    }));
  }, [effectiveSubscriptions, getEffectiveCategory]);

  // Narrow invalidation for local-only category changes (avoids refetching remote subscriptions)
  const invalidateLocalCategories = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: ['subscription-categories'] });
    queryClient.invalidateQueries({ queryKey: ['custom-categories'] });
    queryClient.invalidateQueries({ queryKey: ['local-articles'] });
  }, [queryClient]);

  const invalidateSubscriptionsAndLocal = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: ['subscriptions'] });
    queryClient.invalidateQueries({ queryKey: ['local-subscriptions'] });
    queryClient.invalidateQueries({ queryKey: ['local-articles'] });
    queryClient.invalidateQueries({ queryKey: ['local-unread-counts'] });
    queryClient.invalidateQueries({ queryKey: ['subscription-categories'] });
    queryClient.invalidateQueries({ queryKey: ['custom-categories'] });
  }, [queryClient]);

  const resolveAndEnsureCategory = async (
    selectedCat: string,
    creatingNew: boolean,
    newCatInput: string
  ): Promise<string> => {
    if (creatingNew && !newCatInput.trim()) {
      throw new Error('Enter a name for the new category.');
    }
    const raw = creatingNew
      ? newCatInput.trim()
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

  // Mutations: Feeds
  const addFeedMutation = useMutation({
    mutationFn: async ({
      payload,
    }: {
      payload: AddFeedPayload;
      onSuccessReset: () => void;
    }) => {
      const normalized = normalizeFeedUrl(payload.url);
      if (!normalized) {
        throw new Error('Please enter an RSS feed URL.');
      }
      if (payload.isCreatingCategory && !payload.newCategoryName.trim()) {
        throw new Error('Enter a name for the new category.');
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
        payload.name.trim() || undefined
      );
      const resolvedCat = await resolveAndEnsureCategory(
        payload.category,
        payload.isCreatingCategory,
        payload.newCategoryName
      );
      await setSubscriptionCategory(
        created.subscription_id,
        resolvedCat === DEFAULT_CATEGORY ? null : resolvedCat
      );
      return created;
    },
    onSuccess: (_data, variables) => {
      variables.onSuccessReset();
      setShowAdd(false);
      invalidateSubscriptionsAndLocal();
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
    mutationFn: async (payload: EditFeedPayload) => {
      if (payload.isCreatingCategory && !payload.newCategoryName.trim()) {
        throw new Error('Enter a name for the new category.');
      }
      const trimmedName = payload.name.trim();
      const currentName = payload.sub.custom_name || payload.sub.source.title;
      let renamedRemote = false;
      if (!trimmedName && payload.sub.custom_name) {
        await apiClient.updateSubscription(payload.sub.subscription_id, {
          custom_name: null,
        });
        renamedRemote = true;
      } else if (trimmedName && trimmedName !== currentName) {
        await apiClient.updateSubscription(payload.sub.subscription_id, {
          custom_name: trimmedName,
        });
        renamedRemote = true;
      }

      const resolvedCat = await resolveAndEnsureCategory(
        payload.category,
        payload.isCreatingCategory,
        payload.newCategoryName
      );
      const defaultTopicLabel = payload.sub.source.default_topic_id
        ? topicLabelById.get(payload.sub.source.default_topic_id)
        : null;

      if (
        (defaultTopicLabel && resolvedCat.toLowerCase() === defaultTopicLabel.toLowerCase()) ||
        (!defaultTopicLabel && resolvedCat === DEFAULT_CATEGORY)
      ) {
        await setSubscriptionCategory(payload.sub.subscription_id, null);
      } else {
        await setSubscriptionCategory(payload.sub.subscription_id, resolvedCat);
      }
      return { renamedRemote };
    },
    onSuccess: ({ renamedRemote }) => {
      setEditingSub(null);
      if (renamedRemote) {
        invalidateSubscriptionsAndLocal();
        syncNow().catch(() => undefined);
      } else {
        invalidateLocalCategories();
      }
    },
    onError: (err) => {
      Alert.alert(
        'Update Failed',
        err instanceof Error ? err.message : 'Unable to update feed.'
      );
    },
  });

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
            if (isMountedRef.current) {
              Alert.alert(
                'Update Failed',
                err instanceof Error ? err.message : 'Unable to update feed status.'
              );
            }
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

  useEffect(() => {
    return () => {
      toggleQueueRef.current?.dispose();
      toggleQueueRef.current = null;
    };
  }, []);

  const deleteFeedMutation = useMutation({
    mutationFn: async (id: string) => {
      toggleQueueRef.current?.cancel(id);
      await apiClient.deleteSubscription(id);
      await setSubscriptionCategory(id, null);
    },
    onSuccess: () => {
      invalidateSubscriptionsAndLocal();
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
    mutationFn: async ({
      rawName,
    }: {
      rawName: string;
      onSuccessReset: () => void;
    }) => {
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
    onSuccess: (_data, variables) => {
      Keyboard.dismiss();
      variables.onSuccessReset();
      invalidateLocalCategories();
    },
    onError: (err) => {
      Alert.alert('Category Error', err instanceof Error ? err.message : 'Unable to create category.');
    },
  });

  const renameCategoryMutation = useMutation({
    mutationFn: async ({
      id,
      name,
    }: {
      id: string;
      name: string;
      onSuccessReset: () => void;
    }) => {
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
    onSuccess: (_data, variables) => {
      Keyboard.dismiss();
      variables.onSuccessReset();
      invalidateLocalCategories();
    },
    onError: (err) => {
      Alert.alert('Rename Failed', err instanceof Error ? err.message : 'Unable to rename category.');
    },
  });

  const deleteCategoryMutation = useMutation({
    mutationFn: (id: string) => deleteCustomCategory(id),
    onSuccess: () => {
      invalidateLocalCategories();
    },
    onError: (err) => {
      Alert.alert(
        'Delete Failed',
        err instanceof Error ? err.message : 'Unable to delete category.'
      );
    },
  });

  // Curated Topics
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
      invalidateSubscriptionsAndLocal();
      syncNow().catch(() => undefined);
    },
    onError: (err) => {
      Alert.alert('Could Not Save Topics', err instanceof Error ? err.message : 'Please try again.');
    },
  });

  const handleToggleTopic = useCallback(
    (topicId: string) => {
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
    },
    [selectedTopicsDraft, profile?.selected_topics]
  );

  // Warn before discarding unsaved Curated Topics draft on Back
  const handleBack = useCallback(() => {
    if (!topicsDirty) {
      router.back();
      return;
    }
    Alert.alert(
      'Unsaved Topics',
      'You have unsaved curated topic changes. Discard them and leave?',
      [
        { text: 'Keep Editing', style: 'cancel' },
        {
          text: 'Discard',
          style: 'destructive',
          onPress: () => {
            setSelectedTopicsDraft(null);
            router.back();
          },
        },
      ]
    );
  }, [topicsDirty, router]);

  useEffect(() => {
    if (!showAdd && !topicsDirty) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (showAdd) {
        Keyboard.dismiss();
        setShowAdd(false);
        return true;
      }
      if (topicsDirty) {
        handleBack();
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [showAdd, topicsDirty, handleBack]);

  const copyFeedUrl = useCallback(async (id: string, url: string) => {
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
  }, []);

  const openEditFeed = useCallback((sub: SubscriptionItem) => {
    setEditingSub(sub);
  }, []);

  const confirmDeleteFeed = useCallback(
    (sub: SubscriptionItem) => {
      const title = sub.custom_name || sub.source.title;
      Alert.alert('Remove Feed', `Unsubscribe from "${title}"?`, [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Remove',
          style: 'destructive',
          onPress: () => deleteFeedMutation.mutate(sub.subscription_id),
        },
      ]);
    },
    [deleteFeedMutation]
  );

  const confirmDeleteCategory = useCallback(
    (cat: CustomCategory, feedCount: number) => {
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
    },
    [deleteCategoryMutation]
  );

  const enabledCount = effectiveSubscriptions.filter((s) => s.is_enabled).length;

  const renderFeedItem = useCallback(
    ({ item, index, section }: { item: SubscriptionItem; index: number; section: FeedSection }) => {
      const isFirst = index === 0;
      const isLast = index === section.data.length - 1;
      return (
        <View
          style={[
            styles.cardItem,
            {
              backgroundColor: colors.card,
              borderColor: colors.separator,
            },
            isFirst && styles.cardItemFirst,
            isLast && styles.cardItemLast,
            scheme === 'light' && isLast && styles.cardShadow,
          ]}
        >
          {index > 0 ? (
            <View style={[styles.separator, { backgroundColor: colors.separator }]} />
          ) : null}
          <FeedRow
            sub={item}
            copied={copiedId === item.subscription_id}
            onEdit={openEditFeed}
            onCopyUrl={copyFeedUrl}
            onToggle={handleToggleFeed}
            onDelete={confirmDeleteFeed}
          />
        </View>
      );
    },
    [colors.card, colors.separator, scheme, copiedId, openEditFeed, copyFeedUrl, handleToggleFeed, confirmDeleteFeed]
  );

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: colors.background }]}>
      <View
        style={[
          styles.header,
          { borderBottomColor: colors.separator, backgroundColor: colors.background },
        ]}
      >
        <Pressable
          onPress={handleBack}
          style={styles.headerBackBtn}
          accessibilityRole="button"
          accessibilityLabel="Go back"
        >
          <Ionicons name="arrow-back" size={22} color={colors.text} />
        </Pressable>
        <Text style={[type.headline, { color: colors.text }]}>Manage Feeds</Text>
        <View style={styles.headerSpacer} />
      </View>

      {/* Segmented control: Feeds | Categories */}
      <View
        style={[
          styles.segmentWrapper,
          { backgroundColor: colors.background, borderBottomColor: colors.separator },
        ]}
      >
        <View style={[styles.segmentBar, { backgroundColor: colors.surface }]} accessibilityRole="tablist">
          {(['feeds', 'categories'] as TabKey[]).map((tab) => {
            const active = activeTab === tab;
            const tabLabel = tab === 'feeds' ? 'Feeds' : 'Categories';
            return (
              <Pressable
                key={tab}
                onPress={() => setActiveTab(tab)}
                accessibilityRole="tab"
                accessibilityLabel={tabLabel}
                accessibilityState={{ selected: active }}
                style={[styles.segmentButton, active && { backgroundColor: colors.card }]}
              >
                <Text
                  style={[
                    type.label,
                    { color: active ? colors.text : colors.textSecondary },
                  ]}
                >
                  {tabLabel}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={[styles.safe, { backgroundColor: colors.grouped }]}
      >
        {activeTab === 'feeds' ? (
          <SectionList
            sections={subsLoading ? [] : feedSections}
            keyExtractor={(item) => item.subscription_id}
            renderItem={renderFeedItem}
            renderSectionHeader={({ section }) => (
              <Text
                style={[type.caption, styles.categoryLabel, { color: colors.textSecondary }]}
              >
                {section.title.toUpperCase()}
              </Text>
            )}
            renderSectionFooter={() => <View style={styles.sectionSpacer} />}
            stickySectionHeadersEnabled={false}
            contentContainerStyle={styles.page}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            showsVerticalScrollIndicator={false}
            ListHeaderComponent={
              <>
                <View style={styles.sectionHeaderRow}>
                  <Text style={[type.caption, styles.sectionLabel, { color: colors.textSecondary }]}>
                    {`FEEDS (${enabledCount}/${subscriptions.length})`}
                  </Text>
                  <Pressable
                    onPress={() => {
                      if (showAdd) {
                        Keyboard.dismiss();
                        setShowAdd(false);
                      } else {
                        setShowAdd(true);
                      }
                    }}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={showAdd ? 'Cancel adding feed' : 'Add feed'}
                  >
                    <Text style={[type.label, { color: colors.accent }]}>
                      {showAdd ? 'Cancel' : 'Add'}
                    </Text>
                  </Pressable>
                </View>

                {showAdd ? (
                  <AddFeedCard
                    availableCategories={availableCategories}
                    isPending={addFeedMutation.isPending}
                    onSubmit={(payload, onSuccessReset) =>
                      addFeedMutation.mutate({ payload, onSuccessReset })
                    }
                  />
                ) : null}
              </>
            }
            ListEmptyComponent={
              subsLoading ? (
                <View style={styles.center}>
                  <ActivityIndicator color={colors.accent} />
                </View>
              ) : (
                <EmptyState
                  icon="logo-rss"
                  title="No Subscriptions"
                  message="Tap Add above to subscribe to an RSS feed or pick topics in Categories."
                />
              )
            }
          />
        ) : (
          <CategoriesTab
            customCategories={customCategories}
            categoryOverrides={categoryOverrides}
            topics={topics}
            currentSelectedTopics={currentSelectedTopics}
            topicsDirty={topicsDirty}
            topicLimitHit={topicLimitHit}
            isCreatingCategory={createCategoryMutation.isPending}
            isSavingTopics={saveTopicsMutation.isPending}
            onCreateCategory={(rawName, onSuccessReset) =>
              createCategoryMutation.mutate({ rawName, onSuccessReset })
            }
            onRenameCategory={(id, name, onSuccessReset) =>
              renameCategoryMutation.mutate({ id, name, onSuccessReset })
            }
            onDeleteCategory={confirmDeleteCategory}
            onToggleTopic={handleToggleTopic}
            onSaveTopics={() => saveTopicsMutation.mutate(currentSelectedTopics)}
          />
        )}
      </KeyboardAvoidingView>

      <EditFeedModal
        sub={editingSub}
        initialCategory={editingSub ? getEffectiveCategory(editingSub) : DEFAULT_CATEGORY}
        availableCategories={availableCategories}
        isPending={editFeedMutation.isPending}
        onClose={() => setEditingSub(null)}
        onSave={(payload) => editFeedMutation.mutate(payload)}
      />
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
  headerBackBtn: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerSpacer: {
    width: 44,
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
    minHeight: 38,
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
    fontFamily: fonts.medium,
    letterSpacing: 0.5,
    marginLeft: spacing.xs,
  },
  categoryLabel: {
    fontFamily: fonts.medium,
    letterSpacing: 0.5,
    marginBottom: spacing.sm,
    marginLeft: spacing.xs,
  },
  sectionSpacer: {
    height: spacing.md,
  },
  cardItem: {
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  cardItemFirst: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopLeftRadius: radius.md,
    borderTopRightRadius: radius.md,
    borderCurve: 'continuous',
    overflow: 'hidden',
  },
  cardItemLast: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomLeftRadius: radius.md,
    borderBottomRightRadius: radius.md,
    borderCurve: 'continuous',
    overflow: 'hidden',
  },
  cardShadow: {
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.05,
    shadowRadius: 3,
    elevation: 1,
  },
  separator: {
    height: StyleSheet.hairlineWidth,
    marginLeft: spacing.md,
  },
  center: {
    paddingVertical: spacing.xl,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
