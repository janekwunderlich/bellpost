import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core"

const timestamp = () => integer({ mode: "timestamp_ms" })
const timestamps = () => ({ createdAt: timestamp().notNull(), updatedAt: timestamp().notNull() })

const user = sqliteTable("auth_user", {
  id: text().primaryKey(),
  name: text().notNull(),
  email: text().notNull().unique(),
  emailVerified: integer({ mode: "boolean" }).notNull().default(false),
  image: text(),
  ...timestamps(),
})

const userId = () =>
  text()
    .notNull()
    .references(() => user.id, { onDelete: "cascade" })

const account = sqliteTable(
  "auth_account",
  {
    id: text().primaryKey(),
    accountId: text().notNull(),
    providerId: text().notNull(),
    userId: userId(),
    accessToken: text(),
    refreshToken: text(),
    idToken: text(),
    accessTokenExpiresAt: timestamp(),
    refreshTokenExpiresAt: timestamp(),
    scope: text(),
    password: text(),
    ...timestamps(),
  },
  (table) => [index("auth_account_user").on(table.userId)],
)

const session = sqliteTable(
  "auth_session",
  {
    id: text().primaryKey(),
    expiresAt: timestamp().notNull(),
    token: text().notNull().unique(),
    ipAddress: text(),
    userAgent: text(),
    userId: userId(),
    ...timestamps(),
  },
  (table) => [index("auth_session_user").on(table.userId)],
)

const verification = sqliteTable(
  "auth_verification",
  {
    id: text().primaryKey(),
    identifier: text().notNull(),
    value: text().notNull(),
    expiresAt: timestamp().notNull(),
    ...timestamps(),
  },
  (table) => [index("auth_verification_identifier").on(table.identifier)],
)

const passkey = sqliteTable("auth_passkey", {
  id: text().primaryKey(),
  name: text(),
  publicKey: text().notNull(),
  // Concurrent enrollment attempts must never create a second owner credential.
  userId: userId().unique(),
  credentialID: text().notNull().unique(),
  counter: integer().notNull(),
  deviceType: text().notNull(),
  backedUp: integer({ mode: "boolean" }).notNull(),
  transports: text(),
  createdAt: timestamp(),
  aaguid: text(),
})

export const schema = { user, account, session, verification, passkey }

export function migrateAuth(sql: SqlStorage) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS auth_user(
      id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
      emailVerified INTEGER NOT NULL DEFAULT 0, image TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS auth_account(
      id TEXT PRIMARY KEY NOT NULL, accountId TEXT NOT NULL, providerId TEXT NOT NULL,
      userId TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
      accessToken TEXT, refreshToken TEXT, idToken TEXT, accessTokenExpiresAt INTEGER,
      refreshTokenExpiresAt INTEGER, scope TEXT, password TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS auth_account_user ON auth_account(userId);
    CREATE TABLE IF NOT EXISTS auth_session(
      id TEXT PRIMARY KEY NOT NULL, expiresAt INTEGER NOT NULL, token TEXT NOT NULL UNIQUE, ipAddress TEXT,
      userAgent TEXT, userId TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
      createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS auth_session_user ON auth_session(userId);
    CREATE TABLE IF NOT EXISTS auth_verification(
      id TEXT PRIMARY KEY NOT NULL, identifier TEXT NOT NULL, value TEXT NOT NULL,
      expiresAt INTEGER NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS auth_verification_identifier ON auth_verification(identifier);
    CREATE TABLE IF NOT EXISTS auth_passkey(
      id TEXT PRIMARY KEY NOT NULL, name TEXT, publicKey TEXT NOT NULL,
      userId TEXT NOT NULL UNIQUE REFERENCES auth_user(id) ON DELETE CASCADE,
      credentialID TEXT NOT NULL UNIQUE, counter INTEGER NOT NULL, deviceType TEXT NOT NULL,
      backedUp INTEGER NOT NULL, transports TEXT, createdAt INTEGER, aaguid TEXT);
  `)
}
