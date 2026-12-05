import React, { useMemo, useState } from 'react';
import { View, Text, StyleSheet, Pressable, Animated } from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { Image } from 'expo-image';
import { useTheme, spacing, radius, type } from '../../theme';

export interface SidebarRowProps {
  icon?: keyof typeof Ionicons.glyphMap;
  logoUrl?: string | null;
  label: string;
  badge?: number | null;
  active?: boolean;
  disabled?: boolean;
  indented?: boolean;
  grouped?: boolean;
  onPress: () => void;
  accessibilityLabel?: string;
}

export const SidebarRow: React.FC<SidebarRowProps> = ({
  icon,
  logoUrl,
  label,
  badge,
  active = false,
  disabled = false,
  indented = false,
  grouped = false,
  onPress,
  accessibilityLabel,
}) => {
  const { colors } = useTheme();
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  const imageSource = useMemo(() => (logoUrl ? { uri: logoUrl } : undefined), [logoUrl]);
  const showLogo = Boolean(imageSource && failedUrl !== logoUrl);
  const activeBackground = grouped ? colors.separator : colors.surface;
  const rowA11yLabel =
    accessibilityLabel ??
    (badge != null && badge > 0 && !disabled ? `${label}, ${badge} unread` : label);

  return (
    <Pressable
      style={({ pressed }) => [
        styles.row,
        indented && (grouped ? styles.groupedIndentedRow : styles.indentedRow),
        grouped && styles.groupedRow,
        active && { backgroundColor: activeBackground },
        disabled && styles.disabledRow,
        pressed && !disabled && styles.pressedRow,
      ]}
      onPress={disabled ? undefined : onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={rowA11yLabel}
      accessibilityState={{ selected: active, disabled }}
    >
      {showLogo && imageSource ? (
        <Image
          source={imageSource}
          style={styles.rowLogo}
          contentFit="contain"
          cachePolicy="memory-disk"
          transition={100}
          onError={() => setFailedUrl(logoUrl ?? null)}
        />
      ) : icon ? (
        <Ionicons
          name={icon}
          size={20}
          color={active ? colors.accent : colors.textSecondary}
          style={styles.rowIcon}
        />
      ) : null}
      <Text
        style={[
          indented ? type.body : type.label,
          styles.rowLabel,
          { color: active ? colors.accent : colors.text },
        ]}
        numberOfLines={1}
      >
        {label}
      </Text>
      {badge != null && badge > 0 && !disabled ? (
        <Text style={[type.caption, styles.badge, { color: colors.textSecondary }]}>
          {badge}
        </Text>
      ) : null}
    </Pressable>
  );
};

export interface SectionHeaderProps {
  label: string;
  topicId: string | null;
  unread: number;
  active: boolean;
  expanded: boolean;
  hasFeeds: boolean;
  expandProgress?: Animated.Value;
  onSelect?: () => void;
  onToggleExpand: () => void;
}

export const SectionHeader: React.FC<SectionHeaderProps> = ({
  label,
  topicId,
  unread,
  active,
  expanded,
  hasFeeds,
  expandProgress,
  onSelect,
  onToggleExpand,
}) => {
  const { colors } = useTheme();
  const isSelectable = Boolean(onSelect);
  const activeBackground = expanded ? colors.separator : colors.surface;
  const chevronRotate = expandProgress?.interpolate({
    inputRange: [0, 1],
    outputRange: ['0deg', '180deg'],
  });

  return (
    <View style={styles.sectionHeaderContainer}>
      <Pressable
        style={({ pressed }) => [
          styles.sectionLabelButton,
          active && { backgroundColor: activeBackground },
          pressed && styles.pressedRow,
        ]}
        onPress={isSelectable ? onSelect : onToggleExpand}
        accessibilityRole="button"
        accessibilityLabel={unread > 0 ? `${label}, ${unread} unread` : label}
        accessibilityState={{
          selected: active,
          ...(!isSelectable ? { expanded } : {}),
        }}
      >
        <Text
          style={[
            type.label,
            styles.rowLabel,
            { color: active ? colors.accent : colors.text },
          ]}
          numberOfLines={1}
        >
          {label}
        </Text>
        {unread > 0 ? (
          <Text
            style={[
              type.caption,
              styles.sectionUnread,
              { color: colors.textTertiary },
            ]}
          >
            {unread}
          </Text>
        ) : null}
      </Pressable>

      {hasFeeds ? (
        <Pressable
          style={({ pressed }) => [
            styles.chevronButton,
            pressed && styles.pressedChevron,
          ]}
          onPress={onToggleExpand}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={expanded ? `Collapse ${label}` : `Expand ${label}`}
          accessibilityState={{ expanded }}
        >
          {chevronRotate ? (
            <Animated.View style={{ transform: [{ rotate: chevronRotate }] }}>
              <Ionicons
                name="chevron-down"
                size={18}
                color={colors.textSecondary}
              />
            </Animated.View>
          ) : (
            <Ionicons
              name={expanded ? 'chevron-up' : 'chevron-down'}
              size={18}
              color={colors.textSecondary}
            />
          )}
        </Pressable>
      ) : null}
    </View>
  );
};

const styles = StyleSheet.create({
  row: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    marginHorizontal: spacing.sm,
    marginVertical: 2,
    borderRadius: radius.md,
  },
  indentedRow: {
    paddingLeft: spacing.xl + spacing.sm,
  },
  groupedRow: {
    marginHorizontal: spacing.xs,
    paddingRight: spacing.md - spacing.xs,
    borderRadius: radius.sm,
  },
  groupedIndentedRow: {
    paddingLeft: spacing.xl,
  },
  disabledRow: {
    opacity: 0.4,
  },
  pressedRow: {
    opacity: 0.6,
  },
  rowIcon: {
    marginRight: spacing.md,
  },
  rowLogo: {
    width: 18,
    height: 18,
    borderRadius: 4,
    marginRight: spacing.sm,
  },
  rowLabel: {
    flex: 1,
  },
  badge: {
    marginLeft: spacing.sm,
  },
  sectionHeaderContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 44,
  },
  sectionLabelButton: {
    flex: 1,
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    borderRadius: radius.md,
  },
  sectionUnread: {
    marginLeft: spacing.sm,
  },
  chevronButton: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: 2,
  },
  pressedChevron: {
    opacity: 0.5,
  },
});
