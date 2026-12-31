import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * Tabelle admin_audit und Schema admin_auth. Beide sind ungenutzt: Die
 * Anwendung, für die sie gedacht waren, ging nie in Betrieb. Die Migration
 * bleibt, weil sie bereits ausgeführt wurde (Kysely verlangt jede
 * angewendete Migration im Ordner). Die API liest und schreibt nichts davon.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE admin_audit (
      id BIGSERIAL PRIMARY KEY,
      at TIMESTAMPTZ NOT NULL DEFAULT now(),
      user_id TEXT NOT NULL,
      user_email TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT NOT NULL,
      before JSONB,
      after JSONB
    )
  `.execute(db)
  await sql`CREATE INDEX admin_audit_at_idx ON admin_audit (at DESC)`.execute(db)

  await sql`CREATE SCHEMA IF NOT EXISTS admin_auth`.execute(db)
  await sql`
    CREATE TABLE admin_auth."user" (
      "id" text NOT NULL PRIMARY KEY,
      "name" text NOT NULL,
      "email" text NOT NULL UNIQUE,
      "emailVerified" boolean NOT NULL,
      "image" text,
      "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
      "updatedAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
      "twoFactorEnabled" boolean
    )
  `.execute(db)
  await sql`
    CREATE TABLE admin_auth."session" (
      "id" text NOT NULL PRIMARY KEY,
      "expiresAt" timestamptz NOT NULL,
      "token" text NOT NULL UNIQUE,
      "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
      "updatedAt" timestamptz NOT NULL,
      "ipAddress" text,
      "userAgent" text,
      "userId" text NOT NULL REFERENCES admin_auth."user" ("id") ON DELETE CASCADE
    )
  `.execute(db)
  await sql`
    CREATE TABLE admin_auth."account" (
      "id" text NOT NULL PRIMARY KEY,
      "accountId" text NOT NULL,
      "providerId" text NOT NULL,
      "userId" text NOT NULL REFERENCES admin_auth."user" ("id") ON DELETE CASCADE,
      "accessToken" text,
      "refreshToken" text,
      "idToken" text,
      "accessTokenExpiresAt" timestamptz,
      "refreshTokenExpiresAt" timestamptz,
      "scope" text,
      "password" text,
      "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
      "updatedAt" timestamptz NOT NULL
    )
  `.execute(db)
  await sql`
    CREATE TABLE admin_auth."verification" (
      "id" text NOT NULL PRIMARY KEY,
      "identifier" text NOT NULL,
      "value" text NOT NULL,
      "expiresAt" timestamptz NOT NULL,
      "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
      "updatedAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL
    )
  `.execute(db)
  await sql`
    CREATE TABLE admin_auth."twoFactor" (
      "id" text NOT NULL PRIMARY KEY,
      "secret" text NOT NULL,
      "backupCodes" text NOT NULL,
      "userId" text NOT NULL REFERENCES admin_auth."user" ("id") ON DELETE CASCADE,
      "verified" boolean,
      "failedVerificationCount" integer,
      "lockedUntil" timestamptz
    )
  `.execute(db)
  await sql`
    CREATE TABLE admin_auth."passkey" (
      "id" text NOT NULL PRIMARY KEY,
      "name" text,
      "publicKey" text NOT NULL,
      "userId" text NOT NULL REFERENCES admin_auth."user" ("id") ON DELETE CASCADE,
      "credentialID" text NOT NULL,
      "counter" integer NOT NULL,
      "deviceType" text NOT NULL,
      "backedUp" boolean NOT NULL,
      "transports" text,
      "createdAt" timestamptz,
      "aaguid" text
    )
  `.execute(db)
  for (const [name, table, column] of [
    ['session_userId_idx', 'session', 'userId'],
    ['account_userId_idx', 'account', 'userId'],
    ['verification_identifier_idx', 'verification', 'identifier'],
    ['twoFactor_secret_idx', 'twoFactor', 'secret'],
    ['twoFactor_userId_idx', 'twoFactor', 'userId'],
    ['passkey_userId_idx', 'passkey', 'userId'],
    ['passkey_credentialID_idx', 'passkey', 'credentialID'],
  ] as const) {
    await sql`CREATE INDEX ${sql.id(name)} ON admin_auth.${sql.id(table)} (${sql.id(column)})`.execute(
      db,
    )
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP SCHEMA IF EXISTS admin_auth CASCADE`.execute(db)
  await sql`DROP TABLE IF EXISTS admin_audit`.execute(db)
}
