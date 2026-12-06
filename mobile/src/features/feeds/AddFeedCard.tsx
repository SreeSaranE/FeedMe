import React, { useState } from 'react';
import {
  ActivityIndicator,
  Keyboard,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { CategoryPicker } from '../../components/CategoryPicker';
import { radius, spacing, type, useTheme } from '../../theme';

export const DEFAULT_CATEGORY = 'Default';

export interface AddFeedPayload {
  name: string;
  url: string;
  category: string;
  isCreatingCategory: boolean;
  newCategoryName: string;
}

interface AddFeedCardProps {
  availableCategories: string[];
  isPending: boolean;
  onSubmit: (payload: AddFeedPayload, onSuccessReset: () => void) => void;
}

export const AddFeedCard: React.FC<AddFeedCardProps> = ({
  availableCategories,
  isPending,
  onSubmit,
}) => {
  const { colors, scheme } = useTheme();
  const [feedName, setFeedName] = useState('');
  const [feedUrl, setFeedUrl] = useState('');
  const [feedCategory, setFeedCategory] = useState(DEFAULT_CATEGORY);
  const [isCreatingAddCat, setIsCreatingAddCat] = useState(false);
  const [newAddCatName, setNewAddCatName] = useState('');

  const reset = () => {
    Keyboard.dismiss();
    setFeedName('');
    setFeedUrl('');
    setFeedCategory(DEFAULT_CATEGORY);
    setIsCreatingAddCat(false);
    setNewAddCatName('');
  };

  const disabled = isPending || !feedUrl.trim();

  return (
    <View
      style={[
        styles.card,
        { backgroundColor: colors.card, borderColor: colors.separator },
        scheme === 'light' && styles.cardShadow,
      ]}
    >
      <View style={styles.addForm}>
        <TextInput
          style={[type.body, styles.input, { backgroundColor: colors.grouped, color: colors.text }]}
          placeholder="Name (optional)"
          placeholderTextColor={colors.textTertiary}
          accessibilityLabel="Feed name (optional)"
          value={feedName}
          onChangeText={setFeedName}
          maxLength={160}
        />
        <TextInput
          style={[type.body, styles.input, { backgroundColor: colors.grouped, color: colors.text }]}
          placeholder="https://example.com/feed.xml"
          placeholderTextColor={colors.textTertiary}
          accessibilityLabel="RSS feed URL"
          value={feedUrl}
          onChangeText={setFeedUrl}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          maxLength={2048}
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
          onPress={() =>
            onSubmit(
              {
                name: feedName,
                url: feedUrl,
                category: feedCategory,
                isCreatingCategory: isCreatingAddCat,
                newCategoryName: newAddCatName,
              },
              reset
            )
          }
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel="Add Feed"
          accessibilityState={{ disabled, busy: isPending }}
          style={({ pressed }) => [
            styles.primaryButton,
            {
              backgroundColor: colors.accent,
              opacity: disabled || pressed ? 0.6 : 1,
            },
          ]}
        >
          {isPending ? (
            <View style={styles.validatingRow}>
              <ActivityIndicator size="small" color={colors.onAccent} />
              <Text style={[type.label, { color: colors.onAccent }]}>Checking feed…</Text>
            </View>
          ) : (
            <Text style={[type.label, { color: colors.onAccent }]}>Add Feed</Text>
          )}
        </Pressable>
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  card: {
    borderRadius: radius.md,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    marginBottom: spacing.md,
  },
  cardShadow: {
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.05,
    shadowRadius: 3,
    elevation: 1,
  },
  addForm: {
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
  primaryButton: {
    minHeight: 44,
    paddingVertical: spacing.sm,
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
});
