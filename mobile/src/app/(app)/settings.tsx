import React, { useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as Clipboard from 'expo-clipboard';
import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import { Ionicons } from '@expo/vector-icons';
import { useQueryClient } from '@tanstack/react-query';

import { useAuth } from '../../auth/AuthContext';
import { apiClient } from '../../sync/apiClient';
import { useSync } from '../../sync/SyncProvider';
import { radius, spacing, type, useTheme } from '../../theme';

const MAX_OPML_BYTES = 500_000;

export default function SettingsScreen() {
  const { colors } = useTheme();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { user, profile, refreshProfile, signOut, deleteAccount } = useAuth();
  const { syncNow } = useSync();

  const [busy, setBusy] = useState(false);

  const handleImportOpml = async () => {
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        type: ['application/xml', 'text/xml', 'text/x-opml', '*/*'],
        copyToCacheDirectory: true,
      });
      const asset = picked.assets?.[0];
      if (picked.canceled || !asset?.uri) return;

      if (typeof asset.size === 'number' && asset.size > MAX_OPML_BYTES) {
        Alert.alert('File Too Large', 'OPML files must be 500 KB or smaller.');
        return;
      }

      setBusy(true);
      const file = new File(asset.uri);
      if (typeof file.size === 'number' && file.size > MAX_OPML_BYTES) {
        Alert.alert('File Too Large', 'OPML files must be 500 KB or smaller.');
        return;
      }
      const xml = await file.text();
      if (xml.length > MAX_OPML_BYTES) {
        Alert.alert('File Too Large', 'OPML files must be 500 KB or smaller.');
        return;
      }
      const result = await apiClient.importOpml(xml);
      queryClient.invalidateQueries({ queryKey: ['subscriptions'] });
      queryClient.invalidateQueries({ queryKey: ['local-subscriptions'] });
      refreshProfile().catch(() => undefined);
      syncNow().catch(() => undefined);
      Alert.alert(
        'OPML Import Complete',
        `Added: ${result.added}\nSkipped: ${result.skipped}\nInvalid: ${result.invalid.length}`
      );
    } catch (err) {
      Alert.alert('Import Failed', err instanceof Error ? err.message : 'Unable to import OPML.');
    } finally {
      setBusy(false);
    }
  };

  const handleExportOpml = async () => {
    setBusy(true);
    try {
      const xml = await apiClient.exportOpml();
      await Clipboard.setStringAsync(xml);
      Alert.alert('OPML Exported', 'Your OPML 2.0 subscriptions XML has been copied to clipboard.');
    } catch (err) {
      Alert.alert('Export Failed', err instanceof Error ? err.message : 'Unable to export OPML.');
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteAccount = () => {
    Alert.alert(
      'Delete Account',
      'This permanently deletes your profile, subscriptions, and saved bookmarks. This cannot be undone.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            setBusy(true);
            try {
              await deleteAccount();
              queryClient.clear();
            } catch (err) {
              Alert.alert(
                'Deletion Failed',
                err instanceof Error ? err.message : 'Unable to delete account right now.'
              );
            } finally {
              setBusy(false);
            }
          },
        },
      ]
    );
  };

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: colors.grouped }]}>
      <View
        style={[
          styles.header,
          { borderBottomColor: colors.separator, backgroundColor: colors.background },
        ]}
      >
        <Pressable onPress={() => router.back()} hitSlop={10} accessibilityLabel="Go back">
          <Ionicons name="arrow-back" size={22} color={colors.text} />
        </Pressable>
        <Text style={[type.headline, { color: colors.text }]}>Settings</Text>
        <View style={{ width: 22 }} />
      </View>

      <ScrollView contentContainerStyle={styles.section}>
        <Text style={[type.caption, { color: colors.textTertiary }]}>ACCOUNT</Text>
        <View style={[styles.card, { backgroundColor: colors.card }]}>
          <Text style={[type.label, { color: colors.text }]}>
            {profile?.display_name || user?.email || 'Signed in'}
          </Text>
          <Text style={[type.caption, { color: colors.textSecondary }]}>
            {user?.email} · {profile?.subscription_count ?? 0} subscriptions
          </Text>
        </View>

        <Text style={[type.caption, styles.groupHeading, { color: colors.textTertiary }]}>
          FEEDS & DATA
        </Text>
        <View style={[styles.card, { backgroundColor: colors.card, gap: spacing.sm }]}>
          <Pressable style={styles.row} onPress={() => router.push('/feeds')}>
            <Text style={[type.body, { color: colors.text }]}>Manage Feeds & Subscriptions</Text>
            <Ionicons name="chevron-forward" size={18} color={colors.textTertiary} />
          </Pressable>
          <View style={[styles.divider, { backgroundColor: colors.separator }]} />
          <Pressable style={styles.row} onPress={handleImportOpml} disabled={busy}>
            <Text style={[type.body, { color: colors.text }]}>Import OPML</Text>
            <Ionicons name="cloud-upload-outline" size={18} color={colors.textTertiary} />
          </Pressable>
          <View style={[styles.divider, { backgroundColor: colors.separator }]} />
          <Pressable style={styles.row} onPress={handleExportOpml} disabled={busy}>
            <Text style={[type.body, { color: colors.text }]}>Export OPML to Clipboard</Text>
            <Ionicons name="copy-outline" size={18} color={colors.textTertiary} />
          </Pressable>
        </View>

        {busy ? <ActivityIndicator color={colors.accent} style={{ marginTop: spacing.sm }} /> : null}

        <Pressable
          onPress={async () => {
            setBusy(true);
            try {
              await signOut();
            } catch (err) {
              Alert.alert(
                'Sign Out Failed',
                err instanceof Error ? err.message : 'Unable to sign out right now.'
              );
            } finally {
              setBusy(false);
            }
          }}
          disabled={busy}
          style={[styles.actionButton, { backgroundColor: colors.card }]}
        >
          <Text style={[type.label, { color: colors.text }]}>Sign Out</Text>
        </Pressable>

        <Pressable
          onPress={handleDeleteAccount}
          disabled={busy}
          style={[styles.actionButton, { backgroundColor: colors.card }]}
        >
          <Text style={[type.label, { color: colors.danger }]}>Delete Account</Text>
        </Pressable>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  section: {
    padding: spacing.md,
    gap: spacing.sm,
  },
  groupHeading: {
    marginTop: spacing.sm,
  },
  card: {
    padding: spacing.md,
    borderRadius: radius.md,
    gap: spacing.xs,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: spacing.xs,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
  },
  actionButton: {
    marginTop: spacing.xs,
    padding: spacing.md,
    borderRadius: radius.md,
    alignItems: 'center',
  },
});
