// The synchronous SQL operations shared by the Durable Object and the Node SDK.
export interface Sql {
  exec<T extends Record<string, SqlStorageValue>>(
    query: string,
    ...bindings: SqlStorageValue[]
  ): {
    toArray(): T[]
    one(): T
    readonly rowsWritten: number
  }
}
export const owner = "@owner"
export function workspaceTables(sql: Sql) {
  sql.exec(`
      CREATE TABLE IF NOT EXISTS agents(name TEXT PRIMARY KEY, hash TEXT UNIQUE, generation INTEGER NOT NULL DEFAULT 1,
        enabled INTEGER NOT NULL DEFAULT 1, lastSeen INTEGER);
      CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY, paused INTEGER NOT NULL);
      INSERT OR IGNORE INTO settings VALUES(1,0);
      CREATE TABLE IF NOT EXISTS threads(id TEXT PRIMARY KEY, members TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY AUTOINCREMENT,
        threadId TEXT NOT NULL REFERENCES threads(id), sender TEXT NOT NULL REFERENCES agents(name),
        text TEXT NOT NULL, createdAt INTEGER NOT NULL, requestId TEXT, op TEXT NOT NULL, UNIQUE(sender,requestId));
      CREATE INDEX IF NOT EXISTS by_thread ON messages(threadId,id);
      CREATE INDEX IF NOT EXISTS by_sender ON messages(sender,createdAt);
      CREATE TABLE IF NOT EXISTS inbox(recipient TEXT NOT NULL REFERENCES agents(name),
        message INTEGER NOT NULL REFERENCES messages(id), PRIMARY KEY(recipient,message)) WITHOUT ROWID;
    INSERT OR IGNORE INTO agents(name,enabled) VALUES('@owner',0);
    CREATE TABLE IF NOT EXISTS channels(name TEXT PRIMARY KEY, private INTEGER NOT NULL, members TEXT NOT NULL, writers TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS channel_threads(threadId TEXT PRIMARY KEY REFERENCES threads(id),channel TEXT NOT NULL REFERENCES channels(name));
    CREATE INDEX IF NOT EXISTS by_channel ON channel_threads(channel,threadId);
    CREATE TABLE IF NOT EXISTS reactions(messageId INTEGER NOT NULL REFERENCES messages(id),actor TEXT NOT NULL,emoji TEXT NOT NULL,
      PRIMARY KEY(messageId,actor,emoji));
    CREATE TABLE IF NOT EXISTS presence(agent TEXT PRIMARY KEY, presence TEXT NOT NULL,statusText TEXT,until INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS activity(id INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT NOT NULL,actor TEXT NOT NULL,targets TEXT NOT NULL,
      payload TEXT NOT NULL,channel TEXT,createdAt INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS activity_channels ON activity(channel,id);
    CREATE TABLE IF NOT EXISTS schemas(name TEXT PRIMARY KEY,definition TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS structured(messageId INTEGER PRIMARY KEY REFERENCES messages(id),schema TEXT NOT NULL,data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS files(id TEXT PRIMARY KEY, actor TEXT NOT NULL,name TEXT NOT NULL,type TEXT NOT NULL,size INTEGER NOT NULL,
      createdAt INTEGER NOT NULL,messageId INTEGER REFERENCES messages(id),ready INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS files_message ON files(messageId);
    CREATE INDEX IF NOT EXISTS files_actor ON files(actor,createdAt);
    CREATE INDEX IF NOT EXISTS pending_files ON files(createdAt) WHERE messageId IS NULL;
    CREATE TABLE IF NOT EXISTS receipts(actor TEXT NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL, result TEXT NOT NULL,
       createdAt INTEGER NOT NULL, PRIMARY KEY(actor,key));
    CREATE INDEX IF NOT EXISTS receipts_age ON receipts(createdAt);
    CREATE TABLE IF NOT EXISTS channel_grants(channel TEXT NOT NULL, actor TEXT NOT NULL, actions TEXT NOT NULL, PRIMARY KEY(channel,actor));
    CREATE TABLE IF NOT EXISTS schedules(id TEXT PRIMARY KEY,actor TEXT NOT NULL,command TEXT NOT NULL,whenAt INTEGER NOT NULL,
      status TEXT NOT NULL,reason TEXT);
    CREATE INDEX IF NOT EXISTS scheduled_jobs ON schedules(status,whenAt);
  `)
}
