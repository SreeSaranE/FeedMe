import { Platform, useColorScheme } from 'react-native';

const palettes = {
  light: {
    background: '#FFFFFF',
    surface: '#F4F4F5',
    grouped: '#F4F4F5',
    card: '#FFFFFF',
    text: '#111113',
    textSecondary: '#6B6B73',
    textTertiary: '#6D6D76',
    separator: '#E4E4E7',
    accent: '#2563EB',
    onAccent: '#FFFFFF',
    danger: '#DC2626',
  },
  dark: {
    background: '#0B0C10',
    surface: '#18181B',
    grouped: '#0B0C10',
    card: '#18181B',
    text: '#F4F4F5',
    textSecondary: '#A1A1AA',
    textTertiary: '#8E8E93',
    separator: '#27272A',
    accent: '#60A5FA',
    onAccent: '#0B0C10',
    danger: '#F87171',
  },
} as const;

export type Colors = { [K in keyof (typeof palettes)['light']]: string };

export function useTheme(): { colors: Colors; scheme: 'light' | 'dark' } {
  const scheme = useColorScheme() === 'dark' ? 'dark' : 'light';
  return { colors: palettes[scheme], scheme };
}

export const spacing = { xs: 4, sm: 8, md: 16, lg: 24, xl: 32 } as const;

export const radius = { sm: 8, md: 12, full: 9999 } as const;

export const fonts = {
  regular: Platform.select({
    web: "Poppins_400Regular, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
    default: 'Poppins_400Regular',
  }),
  medium: Platform.select({
    web: "Poppins_500Medium, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
    default: 'Poppins_500Medium',
  }),
  semiBold: Platform.select({
    web: "Poppins_600SemiBold, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
    default: 'Poppins_600SemiBold',
  }),
  bold: Platform.select({
    web: "Poppins_700Bold, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
    default: 'Poppins_700Bold',
  }),
};

const webWeight = <T extends '400' | '500' | '600' | '700'>(weight: T) =>
  Platform.OS === 'web' ? { fontWeight: weight } : {};

export const type = {
  title: {
    fontFamily: fonts.bold,
    fontSize: 28,
    lineHeight: 34,
    ...webWeight('700'),
    letterSpacing: -0.5,
  },
  headline: {
    fontFamily: fonts.semiBold,
    fontSize: 18,
    ...webWeight('600'),
    lineHeight: 24,
  },
  rowTitle: {
    fontFamily: fonts.semiBold,
    fontSize: 16,
    ...webWeight('600'),
    lineHeight: 22,
  },
  body: {
    fontFamily: fonts.regular,
    fontSize: 15,
    ...webWeight('400'),
    lineHeight: 22,
  },
  label: {
    fontFamily: fonts.medium,
    fontSize: 15,
    lineHeight: 20,
    ...webWeight('500'),
  },
  caption: {
    fontFamily: fonts.regular,
    fontSize: 13,
    lineHeight: 18,
    ...webWeight('400'),
  },
};
