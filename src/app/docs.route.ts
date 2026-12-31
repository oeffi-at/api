// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

import type { Env, Hono, MiddlewareHandler } from 'hono'

const require = createRequire(import.meta.url)

/**
 * Alles kommt von der eigenen Origin, auch „Try it out“ (`connect-src`).
 * `style-src 'unsafe-inline'` und `img-src data:` braucht Swagger UI für seine
 * Inline-Styles und Symbole; Skripte bleiben auf die zwei Dateien unten beschränkt.
 */
const DOCS_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ')

const PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex" />
    <title>öffi.at API</title>
    <link rel="icon" href="data:," />
    <link rel="stylesheet" href="/docs/swagger-ui.css" />
  </head>
  <body>
    <div id="swagger-ui"></div>
    <script src="/docs/swagger-ui-bundle.js"></script>
    <script src="/docs/init.js"></script>
  </body>
</html>
`

// `validatorUrl: null`: sonst schickt Swagger UI die Adresse des Vertrags an
// validator.swagger.io. „Try it out“ nur für GET, damit niemand aus der Doku
// heraus Bestätigungen in die echte Datenbank schreibt.
const INIT_SCRIPT = `SwaggerUIBundle({
  url: '/openapi.json',
  dom_id: '#swagger-ui',
  deepLinking: true,
  docExpansion: 'list',
  defaultModelsExpandDepth: 0,
  supportedSubmitMethods: ['get'],
  validatorUrl: null,
})
`

/**
 * Swagger-Oberfläche unter /docs und der Vertrag unter /openapi.json, nur
 * registriert bei API_DOCS_ENABLED. Beide Adressen gehören nicht zum Vertrag
 * von /v1. Die Dateien werden beim Start einmal gelesen: Fehlt das Paket,
 * scheitert der Start und nicht erst die erste Anfrage.
 */
export function registerDocsRoutes<E extends Env>(
  app: Hono<E>,
  document: Record<string, unknown>,
): void {
  const assetDir = path.dirname(require.resolve('swagger-ui-dist/package.json'))
  const css = readFileSync(path.join(assetDir, 'swagger-ui.css'), 'utf-8')
  const bundle = readFileSync(path.join(assetDir, 'swagger-ui-bundle.js'), 'utf-8')

  const serve =
    (body: string, contentType: string, cacheControl: string): MiddlewareHandler =>
    async (c) =>
      c.body(body, 200, {
        'Content-Type': contentType,
        'Cache-Control': cacheControl,
        'Content-Security-Policy': DOCS_CSP,
      })

  const page = serve(PAGE, 'text/html; charset=utf-8', 'no-cache')
  app.get('/docs', page)
  app.get('/docs/', page)
  app.get('/docs/init.js', serve(INIT_SCRIPT, 'text/javascript; charset=utf-8', 'no-cache'))
  app.get('/docs/swagger-ui.css', serve(css, 'text/css; charset=utf-8', 'public, max-age=86400'))
  app.get(
    '/docs/swagger-ui-bundle.js',
    serve(bundle, 'text/javascript; charset=utf-8', 'public, max-age=86400'),
  )
  app.get('/openapi.json', (c) => c.json(document, 200, { 'Cache-Control': 'no-cache' }))
}
