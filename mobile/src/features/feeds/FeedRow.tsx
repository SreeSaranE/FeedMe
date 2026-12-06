import React, { useMemo } from 'react';
import { Platform, Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';

import { spacing, type, useTheme } from '../../theme';
import type { SubscriptionItem } from '../../types';
import { getFeedLogoUrl } from '../../utils/feedLogo';

export interface FeedRowProps {
  sub: SubscriptionItem;
  copied: boolean;
  onEdit: (sub: SubscriptionItem) => void;
  onCopyUrl: (subscriptionId: string, url: string) => void;
  onToggle: (sub: SubscriptionItem, enabled: boolean) => void;
  onDelete: (sub: SubscriptionItem) => void;
}

const FeedRowBase: React.FC<FeedRowProps> = ({
  sub,
  copied,
  onEdit,
  onCopyUrl,
  onToggle,
  onDelete,
}) => {
  const { colors } = useTheme();
  const title = sub.custom_name || sub.source.title;
  const iconUrl = sub.source.icon_url;
  const siteUrl = sub.source.site_url || sub.source.canonical_url;

  const logoSource = useMemo(() => {
    const resolved = getFeedLogoUrl({ iconUrl, url: siteUrl });
    return resolved ? { uri: resolved } : null;
  }, [iconUrl, siteUrl]);

  return (
    <View style={styles.feedRow}>
      {logoSource ? (
        <Image
          source={logoSource}
          style={styles.feedLogo}
          contentFit="contain"
          cachePolicy="memory-disk"
          transition={100}
        />
      ) : null}
      <Pressable
        style={({ pressed }) => [styles.feedInfo, pressed && { opacity: 0.7 }]}
        onPress={() => onEdit(sub)}
        onLongPress={() => onCopyUrl(sub.subscription_id, sub.source.canonical_url)}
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
        {copied ? (
          <Text style={[type.caption, { color: colors.accent }]} numberOfLines={1}>
            Copied to clipboard
          </Text>
        ) : (
          <Text style={[type.caption, { color: colors.textTertiary }]} numberOfLines={1}>
            {sub.source.canonical_url}
          </Text>
        )}
      </Pressable>
      <Pressable
        onPress={() => onEdit(sub)}
        style={styles.iconAction}
        accessibilityRole="button"
        accessibilityLabel={`Edit ${title}`}
      >
        <Ionicons name="create-outline" size={19} color={colors.textSecondary} />
      </Pressable>
      <Switch
        value={sub.is_enabled}
        onValueChange={(enabled) => onToggle(sub, enabled)}
        trackColor={{ false: colors.separator, true: colors.accent }}
        thumbColor={
          Platform.OS === 'android'
            ? sub.is_enabled
              ? colors.onAccent
              : colors.text
            : undefined
        }
        accessibilityLabel={`Enable ${title}`}
      />
      <Pressable
        onPress={() => onDelete(sub)}
        style={styles.iconAction}
        accessibilityRole="button"
        accessibilityLabel={`Remove ${title}`}
      >
        <Ionicons name="trash-outline" size={19} color={colors.textSecondary} />
      </Pressable>
    </View>
  );
};

export const FeedRow = React.memo(FeedRowBase);

const styles = StyleSheet.create({
  feedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingVertical: spacing.xs + 2,
    paddingLeft: spacing.md,
    paddingRight: spacing.xs,
  },
  feedLogo: {
    width: 20,
    height: 20,
    borderRadius: 4,
    marginRight: spacing.xs,
  },
  feedInfo: {
    flex: 1,
    gap: 2,
    paddingVertical: spacing.xs,
  },
  iconAction: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
