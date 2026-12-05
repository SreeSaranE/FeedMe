import 'react-native-url-polyfill/auto';
import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { createClient } from '@supabase/supabase-js';

// 500 UTF-16 code units guarantees <= 2,000 UTF-8 bytes (even with 4-byte emoji),
// staying safely below Android expo-secure-store's 2,048-byte per-key limit.
const CHUNK_SIZE = 500;

const countKey = (key: string) => `${key}.__chunks`;
const chunkKey = (key: string, index: number) => `${key}.__chunk.${index}`;

async function safeGetItem(key: string): Promise<string | null> {
  try {
    return await SecureStore.getItemAsync(key);
  } catch {
    // Android Keystore decryption can fail after backup/restore or key invalidation
    await SecureStore.deleteItemAsync(key).catch(() => undefined);
    return null;
  }
}

async function getChunkCount(key: string): Promise<number> {
  const raw = await safeGetItem(countKey(key));
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

const keyQueues = new Map<string, Promise<unknown>>();

function serializeByKey<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = keyQueues.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(
    () => undefined,
    () => undefined
  );
  keyQueues.set(key, tail);
  tail.finally(() => {
    if (keyQueues.get(key) === tail) {
      keyQueues.delete(key);
    }
  });
  return next;
}

async function removeItemUnlocked(key: string): Promise<void> {
  if (Platform.OS === 'web') {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(key);
    return;
  }

  const count = await getChunkCount(key);
  if (count > 0) {
    for (let i = 0; i < count; i += 1) {
      await SecureStore.deleteItemAsync(chunkKey(key, i)).catch(() => undefined);
    }
    await SecureStore.deleteItemAsync(countKey(key)).catch(() => undefined);
  }
  await SecureStore.deleteItemAsync(key).catch(() => undefined);
}

const ExpoSecureStoreAdapter = {
  getItem: (key: string): Promise<string | null> =>
    serializeByKey(key, async () => {
      if (Platform.OS === 'web') {
        return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
      }

      const count = await getChunkCount(key);
      if (count > 0) {
        const parts: string[] = [];
        for (let i = 0; i < count; i += 1) {
          const part = await safeGetItem(chunkKey(key, i));
          if (part === null) {
            await removeItemUnlocked(key).catch(() => undefined);
            return null;
          }
          parts.push(part);
        }
        return parts.join('');
      }

      return safeGetItem(key);
    }),

  setItem: (key: string, value: string): Promise<void> =>
    serializeByKey(key, async () => {
      if (Platform.OS === 'web') {
        if (typeof localStorage !== 'undefined') localStorage.setItem(key, value);
        return;
      }

      const prevCount = await getChunkCount(key);

      if (value.length <= CHUNK_SIZE) {
        await SecureStore.setItemAsync(key, value);
        if (prevCount > 0) {
          await SecureStore.deleteItemAsync(countKey(key)).catch(() => undefined);
          for (let i = 0; i < prevCount; i += 1) {
            await SecureStore.deleteItemAsync(chunkKey(key, i)).catch(() => undefined);
          }
        }
        return;
      }

      const chunks: string[] = [];
      for (let offset = 0; offset < value.length; offset += CHUNK_SIZE) {
        chunks.push(value.slice(offset, offset + CHUNK_SIZE));
      }

      for (let i = 0; i < chunks.length; i += 1) {
        await SecureStore.setItemAsync(chunkKey(key, i), chunks[i]);
      }
      await SecureStore.setItemAsync(countKey(key), String(chunks.length));
      await SecureStore.deleteItemAsync(key).catch(() => undefined);

      for (let i = chunks.length; i < prevCount; i += 1) {
        await SecureStore.deleteItemAsync(chunkKey(key, i)).catch(() => undefined);
      }
    }),

  removeItem: (key: string): Promise<void> =>
    serializeByKey(key, () => removeItemUnlocked(key)),
};

const rawSupabaseUrl = (process.env.EXPO_PUBLIC_SUPABASE_URL ?? '').trim();
const rawSupabaseAnonKey = (process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY ?? '').trim();

if (!__DEV__) {
  if (!rawSupabaseUrl || !rawSupabaseUrl.startsWith('https://')) {
    throw new Error('Production builds require an HTTPS EXPO_PUBLIC_SUPABASE_URL.');
  }
  if (!rawSupabaseAnonKey) {
    throw new Error('Production builds require EXPO_PUBLIC_SUPABASE_ANON_KEY.');
  }
}

const supabaseUrl = rawSupabaseUrl || 'https://placeholder.supabase.co';
const supabaseAnonKey = rawSupabaseAnonKey || 'placeholder-anon-key';

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    storage: ExpoSecureStoreAdapter,
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: false,
  },
});
