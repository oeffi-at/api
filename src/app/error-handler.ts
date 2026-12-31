// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto'

import type { ErrorHandler } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { Logger } from 'pino'

import { AppError } from '../platform/errors/app-error.js'
import { buildErrorEnvelope } from '../platform/errors/envelope.js'
import { createRateLimiter } from '../platform/security/rate-limiter.js'
import type { Notifier } from '../platform/notifications/notifier.js'

/**
 * Hono onError hook. AppError instances map directly to the uniform error
 * envelope with their declared HTTP status. Anything else is logged in full
 * server-side and answered with a generic 500 — no stack traces or internal
 * messages are ever returned to the client.
 *
 * Der Nicht-AppError-Zweig ist per Definition "unerwarteter Serverfehler"
 * und damit genau das, worüber eine Betriebs-Mail berichten soll
 * (ADR-0022). Drei Vorkehrungen, damit daraus keine Mail-Flut wird:
 *
 *  - eine harte Obergrenze pro Prozess und Stunde (der API-Prozess ist
 *    langlebig, ein In-Memory-Limiter genügt hier — anders als in den
 *    Cronjobs, die nach jedem Lauf enden);
 *  - eine Signatur aus Route + Fehlerklasse + Meldung, damit derselbe
 *    Fehler über den Cooldown in `notification_state` zusammenfällt und
 *    nicht ein anderer Fehler ihn verdrängt;
 *  - der Versand läuft bewusst *nebenher* (kein `await`): eine Anfrage
 *    darf nie auf SMTP warten, und der Notifier wirft ohnehin nie.
 */
const ALERT_WINDOW_MS = 60 * 60 * 1000
const ALERT_MAX_PER_WINDOW = 3

/**
 * PostgreSQL nimmt gerade keine Verbindung an (issue #52):
 * `53300` too_many_connections — auch „remaining connection slots are
 * reserved for roles with the SUPERUSER attribute“, wenn `max_connections`
 * der Instanz erschöpft ist — und `57P03` cannot_connect_now (Start/
 * Recovery). Dazu der lokal erschöpfte Pool: alle `DB_POOL_MAX`-Slots
 * belegt, `connectionTimeoutMillis` abgelaufen — pg-pool wirft dann einen
 * `Error('timeout exceeded when trying to connect')` ohne `code`, erkennbar
 * nur an der Meldung. Alles vorübergehend und kein Fehler dieser Anfrage:
 * 503 mit `Retry-After` statt 500, und die Mail fasst alle Fälle zu einem
 * Vorfall zusammen statt je Route einen eigenen zu melden. Versand über
 * `reportWithoutCooldown()`: `report()` bräuchte für seinen Cooldown genau
 * die Datenbank, die gerade keine Verbindung hergibt — entprellt wird
 * deshalb hier im Prozess, höchstens eine Mail pro Stunde. Scheitert der
 * Versand, wird das Fenster wieder freigegeben, damit der Ausfall beim
 * nächsten Fehler erneut gemeldet werden kann. `Cache-Control: no-store`,
 * damit kein Proxy/CDN den 503 über den Ausfall hinaus ausliefert.
 */
const DB_UNAVAILABLE_CODES = new Set(['53300', '57P03'])
const POOL_TIMEOUT_MESSAGE = /timeout exceeded when trying to connect/i
const DB_UNAVAILABLE_RETRY_AFTER_SECONDS = 30

function isDbUnavailable(err: unknown): boolean {
  if (err instanceof Error && POOL_TIMEOUT_MESSAGE.test(err.message)) return true
  if (typeof err !== 'object' || err === null || !('code' in err)) return false
  const { code } = err
  return typeof code === 'string' && DB_UNAVAILABLE_CODES.has(code)
}

export function createErrorHandler(logger: Logger, notifier?: Notifier): ErrorHandler {
  const alertLimiter = createRateLimiter(ALERT_WINDOW_MS, ALERT_MAX_PER_WINDOW)
  // Zeitpunkt der letzten erfolgreich angestoßenen DB-Mail (siehe oben).
  let dbAlertSentAt: number | null = null

  return (err, c) => {
    if (err instanceof AppError) {
      for (const [name, value] of Object.entries(err.headers ?? {})) {
        c.header(name, value)
      }
      return c.json(
        buildErrorEnvelope(err.code, err.message, err.details),
        err.httpStatus as ContentfulStatusCode,
      )
    }

    if (isDbUnavailable(err)) {
      logger.error({ err }, 'database not accepting connections')

      const now = Date.now()
      if (notifier?.enabled && (dbAlertSentAt === null || now - dbAlertSentAt >= ALERT_WINDOW_MS)) {
        const previous = dbAlertSentAt
        dbAlertSentAt = now
        void notifier
          .reportWithoutCooldown({
            subject: '[öffi.at] Datenbank ausgelastet',
            body: [
              'Die Datenbank gibt keine Verbindung her (PostgreSQL-Limit oder Pool ausgelastet); die API antwortet mit 503.',
              `Fehler: ${err instanceof Error ? err.message : String(err)}`,
              '',
              'Wer die Verbindungen hält, zeigt pg_stat_activity (Spalte application_name).',
            ].join('\n'),
          })
          .then((sent) => {
            if (!sent && dbAlertSentAt === now) dbAlertSentAt = previous
          })
      }

      c.header('Retry-After', String(DB_UNAVAILABLE_RETRY_AFTER_SECONDS))
      c.header('Cache-Control', 'no-store')
      return c.json(
        buildErrorEnvelope('service_unavailable', 'Service temporarily unavailable'),
        503,
      )
    }

    logger.error({ err }, 'unhandled error')

    if (notifier?.enabled && alertLimiter.allow('unhandled')) {
      const route = c.req.routePath || c.req.path
      const message = err instanceof Error ? err.message : String(err)
      const name = err instanceof Error ? err.name : 'unknown'
      const signature = createHash('sha256')
        .update(`${route}:${name}:${message}`)
        .digest('hex')
        .slice(0, 16)

      void notifier.report({
        key: `unhandled:${signature}`,
        subject: `[öffi.at] Unerwarteter Serverfehler (${route})`,
        // Kein Stacktrace, keine Anfrage-Parameter, keine Client-IP — die
        // Mail sagt, wo es klemmt, und nichts über die Nutzerin, deren
        // Anfrage es ausgelöst hat.
        body: [
          `Route: ${route}`,
          `Fehler: ${name}: ${message}`,
          '',
          'Weitere Details stehen im Log (Request-ID im selben Eintrag).',
        ].join('\n'),
        signature,
      })
    }

    return c.json(buildErrorEnvelope('internal_error', 'Internal server error'), 500)
  }
}
