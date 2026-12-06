import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { fonts, spacing, type, useTheme } from '../../theme';

interface TakeawayListProps {
  bullets: string[];
}

export const TakeawayList: React.FC<TakeawayListProps> = ({ bullets }) => {
  const { colors } = useTheme();
  if (!bullets.length) return null;

  return (
    <View style={styles.container}>
      <Text style={[type.caption, styles.heading, { color: colors.textTertiary }]}>
        KEY TAKEAWAYS
      </Text>
      {bullets.map((bullet, idx) => (
        <View key={`${idx}-${bullet.slice(0, 16)}`} style={styles.row}>
          <View style={[styles.dot, { backgroundColor: colors.accent }]} />
          <Text style={[type.body, styles.text, { color: colors.text }]}>{bullet}</Text>
        </View>
      ))}
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    gap: spacing.sm + 2,
  },
  heading: {
    fontFamily: fonts.semiBold,
    letterSpacing: 0.8,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm + 4,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    marginTop: 8,
  },
  text: {
    flex: 1,
  },
});
