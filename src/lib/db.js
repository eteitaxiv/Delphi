import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { nanoid } from 'nanoid';

export class Db {
  constructor(filePath) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.db = new Database(filePath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.migrate();
    this.removeFinancialFields();
  }

  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK(role IN ('question','answer')),
        content TEXT NOT NULL,
        request_id TEXT,
        model TEXT,
        status TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS citations (
        id INTEGER PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL,
        title TEXT,
        url TEXT NOT NULL,
        author TEXT,
        published TEXT,
        favicon TEXT,
        snippet TEXT,
        UNIQUE(message_id, ordinal)
      );
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_citations_message ON citations(message_id, ordinal);
    `);
  }

  removeFinancialFields() {
    const columns = this.db.prepare('PRAGMA table_info(messages)').all().map(column => column.name);
    if (columns.includes('cost_usd')) {
      this.db.transaction(() => {
        const messages = this.db.prepare('SELECT id, thread_id, role, content, request_id, model, status, created_at FROM messages').all();
        const citations = this.db.prepare('SELECT message_id, ordinal, title, url, author, published, favicon, snippet FROM citations ORDER BY message_id, ordinal').all();
        this.db.exec('DROP TABLE citations');
        this.db.exec('DROP TABLE messages');
        this.db.exec(`CREATE TABLE messages (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK(role IN ('question','answer')),
          content TEXT NOT NULL,
          request_id TEXT,
          model TEXT,
          status TEXT,
          created_at TEXT NOT NULL
        )`);
        this.db.exec(`CREATE TABLE citations (
          id INTEGER PRIMARY KEY,
          message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
          ordinal INTEGER NOT NULL,
          title TEXT,
          url TEXT NOT NULL,
          author TEXT,
          published TEXT,
          favicon TEXT,
          snippet TEXT,
          UNIQUE(message_id, ordinal)
        )`);
        this.db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, created_at)`);
        this.db.exec(`CREATE INDEX IF NOT EXISTS idx_citations_message ON citations(message_id, ordinal)`);
        const insertMessage = this.db.prepare('INSERT INTO messages(id,thread_id,role,content,request_id,model,status,created_at) VALUES (?,?,?,?,?,?,?,?)');
        for (const message of messages) insertMessage.run(message.id, message.thread_id, message.role, message.content, message.request_id, message.model, message.status, message.created_at);
        const insertCitation = this.db.prepare('INSERT INTO citations(message_id,ordinal,title,url,author,published,favicon,snippet) VALUES (?,?,?,?,?,?,?,?)');
        for (const citation of citations) insertCitation.run(citation.message_id, citation.ordinal, citation.title, citation.url, citation.author, citation.published, citation.favicon, citation.snippet);
      })();
    }
    this.db.prepare("DELETE FROM meta WHERE key IN ('ledger_exhausted','authoritative_spend','balance_synced_at','key_valid')").run();
  }

  now() {
    return new Date().toISOString();
  }

  createThread(title) {
    const id = nanoid(12);
    const now = this.now();
    this.db.prepare('INSERT INTO threads(id,title,created_at,updated_at) VALUES (?,?,?,?)').run(id, title, now, now);
    return this.getThread(id);
  }

  getThread(id) {
    return this.db.prepare('SELECT * FROM threads WHERE id=?').get(id);
  }

  insertQuestion(threadId, content) {
    const id = nanoid(12);
    const now = this.now();
    this.db.prepare('INSERT INTO messages(id,thread_id,role,content,created_at) VALUES (?,?,?,?,?)').run(id, threadId, 'question', content, now);
    this.db.prepare('UPDATE threads SET updated_at=? WHERE id=?').run(now, threadId);
    return { id, thread_id: threadId, role: 'question', content, request_id: null, model: null, status: null, created_at: now };
  }

  markQuestionInterrupted(questionId) {
    this.db.prepare("UPDATE messages SET status='interrupted' WHERE id=? AND role='question'").run(questionId);
  }

  insertAnswer({ threadId, content, requestId, model }) {
    const id = nanoid(12);
    const now = this.now();
    const tx = this.db.transaction(() => {
      this.db.prepare('INSERT INTO messages(id,thread_id,role,content,request_id,model,created_at) VALUES (?,?,?,?,?,?,?)')
        .run(id, threadId, 'answer', content, requestId, model, now);
      this.db.prepare('UPDATE threads SET updated_at=? WHERE id=?').run(now, threadId);
    });
    tx();
    return { id, thread_id: threadId, role: 'answer', content, request_id: requestId, model, created_at: now, citations: [] };
  }

  insertCitations(messageId, citations) {
    const stmt = this.db.prepare('INSERT OR REPLACE INTO citations(message_id,ordinal,title,url,author,published,favicon,snippet) VALUES (?,?,?,?,?,?,?,?)');
    const tx = this.db.transaction(() => {
      citations.forEach((citation, i) => stmt.run(messageId, i + 1, citation.title || null, citation.url, citation.author || null, citation.published || null, citation.favicon || null, citation.snippet || null));
    });
    tx();
  }

  listThreads() {
    return this.db.prepare(`
      SELECT t.id, t.title, t.created_at, t.updated_at,
             COUNT(m.id) AS message_count
      FROM threads t
      LEFT JOIN messages m ON m.thread_id=t.id
      GROUP BY t.id
      ORDER BY t.updated_at DESC
    `).all();
  }

  getThreadDetail(id) {
    const thread = this.getThread(id);
    if (!thread) return null;
    const messages = this.db.prepare("SELECT id,thread_id,role,content,request_id,model,status,created_at FROM messages WHERE thread_id=? ORDER BY created_at, CASE WHEN role='question' THEN 0 ELSE 1 END").all(id);
    const citationStmt = this.db.prepare('SELECT ordinal,title,url,author,published,favicon,snippet FROM citations WHERE message_id=? ORDER BY ordinal');
    for (const message of messages) message.citations = message.role === 'answer' ? citationStmt.all(message.id) : [];
    return { thread, messages };
  }

  searchThreads(query) {
    const q = `%${query.toLowerCase()}%`;
    return this.db.prepare(`
      SELECT t.id, t.title, t.created_at, t.updated_at,
             COUNT(m.id) AS message_count
      FROM threads t
      LEFT JOIN messages m ON m.thread_id=t.id
      WHERE lower(t.title) LIKE ? OR EXISTS (SELECT 1 FROM messages x WHERE x.thread_id=t.id AND lower(x.content) LIKE ?)
      GROUP BY t.id
      ORDER BY t.updated_at DESC
    `).all(q, q);
  }

  deleteThread(id) {
    return this.db.prepare('DELETE FROM threads WHERE id=?').run(id).changes > 0;
  }

  updateThreadTitleIfFirstQuestion(threadId, questionId) {
    const row = this.db.prepare('SELECT id, content FROM messages WHERE thread_id=? ORDER BY created_at LIMIT 1').get(threadId);
    if (!row || row.id !== questionId) return;
    const title = row.content.replace(/\s+/g, ' ').trim().slice(0, 60);
    this.db.prepare('UPDATE threads SET title=? WHERE id=?').run(title, threadId);
  }

  threadHistoryForContext(threadId) {
    return this.db.prepare(`
      SELECT role, content FROM messages
      WHERE thread_id=? AND role IN ('question','answer') AND status IS NOT 'interrupted'
      ORDER BY created_at DESC LIMIT 2
    `).all(threadId).reverse();
  }

  getMeta(key) {
    const row = this.db.prepare('SELECT value FROM meta WHERE key=?').get(key);
    return row ? row.value : null;
  }

  setMeta(key, value) {
    this.db.prepare('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value));
  }

  close() {
    this.db.close();
  }
}

export default Db;
