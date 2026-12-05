import React from 'react';
import { Stack } from 'expo-router';

import { PAGE_TRANSITION_CONFIG } from '../../features/transitions/config';
import { useReduceMotion } from '../../features/transitions/useReduceMotion';
import { useTheme } from '../../theme';

export default function AppLayout() {
  const { colors } = useTheme();
  const reduceMotion = useReduceMotion();

  return (
    <Stack
      screenOptions={{
        headerShown: false,
        contentStyle: { backgroundColor: colors.background },
      }}
    >
      <Stack.Screen
        name="article/[id]"
        options={{
          animation: reduceMotion ? 'none' : 'slide_from_right',
          animationDuration: PAGE_TRANSITION_CONFIG.itemDurationMs,
          gestureEnabled: true,
        }}
      />
    </Stack>
  );
}
