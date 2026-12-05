import React, { useEffect, useState } from 'react';
import {
  BackHandler,
  Keyboard,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';

import { TopicChip } from '../onboarding/TopicChip';
import { MAX_TOPICS } from '../onboarding/topicsCatalog';
import { fonts, radius, spacing, type, useTheme } from '../../theme';
import type { CustomCategory, TopicItem } from '../../types';

interface CategoriesTabProps {
  customCategories: CustomCategory[];
  categoryOverrides: Record<string, string>;
  topics: TopicItem[];
  currentSelectedTopics: string[];
  topicsDirty: boolean;
  topicLimitHit: boolean;
  isCreatingCategory: boolean;
  isSavingTopics: boolean;
  onCreateCategory: (name: string, onSuccessReset: () => void) => void;
  onRenameCategory: (id: string, name: string, onSuccessReset: () => void) => void;
  onDeleteCategory: (cat: CustomCategory, assignedCount: number) => void;
  onToggleTopic: (topicId: string) => void;
  onSaveTopics: () => void;
}

export const CategoriesTab: React.FC<CategoriesTabProps> = ({
  customCategories,
  categoryOverrides,
  topics,
  currentSelectedTopics,
  topicsDirty,
  topicLimitHit,
  isCreatingCategory,
  isSavingTopics,
  onCreateCategory,
  onRenameCategory,
  onDeleteCategory,
  onToggleTopic,
  onSaveTopics,
}) => {
  const { colors, scheme } = useTheme();
  const [newCategoryInput, setNewCategoryInput] = useState('');
  const [editingCatId, setEditingCatId] = useState<string | null>(null);
  const [editingCatName, setEditingCatName] = useState('');

  useEffect(() => {
    if (!editingCatId) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      Keyboard.dismiss();
      setEditingCatId(null);
      setEditingCatName('');
      return true;
    });
    return () => sub.remove();
  }, [editingCatId]);

  const cardStyle = [
    styles.card,
    { backgroundColor: colors.card, borderColor: colors.separator },
    scheme === 'light' && styles.cardShadow,
  ];

  const handleCreate = () => {
    if (!newCategoryInput.trim()) return;
    onCreateCategory(newCategoryInput, () => setNewCategoryInput(''));
  };

  const handleRename = (id: string) => {
    onRenameCategory(id, editingCatName, () => {
      setEditingCatId(null);
      setEditingCatName('');
    });
  };

  return (
    <ScrollView
      contentContainerStyle={styles.page}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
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
            accessibilityLabel="New category name"
            value={newCategoryInput}
            onChangeText={setNewCategoryInput}
            returnKeyType="done"
            onSubmitEditing={handleCreate}
          />
          <Pressable
            onPress={handleCreate}
            disabled={isCreatingCategory || !newCategoryInput.trim()}
            accessibilityRole="button"
            accessibilityLabel="Add category"
            accessibilityState={{
              disabled: isCreatingCategory || !newCategoryInput.trim(),
              busy: isCreatingCategory,
            }}
            style={({ pressed }) => [
              styles.inlineAddBtn,
              {
                backgroundColor: colors.accent,
                opacity: isCreatingCategory || !newCategoryInput.trim() || pressed ? 0.5 : 1,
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
                  <View style={[styles.separator, { backgroundColor: colors.separator }]} />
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
                        accessibilityLabel={`Rename ${cat.name}`}
                        autoFocus
                        returnKeyType="done"
                        onSubmitEditing={() => handleRename(cat.id)}
                      />
                      <Pressable
                        onPress={() => handleRename(cat.id)}
                        style={styles.iconAction}
                        accessibilityRole="button"
                        accessibilityLabel="Save category name"
                      >
                        <Ionicons name="checkmark" size={22} color={colors.accent} />
                      </Pressable>
                      <Pressable
                        onPress={() => {
                          setEditingCatId(null);
                          setEditingCatName('');
                        }}
                        style={styles.iconAction}
                        accessibilityRole="button"
                        accessibilityLabel="Cancel rename"
                      >
                        <Ionicons name="close" size={22} color={colors.textSecondary} />
                      </Pressable>
                    </View>
                  ) : (
                    <>
                      <View style={styles.catInfo}>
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
                        style={styles.iconAction}
                        accessibilityRole="button"
                        accessibilityLabel={`Rename ${cat.name}`}
                      >
                        <Ionicons name="create-outline" size={19} color={colors.textSecondary} />
                      </Pressable>
                      <Pressable
                        onPress={() => onDeleteCategory(cat, assignedCount)}
                        style={styles.iconAction}
                        accessibilityRole="button"
                        accessibilityLabel={`Delete ${cat.name}`}
                      >
                        <Ionicons name="trash-outline" size={19} color={colors.textSecondary} />
                      </Pressable>
                    </>
                  )}
                </View>
              </React.Fragment>
            );
          })}
        </View>
      ) : (
        <Text style={[type.caption, styles.helperText, { color: colors.textSecondary }]}>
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
            onPress={onSaveTopics}
            disabled={isSavingTopics}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Save curated topics"
            accessibilityState={{ disabled: isSavingTopics, busy: isSavingTopics }}
          >
            <Text style={[type.label, { color: colors.accent }]}>
              {isSavingTopics ? 'Saving…' : 'Save'}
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
            {topics.map((topic) => (
              <TopicChip
                key={topic.id}
                topic={topic}
                selected={currentSelectedTopics.includes(topic.id)}
                onPress={onToggleTopic}
                onCard
              />
            ))}
          </View>
          <Text
            style={[
              type.caption,
              { color: topicLimitHit ? colors.danger : colors.textSecondary },
            ]}
            accessibilityLiveRegion="polite"
          >
            {topicLimitHit
              ? `You can pick up to ${MAX_TOPICS} topics. Remove one to add another.`
              : `${currentSelectedTopics.length}/${MAX_TOPICS} selected`}
          </Text>
        </View>
      </View>
    </ScrollView>
  );
};

const styles = StyleSheet.create({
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
    marginBottom: spacing.sm,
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
  createCatRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    padding: spacing.md,
  },
  input: {
    minHeight: 44,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
    borderCurve: 'continuous',
  },
  flexInput: {
    flex: 1,
  },
  inlineAddBtn: {
    minHeight: 44,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  separator: {
    height: StyleSheet.hairlineWidth,
    marginLeft: spacing.md,
  },
  catRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingVertical: spacing.xs + 2,
    paddingLeft: spacing.md,
    paddingRight: spacing.xs,
  },
  catInfo: {
    flex: 1,
    gap: 2,
    paddingVertical: spacing.xs,
  },
  renameRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  iconAction: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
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
});
