import { requireOptionalNativeModule } from 'expo';
import { Platform } from 'react-native';
import type * as SQLiteType from 'expo-sqlite';

import type { Article, CustomCategory, SyncResponse, SyncSubscriptionItem } from '../types';

export interface OutboxEntry {
  id: string;
  article_id: string;
  is_read: number | null;
  is_bookmarked: number | null;
  client_updated_at: string;
  idempotency_key: string;
}

interface ArticleRow {
  id: string;
  source_id: string;
  source_name: string;
  title: string;
  canonical_url: string;
  published_at: string;
  image_url: string | null;
  category: string | null;
  bullet_summary: string;
  significance: string;
  is_read: number;
  is_bookmarked: number;
  updated_at: string;
}

const isWeb = Platform.OS === 'web';

let nativeSqliteAvailable: boolean | null = null;
let warnedMissingSqlite = false;

function warnMissingNativeSqlite(): void {
  if (warnedMissingSqlite) return;
  warnedMissingSqlite = true;
  console.warn(
    "[FeedMe DB] Native module 'ExpoSQLite' is unavailable in this runtime. " +
      'Using in-memory fallback (data will not persist across restarts). ' +
      'Run with an Expo Go app matching SDK 58 or a Development/EAS build that includes expo-sqlite.'
  );
}

export function isNativeSQLiteAvailable(): boolean {
  if (isWeb) return false;
  if (nativeSqliteAvailable === null) {
    try {
      nativeSqliteAvailable = requireOptionalNativeModule('ExpoSQLite') != null;
    } catch {
      nativeSqliteAvailable = false;
    }
    if (!nativeSqliteAvailable) {
      warnMissingNativeSqlite();
    }
  }
  return nativeSqliteAvailable;
}

function shouldUseMemoryStore(): boolean {
  return isWeb || !isNativeSQLiteAvailable();
}

// Fallback store for Expo Web (avoids WASM/COOP/COEP) and runtimes missing native ExpoSQLite
const webArticles = new Map<string, Article>();
const webSubscriptions = new Map<string, SyncSubscriptionItem>();
const webMeta = new Map<string, string>();
let webOutbox: (OutboxEntry & { created_at: number })[] = [];
let memCustomCategories: CustomCategory[] = [];
let memSubCategories: Record<string, string> = {};

const WEB_CUSTOM_CATS_KEY = 'feedme_custom_categories';
const WEB_SUB_CATS_KEY = 'feedme_subscription_categories';

function webLoadCustomCategories(): CustomCategory[] {
  if (typeof localStorage !== 'undefined') {
    try {
      const raw = localStorage.getItem(WEB_CUSTOM_CATS_KEY);
      if (raw) return JSON.parse(raw) as CustomCategory[];
    } catch {
      // Ignore malformed storage
    }
  }
  return [...memCustomCategories];
}

function webSaveCustomCategories(items: CustomCategory[]): void {
  memCustomCategories = [...items];
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(WEB_CUSTOM_CATS_KEY, JSON.stringify(items));
  }
}

function webLoadSubCategories(): Record<string, string> {
  if (typeof localStorage !== 'undefined') {
    try {
      const raw = localStorage.getItem(WEB_SUB_CATS_KEY);
      if (raw) return JSON.parse(raw) as Record<string, string>;
    } catch {
      // Ignore malformed storage
    }
  }
  return { ...memSubCategories };
}

function webSaveSubCategories(map: Record<string, string>): void {
  memSubCategories = { ...map };
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(WEB_SUB_CATS_KEY, JSON.stringify(map));
  }
}

const WEB_META_PREFIX = 'feedme_meta_';

function webGetMeta(key: string): string | null {
  if (typeof localStorage !== 'undefined') {
    const val = localStorage.getItem(`${WEB_META_PREFIX}${key}`);
    if (val !== null) return val;
  }
  return webMeta.get(key) ?? null;
}

function webSetMeta(key: string, value: string): void {
  webMeta.set(key, value);
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(`${WEB_META_PREFIX}${key}`, value);
  }
}

function webClearMeta(): void {
  if (typeof localStorage !== 'undefined') {
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith(WEB_META_PREFIX)) {
        keysToRemove.push(k);
      }
    }
    for (const k of keysToRemove) {
      localStorage.removeItem(k);
    }
  }
  webMeta.clear();
}

let dbPromise: Promise<SQLiteType.SQLiteDatabase> | null = null;
let writeQueue: Promise<void> = Promise.resolve();

/**
 * Serializes all SQLite write operations and transactions on the shared
 * connection so concurrent sync/state-mutation/sign-out calls never overlap.
 */
function enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
  const run = writeQueue.then(task, task);
  writeQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function runWriteTransaction(
  db: SQLiteType.SQLiteDatabase,
  fn: () => Promise<void>
): Promise<void> {
  return enqueueWrite(() => db.withTransactionAsync(fn));
}

function generateId(): string {
  const webCrypto = globalThis.crypto;
  if (webCrypto && typeof webCrypto.randomUUID === 'function') {
    return webCrypto.randomUUID();
  }
  if (webCrypto && typeof webCrypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    webCrypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const SCHEMA_VERSION = 2;

async function initSchema(db: SQLiteType.SQLiteDatabase): Promise<void> {
  await db.execAsync(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
  `);

  const versionRow = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
  const currentVersion = versionRow?.user_version ?? 0;

  if (currentVersion < 1) {
    await db.execAsync(`
      CREATE TABLE IF NOT EXISTS articles (
        id TEXT PRIMARY KEY NOT NULL,
        source_id TEXT NOT NULL,
        source_name TEXT NOT NULL,
        title TEXT NOT NULL,
        canonical_url TEXT NOT NULL,
        published_at TEXT NOT NULL,
        image_url TEXT,
        category TEXT,
        bullet_summary TEXT NOT NULL,
        significance TEXT NOT NULL,
        is_read INTEGER NOT NULL DEFAULT 0,
        is_bookmarked INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_local_articles_published
        ON articles (published_at DESC);

      CREATE INDEX IF NOT EXISTS idx_local_articles_flags
        ON articles (is_read, is_bookmarked);

      CREATE INDEX IF NOT EXISTS idx_local_articles_source
        ON articles (source_id);

      CREATE TABLE IF NOT EXISTS subscriptions (
        id TEXT PRIMARY KEY NOT NULL,
        source_id TEXT NOT NULL,
        title TEXT NOT NULL,
        custom_name TEXT,
        icon_url TEXT,
        default_topic_id TEXT,
        is_enabled INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'active',
        deleted_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_local_subscriptions_source
        ON subscriptions (source_id, is_enabled);

      CREATE TABLE IF NOT EXISTS sync_meta (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sync_outbox (
        id TEXT PRIMARY KEY NOT NULL,
        article_id TEXT NOT NULL,
        is_read INTEGER,
        is_bookmarked INTEGER,
        client_updated_at TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS custom_categories (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL COLLATE NOCASE UNIQUE,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS subscription_categories (
        subscription_id TEXT PRIMARY KEY NOT NULL,
        category_name TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  if (currentVersion < 2) {
    await db.execAsync(`
      CREATE INDEX IF NOT EXISTS idx_local_articles_category
        ON articles (category);

      CREATE INDEX IF NOT EXISTS idx_local_articles_read_published
        ON articles (is_read, published_at DESC);

      CREATE INDEX IF NOT EXISTS idx_local_articles_read_source
        ON articles (is_read, source_id);

      CREATE INDEX IF NOT EXISTS idx_sync_outbox_article
        ON sync_outbox (article_id);

      CREATE INDEX IF NOT EXISTS idx_sync_outbox_created
        ON sync_outbox (created_at ASC);
    `);
  }

  if (currentVersion < SCHEMA_VERSION) {
    await db.execAsync(`PRAGMA user_version = ${SCHEMA_VERSION};`);
  }
}

export async function getLocalDb(): Promise<SQLiteType.SQLiteDatabase> {
  if (!isNativeSQLiteAvailable()) {
    throw new Error("Native module 'ExpoSQLite' is unavailable in this runtime.");
  }
  if (!dbPromise) {
    dbPromise = (async () => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const SQLite = require('expo-sqlite') as typeof SQLiteType;
      const db = await SQLite.openDatabaseAsync('feedme.db');
      await initSchema(db);
      return db;
    })().catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('ExpoSQLite')) {
        nativeSqliteAvailable = false;
        warnMissingNativeSqlite();
      }
      dbPromise = null;
      throw err;
    });
  }
  return dbPromise;
}

function rowToArticle(row: ArticleRow): Article {
  let bullets: string[] = [];
  try {
    const parsed = JSON.parse(row.bullet_summary);
    if (Array.isArray(parsed)) {
      bullets = parsed.map((item) => String(item));
    }
  } catch {
    bullets = [];
  }

  return {
    id: row.id,
    source_id: row.source_id,
    source_name: row.source_name,
    title: row.title,
    canonical_url: row.canonical_url,
    published_at: row.published_at,
    image_url: row.image_url,
    category: row.category,
    bullet_summary: bullets,
    significance: row.significance,
    is_read: row.is_read === 1,
    is_bookmarked: row.is_bookmarked === 1,
    updated_at: row.updated_at,
  };
}

export async function queryLocalArticles(params: {
  filter: 'all' | 'unread' | 'bookmarked' | 'read';
  topicId?: string | null;
  sourceId?: string | null;
  sourceIds?: string[] | null;
  searchQuery?: string;
  limit?: number;
}): Promise<Article[]> {
  const limit = params.limit ?? 200;

  if (params.sourceIds && params.sourceIds.length === 0) {
    return [];
  }

  if (shouldUseMemoryStore()) {
    const activeSourceIds = new Set(
      Array.from(webSubscriptions.values())
        .filter((s) => s.is_enabled && !s.deleted_at)
        .map((s) => s.source_id)
    );
    const allowedSourceIds = params.sourceIds ? new Set(params.sourceIds) : null;
    const topicSourceIds =
      !allowedSourceIds && params.topicId
        ? new Set(
            Array.from(webSubscriptions.values())
              .filter((s) => s.is_enabled && !s.deleted_at && s.default_topic_id === params.topicId)
              .map((s) => s.source_id)
          )
        : null;
    const q = params.searchQuery?.trim().toLowerCase() ?? '';
    return Array.from(webArticles.values())
      .filter((a) => {
        if (!a.is_bookmarked && !activeSourceIds.has(a.source_id)) return false;
        if (params.filter === 'unread' && a.is_read) return false;
        if (params.filter === 'read' && !a.is_read) return false;
        if (params.filter === 'bookmarked' && !a.is_bookmarked) return false;
        if (params.sourceId && a.source_id !== params.sourceId) return false;
        if (allowedSourceIds && !allowedSourceIds.has(a.source_id)) return false;
        if (
          !allowedSourceIds &&
          params.topicId &&
          a.category !== params.topicId &&
          !topicSourceIds?.has(a.source_id)
        ) {
          return false;
        }
        if (q) {
          return (
            a.title.toLowerCase().includes(q) ||
            a.significance.toLowerCase().includes(q) ||
            a.source_name.toLowerCase().includes(q)
          );
        }
        return true;
      })
      .sort((a, b) => b.published_at.localeCompare(a.published_at))
      .slice(0, limit);
  }

  const db = await getLocalDb();
  const clauses: string[] = [
    '(is_bookmarked = 1 OR EXISTS (SELECT 1 FROM subscriptions s WHERE s.source_id = articles.source_id AND s.is_enabled = 1 AND s.deleted_at IS NULL))',
  ];
  const args: (string | number)[] = [];

  if (params.filter === 'unread') {
    clauses.push('is_read = 0');
  } else if (params.filter === 'read') {
    clauses.push('is_read = 1');
  } else if (params.filter === 'bookmarked') {
    clauses.push('is_bookmarked = 1');
  }

  if (params.sourceId) {
    clauses.push('source_id = ?');
    args.push(params.sourceId);
  }

  if (params.sourceIds && params.sourceIds.length > 0) {
    const placeholders = params.sourceIds.map(() => '?').join(',');
    clauses.push(`source_id IN (${placeholders})`);
    args.push(...params.sourceIds);
  } else if (params.topicId) {
    clauses.push(
      '(category = ? OR EXISTS (SELECT 1 FROM subscriptions s WHERE s.source_id = articles.source_id AND s.default_topic_id = ? AND s.is_enabled = 1 AND s.deleted_at IS NULL))'
    );
    args.push(params.topicId, params.topicId);
  }

  const trimmed = params.searchQuery?.trim();
  if (trimmed) {
    const escaped = trimmed.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
    const pattern = `%${escaped}%`;
    clauses.push(
      "(title LIKE ? ESCAPE '\\' OR significance LIKE ? ESCAPE '\\' OR source_name LIKE ? ESCAPE '\\')"
    );
    args.push(pattern, pattern, pattern);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  args.push(limit);

  const rows = await db.getAllAsync<ArticleRow>(
    `SELECT * FROM articles ${where} ORDER BY published_at DESC LIMIT ?`,
    args
  );
  return rows.map(rowToArticle);
}

interface SubscriptionRow {
  id: string;
  source_id: string;
  title: string;
  custom_name: string | null;
  icon_url: string | null;
  default_topic_id: string | null;
  is_enabled: number;
  status: string;
  deleted_at: string | null;
  updated_at: string;
}

export async function queryLocalSubscriptions(): Promise<SyncSubscriptionItem[]> {
  if (shouldUseMemoryStore()) {
    return Array.from(webSubscriptions.values())
      .filter((s) => s.is_enabled && !s.deleted_at)
      .sort((a, b) => (a.custom_name || a.title).localeCompare(b.custom_name || b.title));
  }

  const db = await getLocalDb();
  const rows = await db.getAllAsync<SubscriptionRow>(
    `SELECT * FROM subscriptions
     WHERE is_enabled = 1 AND deleted_at IS NULL
     ORDER BY COALESCE(custom_name, title) COLLATE NOCASE ASC`
  );
  return rows.map((row) => ({
    id: row.id,
    source_id: row.source_id,
    title: row.title,
    custom_name: row.custom_name,
    icon_url: row.icon_url,
    default_topic_id: row.default_topic_id,
    is_enabled: row.is_enabled === 1,
    status: row.status,
    deleted_at: row.deleted_at,
    updated_at: row.updated_at,
  }));
}

export async function queryLocalUnreadCountsBySource(): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};

  if (shouldUseMemoryStore()) {
    const activeSourceIds = new Set(
      Array.from(webSubscriptions.values())
        .filter((s) => s.is_enabled && !s.deleted_at)
        .map((s) => s.source_id)
    );
    for (const art of webArticles.values()) {
      if (!art.is_read && activeSourceIds.has(art.source_id)) {
        counts[art.source_id] = (counts[art.source_id] ?? 0) + 1;
      }
    }
    return counts;
  }

  const db = await getLocalDb();
  const rows = await db.getAllAsync<{ source_id: string; cnt: number }>(
    `SELECT source_id, COUNT(*) AS cnt
     FROM articles
     WHERE is_read = 0
       AND EXISTS (
         SELECT 1 FROM subscriptions s
         WHERE s.source_id = articles.source_id
           AND s.is_enabled = 1
           AND s.deleted_at IS NULL
       )
     GROUP BY source_id`
  );
  for (const row of rows) {
    counts[row.source_id] = row.cnt;
  }
  return counts;
}

export async function getLocalArticleById(articleId: string): Promise<Article | null> {
  if (shouldUseMemoryStore()) {
    return webArticles.get(articleId) ?? null;
  }
  const db = await getLocalDb();
  const row = await db.getFirstAsync<ArticleRow>('SELECT * FROM articles WHERE id = ?', [
    articleId,
  ]);
  return row ? rowToArticle(row) : null;
}

export async function getSyncMeta(key: string): Promise<string | null> {
  if (shouldUseMemoryStore()) {
    return webGetMeta(key);
  }
  const db = await getLocalDb();
  const row = await db.getFirstAsync<{ value: string }>(
    'SELECT value FROM sync_meta WHERE key = ?',
    [key]
  );
  return row?.value ?? null;
}

export async function setSyncMeta(key: string, value: string): Promise<void> {
  if (shouldUseMemoryStore()) {
    webSetMeta(key, value);
    return;
  }
  const db = await getLocalDb();
  await enqueueWrite(() =>
    db.runAsync(
      `INSERT INTO sync_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [key, value]
    )
  );
}

export async function upsertSyncDelta(delta: SyncResponse, saveCursor: boolean): Promise<void> {
  if (shouldUseMemoryStore()) {
    for (const sub of delta.subscriptions) {
      if (sub.deleted_at) {
        webSubscriptions.delete(sub.id);
        const subCats = webLoadSubCategories();
        if (sub.id in subCats) {
          delete subCats[sub.id];
          webSaveSubCategories(subCats);
        }
        for (const [artId, art] of webArticles.entries()) {
          if (art.source_id === sub.source_id && !art.is_bookmarked) {
            webArticles.delete(artId);
          }
        }
      } else {
        webSubscriptions.set(sub.id, sub);
      }
    }
    for (const art of delta.articles) {
      const existing = webArticles.get(art.id);
      webArticles.set(art.id, {
        ...art,
        is_read: existing?.is_read ?? false,
        is_bookmarked: existing?.is_bookmarked ?? false,
      });
    }
    const pendingOutboxArticleIds = new Set(webOutbox.map((row) => row.article_id));
    for (const st of delta.article_states) {
      if (pendingOutboxArticleIds.has(st.article_id)) continue;
      const existing = webArticles.get(st.article_id);
      if (existing) {
        webArticles.set(st.article_id, {
          ...existing,
          is_read: st.is_read,
          is_bookmarked: st.is_bookmarked,
        });
      }
    }
    if (saveCursor) {
      webSetMeta('last_sync_cursor', delta.server_time);
    }
    return;
  }

  const db = await getLocalDb();
  await runWriteTransaction(db, async () => {
    for (const sub of delta.subscriptions) {
      if (sub.deleted_at) {
        await db.runAsync('DELETE FROM subscriptions WHERE id = ?', [sub.id]);
        await db.runAsync('DELETE FROM subscription_categories WHERE subscription_id = ?', [
          sub.id,
        ]);
        await db.runAsync(
          'DELETE FROM articles WHERE source_id = ? AND is_bookmarked = 0',
          [sub.source_id]
        );
      } else {
        await db.runAsync(
          `INSERT INTO subscriptions (
             id, source_id, title, custom_name, icon_url, default_topic_id,
             is_enabled, status, deleted_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             title = excluded.title,
             custom_name = excluded.custom_name,
             icon_url = excluded.icon_url,
             default_topic_id = excluded.default_topic_id,
             is_enabled = excluded.is_enabled,
             status = excluded.status,
             deleted_at = excluded.deleted_at,
             updated_at = excluded.updated_at`,
          [
            sub.id,
            sub.source_id,
            sub.title,
            sub.custom_name,
            sub.icon_url,
            sub.default_topic_id,
            sub.is_enabled ? 1 : 0,
            sub.status,
            sub.deleted_at,
            sub.updated_at,
          ]
        );
      }
    }

    for (const art of delta.articles) {
      await db.runAsync(
        `INSERT INTO articles (
           id, source_id, source_name, title, canonical_url, published_at,
           image_url, category, bullet_summary, significance, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           source_name = excluded.source_name,
           title = excluded.title,
           canonical_url = excluded.canonical_url,
           published_at = excluded.published_at,
           image_url = excluded.image_url,
           category = excluded.category,
           bullet_summary = excluded.bullet_summary,
           significance = excluded.significance,
           updated_at = excluded.updated_at`,
        [
          art.id,
          art.source_id,
          art.source_name,
          art.title,
          art.canonical_url,
          art.published_at,
          art.image_url,
          art.category,
          JSON.stringify(art.bullet_summary),
          art.significance,
          art.updated_at,
        ]
      );
    }

    for (const st of delta.article_states) {
      await db.runAsync(
        `UPDATE articles
         SET is_read = ?, is_bookmarked = ?
         WHERE id = ?
           AND NOT EXISTS (
             SELECT 1 FROM sync_outbox o WHERE o.article_id = articles.id
           )`,
        [st.is_read ? 1 : 0, st.is_bookmarked ? 1 : 0, st.article_id]
      );
    }

    if (saveCursor) {
      await db.runAsync(
        `INSERT INTO sync_meta (key, value) VALUES ('last_sync_cursor', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        [delta.server_time]
      );
    }
  });
}

export async function applyLocalArticleState(
  articleId: string,
  patch: { is_read?: boolean; is_bookmarked?: boolean }
): Promise<void> {
  const nowIso = new Date().toISOString();
  const outboxId = generateId();
  const idempotencyKey = generateId();

  if (shouldUseMemoryStore()) {
    const existing = webArticles.get(articleId);
    if (existing) {
      webArticles.set(articleId, {
        ...existing,
        ...(patch.is_read !== undefined ? { is_read: patch.is_read } : {}),
        ...(patch.is_bookmarked !== undefined ? { is_bookmarked: patch.is_bookmarked } : {}),
      });
    }
    webOutbox.push({
      id: outboxId,
      article_id: articleId,
      is_read: patch.is_read === undefined ? null : patch.is_read ? 1 : 0,
      is_bookmarked: patch.is_bookmarked === undefined ? null : patch.is_bookmarked ? 1 : 0,
      client_updated_at: nowIso,
      idempotency_key: idempotencyKey,
      created_at: Date.now(),
    });
    return;
  }

  const db = await getLocalDb();
  await runWriteTransaction(db, async () => {
    if (patch.is_read !== undefined && patch.is_bookmarked !== undefined) {
      await db.runAsync(
        'UPDATE articles SET is_read = ?, is_bookmarked = ? WHERE id = ?',
        [patch.is_read ? 1 : 0, patch.is_bookmarked ? 1 : 0, articleId]
      );
    } else if (patch.is_read !== undefined) {
      await db.runAsync('UPDATE articles SET is_read = ? WHERE id = ?', [
        patch.is_read ? 1 : 0,
        articleId,
      ]);
    } else if (patch.is_bookmarked !== undefined) {
      await db.runAsync('UPDATE articles SET is_bookmarked = ? WHERE id = ?', [
        patch.is_bookmarked ? 1 : 0,
        articleId,
      ]);
    }

    await db.runAsync(
      `INSERT INTO sync_outbox (
         id, article_id, is_read, is_bookmarked, client_updated_at, idempotency_key, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        outboxId,
        articleId,
        patch.is_read === undefined ? null : patch.is_read ? 1 : 0,
        patch.is_bookmarked === undefined ? null : patch.is_bookmarked ? 1 : 0,
        nowIso,
        idempotencyKey,
        Date.now(),
      ]
    );
  });
}

export async function readOutbox(limit = 50): Promise<OutboxEntry[]> {
  if (shouldUseMemoryStore()) {
    return webOutbox.slice(0, limit).map(({ created_at: _c, ...rest }) => rest);
  }
  const db = await getLocalDb();
  return db.getAllAsync<OutboxEntry>(
    'SELECT id, article_id, is_read, is_bookmarked, client_updated_at, idempotency_key FROM sync_outbox ORDER BY created_at ASC, rowid ASC LIMIT ?',
    [limit]
  );
}

export async function deleteOutboxIds(ids: string[]): Promise<void> {
  if (!ids.length) return;
  if (shouldUseMemoryStore()) {
    const idSet = new Set(ids);
    webOutbox = webOutbox.filter((row) => !idSet.has(row.id));
    return;
  }
  const db = await getLocalDb();
  const placeholders = ids.map(() => '?').join(',');
  await enqueueWrite(() =>
    db.runAsync(`DELETE FROM sync_outbox WHERE id IN (${placeholders})`, ids)
  );
}

export async function pruneOldLocalArticles(retentionDays: number): Promise<void> {
  const days = Math.max(7, Math.min(90, Math.floor(retentionDays)));
  const cutoffIso = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

  if (shouldUseMemoryStore()) {
    const pendingOutboxIds = new Set(webOutbox.map((row) => row.article_id));
    for (const [id, art] of webArticles.entries()) {
      if (!art.is_bookmarked && art.published_at < cutoffIso && !pendingOutboxIds.has(id)) {
        webArticles.delete(id);
      }
    }
    return;
  }

  const db = await getLocalDb();
  await enqueueWrite(() =>
    db.runAsync(
      `DELETE FROM articles
       WHERE is_bookmarked = 0
         AND published_at < ?
         AND NOT EXISTS (SELECT 1 FROM sync_outbox o WHERE o.article_id = articles.id)`,
      [cutoffIso]
    )
  );
}

export async function clearLocalDatabase(): Promise<void> {
  if (shouldUseMemoryStore()) {
    webArticles.clear();
    webSubscriptions.clear();
    webOutbox = [];
    webClearMeta();
    webSaveCustomCategories([]);
    webSaveSubCategories({});
    return;
  }
  const db = await getLocalDb();
  await runWriteTransaction(db, async () => {
    await db.runAsync('DELETE FROM sync_outbox');
    await db.runAsync('DELETE FROM sync_meta');
    await db.runAsync('DELETE FROM subscriptions');
    await db.runAsync('DELETE FROM articles');
    await db.runAsync('DELETE FROM subscription_categories');
    await db.runAsync('DELETE FROM custom_categories');
  });
}

export async function listCustomCategories(): Promise<CustomCategory[]> {
  if (shouldUseMemoryStore()) {
    return webLoadCustomCategories().sort((a, b) => a.name.localeCompare(b.name));
  }
  const db = await getLocalDb();
  return db.getAllAsync<CustomCategory>(
    'SELECT id, name, created_at FROM custom_categories ORDER BY name COLLATE NOCASE ASC'
  );
}

export async function createCustomCategory(rawName: string): Promise<CustomCategory> {
  const name = rawName.trim();
  if (!name) {
    throw new Error('Category name cannot be empty.');
  }
  const nowIso = new Date().toISOString();

  if (shouldUseMemoryStore()) {
    const current = webLoadCustomCategories();
    const existing = current.find((c) => c.name.toLowerCase() === name.toLowerCase());
    if (existing) return existing;
    const created: CustomCategory = { id: generateId(), name, created_at: nowIso };
    webSaveCustomCategories([...current, created]);
    return created;
  }

  const db = await getLocalDb();
  return enqueueWrite(async () => {
    const existing = await db.getFirstAsync<CustomCategory>(
      'SELECT id, name, created_at FROM custom_categories WHERE name = ? COLLATE NOCASE',
      [name]
    );
    if (existing) return existing;

    const created: CustomCategory = { id: generateId(), name, created_at: nowIso };
    await db.runAsync(
      'INSERT INTO custom_categories (id, name, created_at) VALUES (?, ?, ?)',
      [created.id, created.name, created.created_at]
    );
    return created;
  });
}

export async function renameCustomCategory(id: string, rawName: string): Promise<CustomCategory> {
  const name = rawName.trim();
  if (!name) {
    throw new Error('Category name cannot be empty.');
  }

  if (shouldUseMemoryStore()) {
    const current = webLoadCustomCategories();
    const target = current.find((c) => c.id === id);
    if (!target) throw new Error('Category not found.');
    const conflict = current.find(
      (c) => c.id !== id && c.name.toLowerCase() === name.toLowerCase()
    );
    if (conflict) throw new Error(`Category "${conflict.name}" already exists.`);
    const oldName = target.name;
    const updated: CustomCategory = { ...target, name };
    webSaveCustomCategories(current.map((c) => (c.id === id ? updated : c)));

    const subMap = webLoadSubCategories();
    let changed = false;
    for (const [subId, cat] of Object.entries(subMap)) {
      if (cat.toLowerCase() === oldName.toLowerCase()) {
        subMap[subId] = name;
        changed = true;
      }
    }
    if (changed) webSaveSubCategories(subMap);
    return updated;
  }

  const db = await getLocalDb();
  return enqueueWrite(async () => {
    const target = await db.getFirstAsync<CustomCategory>(
      'SELECT id, name, created_at FROM custom_categories WHERE id = ?',
      [id]
    );
    if (!target) throw new Error('Category not found.');

    const conflict = await db.getFirstAsync<CustomCategory>(
      'SELECT id, name, created_at FROM custom_categories WHERE id != ? AND name = ? COLLATE NOCASE',
      [id, name]
    );
    if (conflict) throw new Error(`Category "${conflict.name}" already exists.`);

    const nowIso = new Date().toISOString();
    await db.withTransactionAsync(async () => {
      await db.runAsync('UPDATE custom_categories SET name = ? WHERE id = ?', [name, id]);
      await db.runAsync(
        'UPDATE subscription_categories SET category_name = ?, updated_at = ? WHERE category_name = ? COLLATE NOCASE',
        [name, nowIso, target.name]
      );
    });
    return { ...target, name };
  });
}

export async function deleteCustomCategory(id: string): Promise<void> {
  if (shouldUseMemoryStore()) {
    const current = webLoadCustomCategories();
    const target = current.find((c) => c.id === id);
    if (!target) return;
    webSaveCustomCategories(current.filter((c) => c.id !== id));

    const subMap = webLoadSubCategories();
    let changed = false;
    for (const [subId, cat] of Object.entries(subMap)) {
      if (cat.toLowerCase() === target.name.toLowerCase()) {
        delete subMap[subId];
        changed = true;
      }
    }
    if (changed) webSaveSubCategories(subMap);
    return;
  }

  const db = await getLocalDb();
  await enqueueWrite(async () => {
    const target = await db.getFirstAsync<CustomCategory>(
      'SELECT id, name, created_at FROM custom_categories WHERE id = ?',
      [id]
    );
    if (!target) return;

    await db.withTransactionAsync(async () => {
      await db.runAsync('DELETE FROM custom_categories WHERE id = ?', [id]);
      await db.runAsync(
        'DELETE FROM subscription_categories WHERE category_name = ? COLLATE NOCASE',
        [target.name]
      );
    });
  });
}

export async function getSubscriptionCategoryMap(): Promise<Record<string, string>> {
  if (shouldUseMemoryStore()) {
    return webLoadSubCategories();
  }
  const db = await getLocalDb();
  const rows = await db.getAllAsync<{ subscription_id: string; category_name: string }>(
    'SELECT subscription_id, category_name FROM subscription_categories'
  );
  const map: Record<string, string> = {};
  for (const row of rows) {
    map[row.subscription_id] = row.category_name;
  }
  return map;
}

export async function setSubscriptionCategory(
  subscriptionId: string,
  categoryName: string | null
): Promise<void> {
  const cleaned = categoryName?.trim() || null;

  if (shouldUseMemoryStore()) {
    const subMap = webLoadSubCategories();
    if (cleaned) {
      subMap[subscriptionId] = cleaned;
    } else {
      delete subMap[subscriptionId];
    }
    webSaveSubCategories(subMap);
    return;
  }

  const db = await getLocalDb();
  if (!cleaned) {
    await enqueueWrite(() =>
      db.runAsync('DELETE FROM subscription_categories WHERE subscription_id = ?', [
        subscriptionId,
      ])
    );
    return;
  }

  const nowIso = new Date().toISOString();
  await enqueueWrite(() =>
    db.runAsync(
      `INSERT INTO subscription_categories (subscription_id, category_name, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(subscription_id) DO UPDATE SET
         category_name = excluded.category_name,
         updated_at = excluded.updated_at`,
      [subscriptionId, cleaned, nowIso]
    )
  );
}
