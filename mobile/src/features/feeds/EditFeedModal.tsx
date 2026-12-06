import React, { useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';

import { CategoryPicker } from '../../components/CategoryPicker';
import { radius, spacing, type, useTheme } from '../../theme';
import type { SubscriptionItem } from '../../types';

export interface EditFeedPayload {
  sub: SubscriptionItem;
  name: string;
  category: string;
  isCreatingCategory: boolean;
  newCategoryName: string;
}

interface EditFeedModalProps {
  sub: SubscriptionItem | null;
  initialCategory: string;
  availableCategories: string[];
  isPending: boolean;
  onClose: () => void;
  onSave: (payload: EditFeedPayload) => void;
}

export const EditFeedModal: React.FC<EditFeedModalProps> = ({
  sub,
  initialCategory,
  availableCategories,
  isPending,
  onClose,
  onSave,
}) => {
  const { colors } = useTheme();
  const [prevSubId, setPrevSubId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [category, setCategory] = useState(initialCategory);
  const [isCreatingCategory, setIsCreatingCategory] = useState(false);
  const [newCategoryName, setNewCategoryName] = useState('');

  const subId = sub?.subscription_id ?? null;
  if (sub && subId !== prevSubId) {
    setPrevSubId(subId);
    setName(sub.custom_name || sub.source.title);
    setCategory(initialCategory);
    setIsCreatingCategory(false);
    setNewCategoryName('');
  } else if (!sub && prevSubId !== null) {
    setPrevSubId(null);
  }

  return (
    <Modal
      visible={Boolean(sub)}
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      <View style={styles.modalBackdrop}>
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Close edit feed dialog"
        />
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          style={styles.modalCenter}
          pointerEvents="box-none"
        >
          <View
            style={[
              styles.modalCard,
              { backgroundColor: colors.card, borderColor: colors.separator },
            ]}
          >
            <View style={styles.modalHeader}>
              <Text style={[type.headline, { color: colors.text }]}>Edit Feed</Text>
              <Pressable
                onPress={onClose}
                style={styles.closeBtn}
                accessibilityRole="button"
                accessibilityLabel="Close"
              >
                <Ionicons name="close" size={22} color={colors.textSecondary} />
              </Pressable>
            </View>

            <ScrollView
              contentContainerStyle={styles.modalBody}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
            >
              <Text style={[type.caption, { color: colors.textTertiary }]} numberOfLines={1}>
                {sub?.source.canonical_url}
              </Text>

              <TextInput
                style={[
                  type.body,
                  styles.input,
                  { backgroundColor: colors.grouped, color: colors.text },
                ]}
                placeholder="Feed name"
                placeholderTextColor={colors.textTertiary}
                accessibilityLabel="Feed name"
                value={name}
                onChangeText={setName}
                maxLength={160}
              />

              <CategoryPicker
                categories={availableCategories}
                value={category}
                isCreatingNew={isCreatingCategory}
                newCategoryName={newCategoryName}
                onSelectCategory={(cat) => {
                  setCategory(cat);
                  setIsCreatingCategory(false);
                  setNewCategoryName('');
                }}
                onStartCreateNew={() => setIsCreatingCategory(true)}
                onChangeNewCategoryName={setNewCategoryName}
              />

              <View style={styles.modalActions}>
                <Pressable
                  onPress={onClose}
                  accessibilityRole="button"
                  accessibilityLabel="Cancel"
                  style={({ pressed }) => [
                    styles.modalBtn,
                    { backgroundColor: colors.grouped, opacity: pressed ? 0.7 : 1 },
                  ]}
                >
                  <Text style={[type.label, { color: colors.text }]}>Cancel</Text>
                </Pressable>
                <Pressable
                  onPress={() => {
                    if (!sub) return;
                    onSave({
                      sub,
                      name,
                      category,
                      isCreatingCategory,
                      newCategoryName,
                    });
                  }}
                  disabled={isPending}
                  accessibilityRole="button"
                  accessibilityLabel="Save"
                  accessibilityState={{ disabled: isPending, busy: isPending }}
                  style={({ pressed }) => [
                    styles.modalBtn,
                    {
                      backgroundColor: colors.accent,
                      opacity: isPending || pressed ? 0.6 : 1,
                    },
                  ]}
                >
                  {isPending ? (
                    <ActivityIndicator size="small" color={colors.onAccent} />
                  ) : (
                    <Text style={[type.label, { color: colors.onAccent }]}>Save</Text>
                  )}
                </Pressable>
              </View>
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.45)',
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.lg,
  },
  modalCenter: {
    width: '100%',
    maxHeight: '90%',
  },
  modalCard: {
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.md,
    maxHeight: '100%',
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.xs,
  },
  closeBtn: {
    width: 44,
    height: 44,
    marginRight: -spacing.xs,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalBody: {
    gap: spacing.sm + 2,
  },
  input: {
    minHeight: 44,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
    borderCurve: 'continuous',
  },
  modalActions: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  modalBtn: {
    flex: 1,
    minHeight: 44,
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
