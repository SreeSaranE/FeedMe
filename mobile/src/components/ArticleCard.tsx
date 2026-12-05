import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';

import { Article } from '../types';
import { radius, spacing, type, useTheme } from '../theme';
import { formatRelativeDate } from '../utils/date';

interface ArticleCardProps {
  article: Article;
  onPress: (id: string) => void;
}

const ArticleCardBase: React.FC<ArticleCardProps> = ({ article, onPress }) => {
  const { colors } = useTheme();
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  const showImage = Boolean(article.image_url && failedUrl !== article.image_url);
  const dateText = formatRelativeDate(article.published_at);
  const metaText = [dateText, article.source_name].filter(Boolean).join(' · ');

  return (
    <Pressable
      onPress={() => onPress(article.id)}
      unstable_pressDelay={100}
      accessibilityRole="link"
      accessibilityLabel={metaText ? `${article.title}, ${metaText}` : article.title}
      style={({ pressed }) => [
        styles.row,
        {
          borderBottomColor: colors.separator,
          backgroundColor: pressed ? colors.surface : 'transparent',
          opacity: article.is_read ? 0.65 : 1,
        },
      ]}
    >
      <View style={styles.textColumn}>
        <Text style={[type.rowTitle, { color: colors.text }]} numberOfLines={3}>
          {article.title}
        </Text>
        <View style={styles.metaRow}>
          {metaText ? (
            <Text style={[type.caption, { color: colors.textSecondary, flexShrink: 1 }]} numberOfLines={1}>
              {metaText}
            </Text>
          ) : null}
          {article.is_bookmarked ? (
            <Ionicons name="bookmark" size={13} color={colors.accent} />
          ) : null}
        </View>
      </View>
      {showImage && article.image_url ? (
        <Image
          source={{ uri: article.image_url }}
          style={[styles.thumbnail, { backgroundColor: colors.surface }]}
          contentFit="cover"
          transition={100}
          cachePolicy="memory-disk"
          onError={() => setFailedUrl(article.image_url ?? null)}
        />
      ) : null}
    </Pressable>
  );
};

export const ArticleCard = React.memo(ArticleCardBase);

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.md,
    paddingVertical: spacing.sm + 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.sm,
  },
  textColumn: {
    flex: 1,
    gap: spacing.xs,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
  },
  thumbnail: {
    width: 112,
    height: 84,
    borderRadius: radius.sm,
  },
});
