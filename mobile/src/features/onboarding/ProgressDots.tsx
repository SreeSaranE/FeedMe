import React, { useEffect, useState } from 'react';
import { View, StyleSheet, Animated, Easing } from 'react-native';
import { useTheme, spacing } from '../../theme';
import { useReduceMotion } from '../transitions/useReduceMotion';

export const ProgressDots: React.FC<{ step: number; total: number }> = ({ step, total }) => {
  const { colors } = useTheme();
  const reduceMotion = useReduceMotion();

  const [anims, setAnims] = useState(() =>
    Array.from({ length: total }, (_, i) => new Animated.Value(i === step ? 1 : 0))
  );
  if (anims.length !== total) {
    setAnims(Array.from({ length: total }, (_, i) => new Animated.Value(i === step ? 1 : 0)));
  }

  useEffect(() => {
    const animation = Animated.parallel(
      anims.map((anim, i) =>
        Animated.timing(anim, {
          toValue: i === step ? 1 : 0,
          duration: reduceMotion ? 0 : 250,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: false,
        })
      )
    );

    animation.start();

    return () => {
      animation.stop();
    };
  }, [step, anims, reduceMotion]);

  return (
    <View
      style={styles.row}
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={`Step ${step + 1} of ${total}`}
      accessibilityValue={{ min: 1, max: total, now: step + 1 }}
      accessibilityLiveRegion="polite"
    >
      {anims.map((anim, i) => {
        const isActive = i === step;
        const isCompleted = i < step;
        const width = anim.interpolate({
          inputRange: [0, 1],
          outputRange: [6, 22],
        });

        return (
          <Animated.View
            key={i}
            style={[
              styles.dot,
              { width },
              isActive && { backgroundColor: colors.text },
              isCompleted && {
                backgroundColor: colors.textTertiary,
              },
              !isActive &&
                !isCompleted && {
                  backgroundColor: colors.separator,
                },
            ]}
          />
        );
      })}
    </View>
  );
};

const styles = StyleSheet.create({
  row: { flexDirection: 'row', gap: spacing.xs + 2, alignItems: 'center' },
  dot: { height: 5, borderRadius: 2.5 },
});
