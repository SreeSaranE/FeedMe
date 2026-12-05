import React from 'react';
import { Text, Pressable, StyleSheet } from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import type { TopicItem } from '../../types';
import { useTheme, spacing, radius, type } from '../../theme';

interface Props {
  topic: TopicItem;
  selected: boolean;
  onPress: (id: string) => void;
  onCard?: boolean;
}

function safeIconName(name: string): keyof typeof Ionicons.glyphMap {
  if (name in Ionicons.glyphMap) {
    return name as keyof typeof Ionicons.glyphMap;
  }
  return 'pricetag-outline';
}

export const TopicChip: React.FC<Props> = ({ topic, selected, onPress, onCard }) => {
  const { colors } = useTheme();
  const fg = selected ? colors.background : colors.text;

  return (
    <Pressable
      onPress={() => onPress(topic.id)}
      accessibilityRole="button"
      accessibilityState={{ selected }}
      style={({ pressed }) => [
        styles.chip,
        {
          backgroundColor: selected ? colors.text : onCard ? colors.grouped : colors.surface,
          opacity: pressed ? 0.7 : 1,
        },
      ]}
    >
      <Ionicons name={safeIconName(topic.icon)} size={18} color={fg} />
      <Text style={[type.label, { color: fg }]}>{topic.label}</Text>
    </Pressable>
  );
};

const styles = StyleSheet.create({
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    height: 44,
    borderRadius: radius.full,
  },
});
