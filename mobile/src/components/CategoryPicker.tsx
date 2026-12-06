import React, { useState } from 'react';
import {
  Keyboard,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';

import { radius, spacing, type, useTheme } from '../theme';

interface CategoryPickerProps {
  categories: string[];
  value: string;
  isCreatingNew: boolean;
  newCategoryName: string;
  onSelectCategory: (cat: string) => void;
  onStartCreateNew: () => void;
  onChangeNewCategoryName: (text: string) => void;
}

export const CategoryPicker: React.FC<CategoryPickerProps> = ({
  categories,
  value,
  isCreatingNew,
  newCategoryName,
  onSelectCategory,
  onStartCreateNew,
  onChangeNewCategoryName,
}) => {
  const { colors } = useTheme();
  const [open, setOpen] = useState(false);

  const displayLabel = isCreatingNew
    ? newCategoryName.trim() || 'New category...'
    : value;

  return (
    <View style={styles.wrapper}>
      <Pressable
        onPress={() => {
          Keyboard.dismiss();
          setOpen((prev) => !prev);
        }}
        accessibilityRole="button"
        accessibilityLabel={`Category: ${displayLabel}`}
        accessibilityState={{ expanded: open }}
        style={({ pressed }) => [
          styles.trigger,
          { backgroundColor: colors.grouped, borderColor: colors.separator },
          pressed && { opacity: 0.7 },
        ]}
      >
        <View style={styles.triggerContent}>
          <Text style={[type.caption, { color: colors.textSecondary }]}>Category</Text>
          <Text style={[type.body, { color: colors.text }]} numberOfLines={1}>
            {displayLabel}
          </Text>
        </View>
        <Ionicons
          name={open ? 'chevron-up' : 'chevron-down'}
          size={18}
          color={colors.textSecondary}
        />
      </Pressable>

      {open ? (
        <View
          style={[
            styles.menu,
            { backgroundColor: colors.grouped, borderColor: colors.separator },
          ]}
        >
          <ScrollView
            style={styles.scroll}
            nestedScrollEnabled
            keyboardShouldPersistTaps="handled"
          >
            {categories.map((cat) => {
              const selected = !isCreatingNew && value === cat;
              return (
                <Pressable
                  key={cat}
                  onPress={() => {
                    onSelectCategory(cat);
                    setOpen(false);
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={cat}
                  accessibilityState={{ selected }}
                  style={({ pressed }) => [
                    styles.item,
                    selected && { backgroundColor: colors.card },
                    pressed && { opacity: 0.7 },
                  ]}
                >
                  <Text style={[type.body, styles.itemLabel, { color: colors.text }]} numberOfLines={1}>
                    {cat}
                  </Text>
                  {selected ? (
                    <Ionicons name="checkmark" size={18} color={colors.accent} />
                  ) : null}
                </Pressable>
              );
            })}
            <Pressable
              onPress={() => {
                onStartCreateNew();
                setOpen(false);
              }}
              accessibilityRole="button"
              accessibilityLabel="Create new category"
              accessibilityState={{ selected: isCreatingNew }}
              style={({ pressed }) => [
                styles.item,
                styles.newItemRow,
                { borderTopColor: colors.separator },
                isCreatingNew && { backgroundColor: colors.card },
                pressed && { opacity: 0.7 },
              ]}
            >
              <View style={styles.newCategoryRow}>
                <Ionicons name="add-circle-outline" size={18} color={colors.accent} />
                <Text style={[type.body, styles.itemLabel, { color: colors.accent }]} numberOfLines={1}>
                  Create new category
                </Text>
              </View>
              {isCreatingNew ? (
                <Ionicons name="checkmark" size={18} color={colors.accent} />
              ) : null}
            </Pressable>
          </ScrollView>
        </View>
      ) : null}

      {isCreatingNew ? (
        <TextInput
          style={[
            type.body,
            styles.input,
            {
              backgroundColor: colors.surface,
              borderColor: colors.separator,
              color: colors.text,
            },
          ]}
          placeholder="New category name"
          placeholderTextColor={colors.textTertiary}
          accessibilityLabel="New category name"
          value={newCategoryName}
          onChangeText={onChangeNewCategoryName}
          autoFocus
        />
      ) : null}
    </View>
  );
};

const styles = StyleSheet.create({
  wrapper: {
    gap: spacing.sm,
  },
  trigger: {
    minHeight: 52,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
    borderRadius: radius.sm,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
  },
  triggerContent: {
    flex: 1,
    gap: 1,
  },
  menu: {
    borderRadius: radius.sm,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  scroll: {
    maxHeight: 190,
  },
  item: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
  },
  itemLabel: {
    flex: 1,
  },
  newCategoryRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  newItemRow: {
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  input: {
    minHeight: 44,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
  },
});
