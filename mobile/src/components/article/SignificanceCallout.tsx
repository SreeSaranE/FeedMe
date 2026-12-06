import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { fonts, radius, spacing, type, useTheme } from '../../theme';

interface SignificanceCalloutProps {
  significance: string;
}

export const SignificanceCallout: React.FC<SignificanceCalloutProps> = ({ significance }) => {
  const { colors } = useTheme();
  if (!significance.trim()) return null;

  return (
    <View
      style={[
        styles.box,
        {
          backgroundColor: colors.surface,
          borderLeftColor: colors.accent,
        },
      ]}
    >
      <Text style={[type.caption, styles.heading, { color: colors.accent }]}>WHY IT MATTERS</Text>
      <Text style={[type.body, { color: colors.text }]}>{significance}</Text>
    </View>
  );
};

const styles = StyleSheet.create({
  box: {
    padding: spacing.md,
    borderRadius: radius.md,
    borderLeftWidth: 3,
    gap: spacing.xs + 2,
  },
  heading: {
    fontFamily: fonts.semiBold,
    letterSpacing: 0.8,
  },
});
