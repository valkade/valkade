import { mkdirSync, readdirSync, readFileSync, existsSync } from 'fs';
import path = require('path');
/** CJS interop: default import compiles to `.default`, which better-sqlite3 does not set. */
import DatabaseConstructor = require('better-sqlite3');
import type {
  AppendConversationFileJournalRequest,
  AssistantLogEntry,
  ConversationFile,
  ConversationFileJournalEntry,
  ConversationFileJournalOp,
  ConversationMeta,
  ConversationSummary,
  TurnEditedFileStatus,
} from '../shared';
import {
  ASSISTANT_CONVERSATION_ID,
  isConversationFileJournalOp,
  normalizeConversationComposer,
  type ConversationComposerState,
} from '../shared';
import { FIRST_THEME_ID } from './constants';
import {
  getAppDataDir,
  getConversationsDbPath,
  getGeneralConversationsDir,
  getWorkspacesDir,
} from './paths';

const META_KEY_MIGRATED = 'migrated_from_json';

type SqliteDatabase = InstanceType<typeof DatabaseConstructor>;

let db: SqliteDatabase | null = null;

function customTitleFromSqlite(v: number | undefined | null): boolean {
  return v === 1;
}

function rowToConversationFile(row: ConversationRow): ConversationFile {
  let messages: ConversationFile['messages'];
  try {
    messages = JSON.parse(row.messages_json) as ConversationFile['messages'];
  } catch {
    messages = [];
  }
  return {
    id: row.id,
    title: row.title,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    messages,
    workspaceId: row.workspace_id,
    themeId: row.theme_id || FIRST_THEME_ID,
    customTitle: customTitleFromSqlite(row.custom_title),
    parentConversationId: row.parent_conversation_id ?? null,
    parentTurnId: row.parent_turn_id ?? null,
    ...composerFromSqlite(row.composer_json),
  };
}

function composerFromSqlite(raw: string | null | undefined): Pick<ConversationFile, 'composer'> {
  if (!raw) {
    return {};
  }
  try {
    const composer = normalizeConversationComposer(JSON.parse(raw));
    return composer ? { composer } : {};
  } catch {
    return {};
  }
}

/** Columns every conversation SELECT reads except the (large) `messages_json`. */
const META_COLUMNS =
  'id, workspace_id, title, created_at, updated_at, theme_id, custom_title, parent_conversation_id, parent_turn_id';

interface ConversationMetaRow {
  id: string;
  workspace_id: string | null;
  title: string;
  created_at: string;
  updated_at: string;
  theme_id: string;
  custom_title: number;
  /** Sub-agent conversations: the conversation whose agent spawned this one. */
  parent_conversation_id: string | null;
  /** Sub-agent conversations: the parent user message whose turn spawned this one. */
  parent_turn_id: string | null;
}

interface ConversationRow extends ConversationMetaRow {
  messages_json: string;
  /** The composer as the conversation left it (JSON); null until first stored. */
  composer_json: string | null;
}

interface SummaryRow {
  id: string;
  title: string;
  updated_at: string;
}

function migrateSchema(database: SqliteDatabase): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY NOT NULL,
      workspace_id TEXT,
      title TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      theme_id TEXT NOT NULL,
      messages_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_conversations_workspace_updated
      ON conversations (workspace_id, updated_at DESC);
  `);
}

function migrateFileJournalTable(database: SqliteDatabase): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS conversation_file_journal (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id TEXT NOT NULL,
      user_message_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      relative_path TEXT NOT NULL,
      op TEXT NOT NULL,
      before_content TEXT,
      before_encoding TEXT,
      before_newline TEXT,
      dest_relative_path TEXT,
      tree_entries_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_file_journal_conv_seq
      ON conversation_file_journal (conversation_id, seq);
  `);
}

function migrateTurnFilesTable(database: SqliteDatabase): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS conversation_turn_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id TEXT NOT NULL,
      user_message_id TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      op TEXT NOT NULL,
      before_content TEXT,
      before_existed INTEGER NOT NULL DEFAULT 0,
      after_content TEXT,
      after_exists INTEGER NOT NULL DEFAULT 0,
      encoding TEXT,
      newline TEXT,
      additions INTEGER NOT NULL DEFAULT 0,
      deletions INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'kept'
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_turn_files_conv_turn_path
      ON conversation_turn_files (conversation_id, user_message_id, relative_path);
  `);
}

function migrateClaudeCliSessionsTable(database: SqliteDatabase): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS claude_cli_sessions (
      conversation_id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      covered_user_message_id TEXT
    );
  `);
  const cols = database.prepare('PRAGMA table_info(claude_cli_sessions)').all() as { name: string }[];
  if (!cols.some((c) => c.name === 'covered_user_message_id')) {
    database.exec('ALTER TABLE claude_cli_sessions ADD COLUMN covered_user_message_id TEXT');
  }
}

/**
 * The assistant's rolling log. Its conversation row keeps only what the model is given; this keeps
 * every moment, with the time messages do not have.
 */
function migrateAssistantLogTable(database: SqliteDatabase): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS assistant_log (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      at TEXT NOT NULL,
      who TEXT NOT NULL,
      text TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      project_name TEXT,
      shown_json TEXT
    );
  `);
}

/** Add custom_title when upgrading from older DBs (idempotent). */
function migrateCustomTitleColumn(database: SqliteDatabase): void {
  const cols = database.prepare('PRAGMA table_info(conversations)').all() as { name: string }[];
  if (cols.some((c) => c.name === 'custom_title')) {
    return;
  }
  database.exec(
    'ALTER TABLE conversations ADD COLUMN custom_title INTEGER NOT NULL DEFAULT 0',
  );
}

/** Add the per-conversation composer state when upgrading from older DBs (idempotent). */
function migrateComposerColumn(database: SqliteDatabase): void {
  const cols = database.prepare('PRAGMA table_info(conversations)').all() as { name: string }[];
  if (!cols.some((c) => c.name === 'composer_json')) {
    database.exec('ALTER TABLE conversations ADD COLUMN composer_json TEXT');
  }
}

/** Add the sub-agent parent links when upgrading from older DBs (idempotent). */
function migrateSubagentColumns(database: SqliteDatabase): void {
  const cols = database.prepare('PRAGMA table_info(conversations)').all() as { name: string }[];
  if (!cols.some((c) => c.name === 'parent_conversation_id')) {
    database.exec('ALTER TABLE conversations ADD COLUMN parent_conversation_id TEXT');
  }
  if (!cols.some((c) => c.name === 'parent_turn_id')) {
    database.exec('ALTER TABLE conversations ADD COLUMN parent_turn_id TEXT');
  }
  database.exec(
    'CREATE INDEX IF NOT EXISTS idx_conversations_parent ON conversations (parent_conversation_id)',
  );
}

function isMigrated(database: SqliteDatabase): boolean {
  const row = database
    .prepare('SELECT value FROM schema_meta WHERE key = ?')
    .get(META_KEY_MIGRATED) as { value: string } | undefined;
  return row?.value === '1';
}

function importLegacyJsonIfNeeded(database: SqliteDatabase): void {
  if (isMigrated(database)) {
    return;
  }

  const insert = database.prepare(
    `INSERT OR REPLACE INTO conversations
      (id, workspace_id, title, created_at, updated_at, theme_id, messages_json, custom_title)
     VALUES (@id, @workspace_id, @title, @created_at, @updated_at, @theme_id, @messages_json, @custom_title)`,
  );

  const importFile = (filePath: string, folderWorkspaceId: string | null): void => {
    try {
      const raw = readFileSync(filePath, 'utf-8');
      const conv = JSON.parse(raw) as Partial<ConversationFile>;
      if (typeof conv.id !== 'string' || !Array.isArray(conv.messages)) {
        return;
      }
      const wsFromFile = conv.workspaceId;
      const workspaceId =
        typeof wsFromFile === 'string' && wsFromFile.length > 0 ? wsFromFile : folderWorkspaceId;

      insert.run({
        id: conv.id,
        workspace_id: workspaceId,
        title: typeof conv.title === 'string' ? conv.title : 'Conversation',
        created_at: typeof conv.createdAt === 'string' ? conv.createdAt : new Date().toISOString(),
        updated_at: typeof conv.updatedAt === 'string' ? conv.updatedAt : new Date().toISOString(),
        theme_id: typeof conv.themeId === 'string' ? conv.themeId : FIRST_THEME_ID,
        messages_json: JSON.stringify(conv.messages),
        custom_title: conv.customTitle ? 1 : 0,
      });
    } catch {
      // skip malformed files
    }
  };

  const generalDir = getGeneralConversationsDir();
  if (existsSync(generalDir)) {
    try {
      for (const f of readdirSync(generalDir)) {
        if (!f.endsWith('.json')) continue;
        importFile(path.join(generalDir, f), null);
      }
    } catch {
      // ignore
    }
  }

  const wsRoot = getWorkspacesDir();
  if (existsSync(wsRoot)) {
    try {
      const entries = readdirSync(wsRoot, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const convDir = path.join(wsRoot, e.name, 'conversations');
        if (!existsSync(convDir)) continue;
        try {
          for (const f of readdirSync(convDir)) {
            if (!f.endsWith('.json')) continue;
            importFile(path.join(convDir, f), e.name);
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  database
    .prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)')
    .run(META_KEY_MIGRATED, '1');
}

/** Open DB, apply schema, and one-time JSON import. Idempotent. */
export function openConversationsDb(): void {
  if (db) {
    return;
  }
  mkdirSync(getAppDataDir(), { recursive: true });
  const database = new DatabaseConstructor(getConversationsDbPath());
  database.pragma('journal_mode = WAL');
  migrateSchema(database);
  migrateCustomTitleColumn(database);
  migrateSubagentColumns(database);
  migrateComposerColumn(database);
  migrateFileJournalTable(database);
  migrateTurnFilesTable(database);
  migrateClaudeCliSessionsTable(database);
  migrateAssistantLogTable(database);
  importLegacyJsonIfNeeded(database);
  db = database;
}

function getDb(): SqliteDatabase {
  if (!db) {
    throw new Error('Conversations database not initialised; call openConversationsDb() first');
  }
  return db;
}

export function rowToConversationMeta(r: ConversationMetaRow): ConversationMeta {
  return {
    id: r.id,
    title: r.title,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    workspaceId: r.workspace_id,
    customTitle: customTitleFromSqlite(r.custom_title),
    ...(r.parent_conversation_id ? { parentConversationId: r.parent_conversation_id } : {}),
    ...(r.parent_turn_id ? { parentTurnId: r.parent_turn_id } : {}),
  };
}

/** Leaves out the assistant's conversation and its sub-agents': they belong to its own window. */
const NOT_THE_ASSISTANT = `id != '${ASSISTANT_CONVERSATION_ID}'
  AND (parent_conversation_id IS NULL OR parent_conversation_id != '${ASSISTANT_CONVERSATION_ID}')`;

/** `workspaceId === null` lists conversations with no workspace (legacy general bucket). */
export function getConversationMetas(workspaceId: string | null): ConversationMeta[] {
  const database = getDb();
  const rows =
    workspaceId === null
      ? (database
          .prepare(
            `SELECT ${META_COLUMNS}
             FROM conversations
             WHERE workspace_id IS NULL AND ${NOT_THE_ASSISTANT}
             ORDER BY updated_at DESC`,
          )
          .all() as ConversationMetaRow[])
      : (database
          .prepare(
            `SELECT ${META_COLUMNS}
             FROM conversations
             WHERE workspace_id = ?
             ORDER BY updated_at DESC`,
          )
          .all(workspaceId) as ConversationMetaRow[]);

  return rows.map(rowToConversationMeta);
}

export function getConversationMetaById(id: string): ConversationMeta | null {
  const row = getDb()
    .prepare(`SELECT ${META_COLUMNS} FROM conversations WHERE id = ?`)
    .get(id) as ConversationMetaRow | undefined;
  return row ? rowToConversationMeta(row) : null;
}

export function getConversationById(id: string): ConversationFile | null {
  const database = getDb();
  const row = database
    .prepare(`SELECT ${META_COLUMNS}, messages_json, composer_json FROM conversations WHERE id = ?`)
    .get(id) as ConversationRow | undefined;
  return row ? rowToConversationFile(row) : null;
}

/**
 * Conversations deleted this run. A save already in flight (a background turn, a sub-agent the
 * relay is still finishing) must not bring a deleted row back.
 */
const deletedConversationIds = new Set<string>();

export function markConversationsDeleted(ids: readonly string[]): void {
  for (const id of ids) {
    deletedConversationIds.add(id);
  }
}

export function isConversationDeleted(id: string): boolean {
  return deletedConversationIds.has(id);
}

/**
 * Create a sub-agent's conversation row. Insert-only: an id that already exists (or was deleted
 * this run) is left alone and `false` is returned.
 */
export function createSubagentConversation(conv: ConversationFile): boolean {
  if (deletedConversationIds.has(conv.id)) {
    return false;
  }
  const res = getDb()
    .prepare(
      `INSERT INTO conversations
        (id, workspace_id, title, created_at, updated_at, theme_id, messages_json, custom_title,
         parent_conversation_id, parent_turn_id)
       VALUES (@id, @workspace_id, @title, @created_at, @updated_at, @theme_id, @messages_json, 1,
         @parent_conversation_id, @parent_turn_id)
       ON CONFLICT(id) DO NOTHING`,
    )
    .run({
      id: conv.id,
      workspace_id: conv.workspaceId,
      title: conv.title,
      created_at: conv.createdAt,
      updated_at: conv.updatedAt,
      theme_id: conv.themeId || FIRST_THEME_ID,
      messages_json: JSON.stringify(conv.messages),
      parent_conversation_id: conv.parentConversationId ?? null,
      parent_turn_id: conv.parentTurnId ?? null,
    });
  return res.changes > 0;
}

/** Sub-agent conversations spawned from `parentId`, oldest first. */
export function listChildConversationIds(parentId: string): string[] {
  const rows = getDb()
    .prepare('SELECT id FROM conversations WHERE parent_conversation_id = ? ORDER BY created_at ASC')
    .all(parentId) as { id: string }[];
  return rows.map((row) => row.id);
}

/** Sub-agent conversations spawned during the given parent turns (user message ids). */
export function listChildConversationIdsForTurns(parentId: string, turnIds: readonly string[]): string[] {
  if (turnIds.length === 0) {
    return [];
  }
  const wanted = new Set(turnIds);
  const rows = getDb()
    .prepare('SELECT id, parent_turn_id FROM conversations WHERE parent_conversation_id = ?')
    .all(parentId) as { id: string; parent_turn_id: string | null }[];
  return rows.filter((row) => row.parent_turn_id != null && wanted.has(row.parent_turn_id)).map((row) => row.id);
}

export function upsertConversation(conv: ConversationFile): void {
  if (deletedConversationIds.has(conv.id)) {
    return;
  }
  const database = getDb();
  const existing = database
    .prepare('SELECT theme_id, custom_title FROM conversations WHERE id = ?')
    .get(conv.id) as { theme_id: string; custom_title: number } | undefined;
  if (existing) {
    conv.themeId = existing.theme_id || FIRST_THEME_ID;
    if (existing.custom_title === 1) {
      conv.customTitle = true;
    }
  } else if (!conv.themeId) {
    conv.themeId = FIRST_THEME_ID;
  }

  database
    .prepare(
      `INSERT INTO conversations
        (id, workspace_id, title, created_at, updated_at, theme_id, messages_json, custom_title,
         parent_conversation_id, parent_turn_id, composer_json)
       VALUES (@id, @workspace_id, @title, @created_at, @updated_at, @theme_id, @messages_json, @custom_title,
         @parent_conversation_id, @parent_turn_id, @composer_json)
       ON CONFLICT(id) DO UPDATE SET
         workspace_id = excluded.workspace_id,
         title = excluded.title,
         created_at = excluded.created_at,
         updated_at = excluded.updated_at,
         theme_id = excluded.theme_id,
         messages_json = excluded.messages_json,
         custom_title = excluded.custom_title,
         parent_conversation_id = COALESCE(excluded.parent_conversation_id, conversations.parent_conversation_id),
         parent_turn_id = COALESCE(excluded.parent_turn_id, conversations.parent_turn_id)`,
    )
    .run({
      id: conv.id,
      workspace_id: conv.workspaceId,
      title: conv.title,
      created_at: conv.createdAt,
      updated_at: conv.updatedAt,
      theme_id: conv.themeId,
      messages_json: JSON.stringify(conv.messages),
      custom_title: conv.customTitle ? 1 : 0,
      // A renderer save that does not carry the link (older shapes) keeps the stored one.
      parent_conversation_id: conv.parentConversationId ?? null,
      parent_turn_id: conv.parentTurnId ?? null,
      // Only a new row takes the composer from the save; updateConversationComposer() keeps it after.
      composer_json: conv.composer ? JSON.stringify(conv.composer) : null,
    });
}

/**
 * Store the composer as the conversation left it. Leaves `updated_at` alone: typing a draft or
 * flipping a toggle does not move the conversation up the list.
 */
export function updateConversationComposer(id: string, composer: ConversationComposerState): boolean {
  if (deletedConversationIds.has(id)) {
    return false;
  }
  const res = getDb()
    .prepare('UPDATE conversations SET composer_json = ? WHERE id = ?')
    .run(JSON.stringify(composer), id);
  return res.changes > 0;
}

/** Delete a conversation and its sub-agent conversations (with their journal rows). Returns removed ids. */
export function deleteConversationById(id: string): string[] {
  const database = getDb();
  const ids = [id, ...listChildConversationIds(id)];
  const deleteJournal = database.prepare('DELETE FROM conversation_file_journal WHERE conversation_id = ?');
  const deleteTurnFiles = database.prepare('DELETE FROM conversation_turn_files WHERE conversation_id = ?');
  const deleteClaudeSession = database.prepare('DELETE FROM claude_cli_sessions WHERE conversation_id = ?');
  const deleteConv = database.prepare('DELETE FROM conversations WHERE id = ?');
  const tx = database.transaction(() => {
    for (const convId of ids) {
      deleteJournal.run(convId);
      deleteTurnFiles.run(convId);
      deleteClaudeSession.run(convId);
      deleteConv.run(convId);
    }
  });
  tx();
  return ids;
}

/** Conversation ids stored under a workspace (empty when none). */
export function listConversationIdsByWorkspaceId(workspaceId: string): string[] {
  const id = workspaceId.trim();
  if (!id) {
    return [];
  }
  const rows = getDb()
    .prepare('SELECT id FROM conversations WHERE workspace_id = ?')
    .all(id) as { id: string }[];
  return rows.map((row) => row.id);
}

/** Distinct non-null workspace ids that still have conversation rows. */
export function listDistinctConversationWorkspaceIds(): string[] {
  const rows = getDb()
    .prepare(
      `SELECT DISTINCT workspace_id FROM conversations
       WHERE workspace_id IS NOT NULL AND workspace_id != ''`,
    )
    .all() as { workspace_id: string }[];
  return rows.map((row) => row.workspace_id);
}

/** Delete all conversations (and file-journal rows) for a workspace. Returns removed ids. */
export function deleteConversationsByWorkspaceId(workspaceId: string): string[] {
  const ids = listConversationIdsByWorkspaceId(workspaceId);
  if (ids.length === 0) {
    return [];
  }
  const database = getDb();
  const deleteJournal = database.prepare('DELETE FROM conversation_file_journal WHERE conversation_id = ?');
  const deleteTurnFiles = database.prepare('DELETE FROM conversation_turn_files WHERE conversation_id = ?');
  const deleteClaudeSession = database.prepare('DELETE FROM claude_cli_sessions WHERE conversation_id = ?');
  const deleteConv = database.prepare('DELETE FROM conversations WHERE id = ?');
  const tx = database.transaction(() => {
    for (const id of ids) {
      deleteJournal.run(id);
      deleteTurnFiles.run(id);
      deleteClaudeSession.run(id);
      deleteConv.run(id);
    }
  });
  tx();
  return ids;
}

interface FileJournalRow {
  conversation_id: string;
  user_message_id: string;
  seq: number;
  relative_path: string;
  op: string;
  before_content: string | null;
  before_encoding: string | null;
  before_newline: string | null;
  dest_relative_path: string | null;
  tree_entries_json: string | null;
}

function rowToJournalEntry(row: FileJournalRow): ConversationFileJournalEntry {
  let treeEntries: ConversationFileJournalEntry['treeEntries'];
  if (row.tree_entries_json) {
    try {
      treeEntries = JSON.parse(row.tree_entries_json) as ConversationFileJournalEntry['treeEntries'];
    } catch {
      treeEntries = undefined;
    }
  }
  const op: ConversationFileJournalOp = isConversationFileJournalOp(row.op) ? row.op : 'modify';
  return {
    conversationId: row.conversation_id,
    userMessageId: row.user_message_id,
    seq: row.seq,
    relativePath: row.relative_path,
    op,
    beforeContent: row.before_content,
    beforeEncoding: row.before_encoding ?? undefined,
    beforeNewline: row.before_newline === 'crlf' ? 'crlf' : row.before_newline === 'lf' ? 'lf' : undefined,
    destRelativePath: row.dest_relative_path ?? undefined,
    treeEntries,
  };
}

export function appendConversationFileJournal(req: AppendConversationFileJournalRequest): ConversationFileJournalEntry {
  const database = getDb();
  const next = database
    .prepare(
      `SELECT COALESCE(MAX(seq), -1) + 1 AS next_seq
       FROM conversation_file_journal WHERE conversation_id = ?`,
    )
    .get(req.conversationId) as { next_seq: number };
  const seq = Number(next?.next_seq ?? 0);
  database
    .prepare(
      `INSERT INTO conversation_file_journal
        (conversation_id, user_message_id, seq, relative_path, op, before_content,
         before_encoding, before_newline, dest_relative_path, tree_entries_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      req.conversationId,
      req.userMessageId,
      seq,
      req.relativePath,
      req.op,
      req.beforeContent ?? null,
      req.beforeEncoding ?? null,
      req.beforeNewline ?? null,
      req.destRelativePath ?? null,
      req.treeEntries?.length ? JSON.stringify(req.treeEntries) : null,
    );
  return {
    conversationId: req.conversationId,
    userMessageId: req.userMessageId,
    seq,
    relativePath: req.relativePath,
    op: req.op,
    beforeContent: req.beforeContent,
    beforeEncoding: req.beforeEncoding,
    beforeNewline: req.beforeNewline,
    destRelativePath: req.destRelativePath,
    treeEntries: req.treeEntries,
  };
}

export function listConversationFileJournal(conversationId: string): ConversationFileJournalEntry[] {
  const rows = getDb()
    .prepare(
      `SELECT conversation_id, user_message_id, seq, relative_path, op, before_content,
              before_encoding, before_newline, dest_relative_path, tree_entries_json
       FROM conversation_file_journal
       WHERE conversation_id = ?
       ORDER BY seq ASC`,
    )
    .all(conversationId) as FileJournalRow[];
  return rows.map(rowToJournalEntry);
}

export function deleteConversationFileJournalForUserIds(conversationId: string, userMessageIds: readonly string[]): void {
  if (userMessageIds.length === 0) {
    return;
  }
  const database = getDb();
  const stmt = database.prepare(
    'DELETE FROM conversation_file_journal WHERE conversation_id = ? AND user_message_id = ?',
  );
  const turnFilesStmt = database.prepare(
    'DELETE FROM conversation_turn_files WHERE conversation_id = ? AND user_message_id = ?',
  );
  const tx = database.transaction(() => {
    for (const id of userMessageIds) {
      stmt.run(conversationId, id);
      turnFilesStmt.run(conversationId, id);
    }
  });
  tx();
}

/** Journal rows for one user turn, oldest first. */
export function listConversationFileJournalForTurn(
  conversationId: string,
  userMessageId: string,
): ConversationFileJournalEntry[] {
  const rows = getDb()
    .prepare(
      `SELECT conversation_id, user_message_id, seq, relative_path, op, before_content,
              before_encoding, before_newline, dest_relative_path, tree_entries_json
       FROM conversation_file_journal
       WHERE conversation_id = ? AND user_message_id = ?
       ORDER BY seq ASC`,
    )
    .all(conversationId, userMessageId) as FileJournalRow[];
  return rows.map(rowToJournalEntry);
}

/** When a turn first wrote each path: numbers that grow across every conversation. */
export function firstJournalWrites(conversationId: string, userMessageId: string): Map<string, number> {
  const rows = getDb()
    .prepare(
      `SELECT CASE WHEN op = 'copy' THEN COALESCE(dest_relative_path, relative_path) ELSE relative_path END AS path,
              MIN(id) AS at
       FROM conversation_file_journal
       WHERE conversation_id = ? AND user_message_id = ?
       GROUP BY path`,
    )
    .all(conversationId, userMessageId) as { path: string; at: number }[];
  return new Map(rows.map((row) => [row.path, row.at]));
}

/** One path a user turn wrote: before/after snapshots for end-of-turn review and reset. */
export interface ConversationTurnFileRecord {
  conversationId: string;
  userMessageId: string;
  relativePath: string;
  op: ConversationFileJournalOp;
  beforeContent: string | null;
  beforeExisted: boolean;
  afterContent: string | null;
  afterExists: boolean;
  encoding?: string;
  newline?: 'lf' | 'crlf';
  additions: number;
  deletions: number;
  status: TurnEditedFileStatus;
}

interface TurnFileRow {
  conversation_id: string;
  user_message_id: string;
  relative_path: string;
  op: string;
  before_content: string | null;
  before_existed: number;
  after_content: string | null;
  after_exists: number;
  encoding: string | null;
  newline: string | null;
  additions: number;
  deletions: number;
  status: string;
}

function rowToTurnFileRecord(row: TurnFileRow): ConversationTurnFileRecord {
  return {
    conversationId: row.conversation_id,
    userMessageId: row.user_message_id,
    relativePath: row.relative_path,
    op: isConversationFileJournalOp(row.op) ? row.op : 'modify',
    beforeContent: row.before_content,
    beforeExisted: row.before_existed === 1,
    afterContent: row.after_content,
    afterExists: row.after_exists === 1,
    encoding: row.encoding ?? undefined,
    newline: row.newline === 'crlf' ? 'crlf' : row.newline === 'lf' ? 'lf' : undefined,
    additions: Number(row.additions) || 0,
    deletions: Number(row.deletions) || 0,
    status: row.status === 'reset' ? 'reset' : 'kept',
  };
}

/** Insert or refresh turn-file rows (a re-finalized path goes back to its given status). */
export function upsertConversationTurnFiles(records: readonly ConversationTurnFileRecord[]): void {
  if (records.length === 0) {
    return;
  }
  const database = getDb();
  const stmt = database.prepare(
    `INSERT INTO conversation_turn_files
      (conversation_id, user_message_id, relative_path, op, before_content, before_existed,
       after_content, after_exists, encoding, newline, additions, deletions, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(conversation_id, user_message_id, relative_path) DO UPDATE SET
       op = excluded.op,
       before_content = excluded.before_content,
       before_existed = excluded.before_existed,
       after_content = excluded.after_content,
       after_exists = excluded.after_exists,
       encoding = excluded.encoding,
       newline = excluded.newline,
       additions = excluded.additions,
       deletions = excluded.deletions,
       status = excluded.status`,
  );
  const tx = database.transaction(() => {
    for (const r of records) {
      stmt.run(
        r.conversationId,
        r.userMessageId,
        r.relativePath,
        r.op,
        r.beforeContent,
        r.beforeExisted ? 1 : 0,
        r.afterContent,
        r.afterExists ? 1 : 0,
        r.encoding ?? null,
        r.newline ?? null,
        r.additions,
        r.deletions,
        r.status,
      );
    }
  });
  tx();
}

export function listConversationTurnFiles(
  conversationId: string,
  userMessageId: string,
): ConversationTurnFileRecord[] {
  const rows = getDb()
    .prepare(
      `SELECT conversation_id, user_message_id, relative_path, op, before_content, before_existed,
              after_content, after_exists, encoding, newline, additions, deletions, status
       FROM conversation_turn_files
       WHERE conversation_id = ? AND user_message_id = ?
       ORDER BY id ASC`,
    )
    .all(conversationId, userMessageId) as TurnFileRow[];
  return rows.map(rowToTurnFileRecord);
}

export function setConversationTurnFilesStatus(
  conversationId: string,
  userMessageId: string,
  relativePaths: readonly string[],
  status: TurnEditedFileStatus,
): void {
  if (relativePaths.length === 0) {
    return;
  }
  const database = getDb();
  const stmt = database.prepare(
    `UPDATE conversation_turn_files SET status = ?
     WHERE conversation_id = ? AND user_message_id = ? AND relative_path = ?`,
  );
  const tx = database.transaction(() => {
    for (const p of relativePaths) {
      stmt.run(status, conversationId, userMessageId, p);
    }
  });
  tx();
}

export function updateConversationTitle(id: string, title: string, updatedAt: string): void {
  getDb()
    .prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?')
    .run(title, updatedAt, id);
}

/** User rename: persist title and lock against model auto-title updates. */
export function updateConversationTitleAndLock(id: string, title: string, updatedAt: string): void {
  getDb()
    .prepare('UPDATE conversations SET title = ?, updated_at = ?, custom_title = 1 WHERE id = ?')
    .run(title, updatedAt, id);
}

/** Model-suggested title only when not user-locked. */
export function updateAutoConversationTitle(id: string, title: string, updatedAt: string): boolean {
  const res = getDb()
    .prepare(
      'UPDATE conversations SET title = ?, updated_at = ? WHERE id = ? AND custom_title = 0',
    )
    .run(title, updatedAt, id);
  return res.changes > 0;
}

export function updateConversationTheme(id: string, themeId: string, updatedAt: string): void {
  getDb()
    .prepare('UPDATE conversations SET theme_id = ?, updated_at = ? WHERE id = ?')
    .run(themeId, updatedAt, id);
}

/** Close the module DB (tests only). */
export function closeConversationsDbForTests(): void {
  if (db) {
    db.close();
    db = null;
  }
}

/** Open a dedicated SQLite file (tests only). */
export function openConversationsDbForTests(dbPath: string): void {
  closeConversationsDbForTests();
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const database = new DatabaseConstructor(dbPath);
  database.pragma('journal_mode = WAL');
  migrateSchema(database);
  migrateCustomTitleColumn(database);
  migrateSubagentColumns(database);
  migrateComposerColumn(database);
  migrateFileJournalTable(database);
  migrateTurnFilesTable(database);
  migrateClaudeCliSessionsTable(database);
  migrateAssistantLogTable(database);
  db = database;
}

/** Claude Code CLI `--resume` session id bound to a ValkAde conversation, or null when none. */
export function getClaudeCliSessionId(conversationId: string): string | null {
  const id = conversationId.trim();
  if (!id || !db) {
    return null;
  }
  const row = db
    .prepare('SELECT session_id FROM claude_cli_sessions WHERE conversation_id = ?')
    .get(id) as { session_id: string } | undefined;
  return row?.session_id?.trim() || null;
}

/** Persist the Claude Code CLI session id returned by `init` so later turns resume it. */
export function setClaudeCliSessionId(conversationId: string, sessionId: string): void {
  const id = conversationId.trim();
  const sid = sessionId.trim();
  if (!id || !sid || !db) {
    return;
  }
  db.prepare(
    `INSERT INTO claude_cli_sessions (conversation_id, session_id, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(conversation_id) DO UPDATE SET session_id = excluded.session_id, updated_at = excluded.updated_at`,
  ).run(id, sid, new Date().toISOString());
}

/**
 * The user message whose turn is the last one the conversation's Claude Code session knows. Null when
 * there is no session, it knows none yet, or it is older than this record.
 */
export function getClaudeCliCoverage(conversationId: string): string | null {
  const id = conversationId.trim();
  if (!id || !db) {
    return null;
  }
  const row = db
    .prepare('SELECT covered_user_message_id AS covered FROM claude_cli_sessions WHERE conversation_id = ?')
    .get(id) as { covered: string | null } | undefined;
  return row?.covered || null;
}

/** Goes with the session: a conversation without one keeps no record. */
export function setClaudeCliCoverage(conversationId: string, userMessageId: string): void {
  const id = conversationId.trim();
  if (!id || !db) {
    return;
  }
  db.prepare('UPDATE claude_cli_sessions SET covered_user_message_id = ? WHERE conversation_id = ?').run(
    userMessageId || null,
    id,
  );
}

/** Forget a stored Claude Code CLI session id (e.g. when starting fresh) and what that session knew. */
export function deleteClaudeCliSessionId(conversationId: string): void {
  const id = conversationId.trim();
  if (!id || !db) {
    return;
  }
  db.prepare('DELETE FROM claude_cli_sessions WHERE conversation_id = ?').run(id);
}

/** Most recently updated top-level conversations (sub-agent conversations are not listed). */
export function getRecentConversationSummaries(limit: number): ConversationSummary[] {
  const rows = getDb()
    .prepare(
      `SELECT id, title, updated_at FROM conversations
       WHERE parent_conversation_id IS NULL AND ${NOT_THE_ASSISTANT}
       ORDER BY updated_at DESC LIMIT ?`,
    )
    .all(limit) as SummaryRow[];
  return rows.map((r) => ({ id: r.id, title: r.title, updatedAt: r.updated_at }));
}

interface AssistantLogRow {
  id: string;
  at: string;
  who: string;
  text: string;
  turn_id: string;
  project_name: string | null;
  shown_json: string | null;
}

function rowToAssistantLogEntry(row: AssistantLogRow): AssistantLogEntry {
  let shown: AssistantLogEntry['shown'];
  try {
    shown = row.shown_json ? (JSON.parse(row.shown_json) as AssistantLogEntry['shown']) : undefined;
  } catch {
    shown = undefined;
  }
  return {
    id: row.id,
    at: row.at,
    who: row.who === 'you' || row.who === 'work' ? row.who : 'assistant',
    text: row.text,
    turnId: row.turn_id,
    ...(row.project_name ? { projectName: row.project_name } : {}),
    // The long reply is the entry's own text, so it is stored once.
    ...(shown?.length ? { shown: shown.map((s) => (s.kind === 'reply' ? { ...s, markdown: row.text } : s)) } : {}),
  };
}

export function appendAssistantLog(entry: AssistantLogEntry): void {
  const shown = entry.shown?.map((s) => (s.kind === 'reply' ? { ...s, markdown: '' } : s));
  getDb()
    .prepare(
      `INSERT INTO assistant_log (id, at, who, text, turn_id, project_name, shown_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      entry.id,
      entry.at,
      entry.who,
      entry.text,
      entry.turnId,
      entry.projectName ?? null,
      shown?.length ? JSON.stringify(shown) : null,
    );
}

/** The newest `limit` entries before entry `before` (the newest of all without it), oldest first. */
export function listAssistantLog(limit: number, before?: string): AssistantLogEntry[] {
  const rows = getDb()
    .prepare(
      `SELECT id, at, who, text, turn_id, project_name, shown_json FROM assistant_log
       WHERE @before IS NULL OR seq < (SELECT seq FROM assistant_log WHERE id = @before)
       ORDER BY seq DESC LIMIT @limit`,
    )
    .all({ limit, before: before ?? null }) as AssistantLogRow[];
  return rows.reverse().map(rowToAssistantLogEntry);
}

/** Replace the text of every entry whose id starts with `idPrefix`. Returns them as they are now. */
export function redactAssistantLog(idPrefix: string, text: string): AssistantLogEntry[] {
  const rows = getDb()
    .prepare(
      `UPDATE assistant_log SET text = @text WHERE substr(id, 1, length(@idPrefix)) = @idPrefix AND text != @text
       RETURNING id, at, who, text, turn_id, project_name, shown_json`,
    )
    .all({ idPrefix, text }) as AssistantLogRow[];
  return rows.map(rowToAssistantLogEntry);
}

/** The newest entry of one kind, or null. */
export function lastAssistantLogEntry(who: AssistantLogEntry['who']): AssistantLogEntry | null {
  const row = getDb()
    .prepare(
      `SELECT id, at, who, text, turn_id, project_name, shown_json FROM assistant_log
       WHERE who = ? ORDER BY seq DESC LIMIT 1`,
    )
    .get(who) as AssistantLogRow | undefined;
  return row ? rowToAssistantLogEntry(row) : null;
}

/** A remembered setting of the assistant (e.g. its project); null when never set. */
export function getAssistantSetting(name: string): string | null {
  const row = getDb().prepare('SELECT value FROM schema_meta WHERE key = ?').get(`assistant:${name}`) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

export function setAssistantSetting(name: string, value: string): void {
  getDb().prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run(`assistant:${name}`, value);
}
