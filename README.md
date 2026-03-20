# Airtable Generic API

Proxy generico de Airtable en Node.js + TypeScript + Express, disenado para:

- trabajar con cualquier base/tabla accesible por el token backend
- aceptar IDs o nombres (`base`, `table`, `view`, `field`)
- ocultar paginacion/chunking/rate strategy de Airtable
- soportar exito parcial en operaciones masivas
- proteger el backend con guard de origen confiable y CORS estricto
- soportar idempotencia en endpoints mutables

No usa prefijo `/v1` (las rutas publicas son directas).

## Stack

- Node.js 20
- TypeScript
- Express 5
- `fetch` nativo para Airtable
- `pino` para logs
- `zod` para validacion

## Requisitos

- `AIRTABLE_TOKEN` valido
- al menos un origen permitido en `ALLOWED_ORIGINS` o `CORS_ALLOWED_ORIGINS`

Si falta una env obligatoria, la API falla al iniciar.

## Setup

1. Copiar `.env.example` a `.env`
2. Completar variables
3. Instalar dependencias

```bash
npm install
```

## Ejecutar

Desarrollo:

```bash
npm run dev
```

Build + run:

```bash
npm run build
npm start
```

Tests unitarios:

```bash
npm test
```

## Variables de entorno

| Variable | Requerida | Default | Descripcion |
|---|---|---|---|
| `PORT` | No | `3000` | Puerto HTTP |
| `NODE_ENV` | No | `development` | `development \| test \| production` |
| `AIRTABLE_API_BASE` | No | `https://api.airtable.com` | Base URL Airtable |
| `AIRTABLE_TOKEN` | Si | - | Token Airtable (solo backend) |
| `ALLOWED_ORIGINS` | Si* | - | Lista CSV de origenes permitidos |
| `CORS_ALLOWED_ORIGINS` | Si* | - | Fallback si `ALLOWED_ORIGINS` no esta definido |
| `LOG_LEVEL` | No | `info` | Nivel de log Pino |
| `SCHEMA_TTL_MS` | No | `300000` | TTL cache schema |
| `BASE_PACE_MS` | No | `250` | Pace entre tareas por base |
| `RETRY_MAX_ATTEMPTS` | No | `6` | Reintentos cliente Airtable |
| `RETRY_INITIAL_MS` | No | `500` | Backoff inicial |
| `RETRY_MAX_MS` | No | `8000` | Backoff maximo |
| `REQUEST_TIMEOUT_MS` | No | `30000` | Timeout por request a Airtable |
| `QUEUE_MAX_SIZE` | No | `2000` | Cola maxima por base |
| `IDEMPOTENCY_TTL_MS` | No | `86400000` | TTL replay idempotente |
| `IDEMPOTENCY_WAIT_MS` | No | `10000` | Espera para request in-progress |

\*Debe existir al menos una de las dos con al menos un origen valido. Si ambas existen, se usa `ALLOWED_ORIGINS`.

## Seguridad

### Modelo actual

- `/health` es publico
- todas las demas rutas requieren `Origin` permitido
- si `Referer` esta presente, tambien debe ser de origen permitido
- `CORS` solo permite origenes de allowlist
- preflight `OPTIONS` de origen no permitido devuelve `403`

No hay login/sesion en esta version; la barrera es trusted-origin + CORS.

### Tokens

- `AIRTABLE_TOKEN` vive solo en backend
- nunca se expone en respuestas

## Endpoints publicos

Registros y busqueda:

- `POST /:base/:table/search`
- `GET /:base/:table/:record_id`
- `POST /:base/:table`
- `PATCH /:base/:table`
- `DELETE /:base/:table`
- `POST /:base/:table/upsert`

Schema:

- `GET /:base/schema`
- `GET /:base/:table/schema`

Columnas:

- `POST /:base/:table/columns`
- `PATCH /:base/:table/columns/:column`
- `DELETE /:base/:table/columns/:column`

Health:

- `GET /health`

Respuesta schema:

- `GET /:base/schema` agrega `base` en el payload (`base_id`, `base_name`, `tables`)
- `GET /:base/:table/schema` agrega `table` en el payload (`base_id`, `base_name`, `table`)

## Identificadores soportados

- `:base`: nombre o `app...`
- `:table`: nombre o `tbl...`
- `record_id`: `rec...`
- fields en body: nombre o `fld...`
- `view`: nombre o `viw...`
- `:column`: nombre o `fld...`

## Contrato de respuesta

### Exito (base comun)

```json
{
  "success": true,
  "message": "OK",
  "record": null,
  "records": [],
  "returned_count": 0,
  "created_count": 0,
  "updated_count": 0,
  "deleted_count": 0,
  "upserted_count": 0,
  "created_by_upsert_count": 0,
  "updated_by_upsert_count": 0,
  "failed_count": 0,
  "failed_records": [],
  "warnings": [],
  "request_id": "req_..."
}
```

En endpoints de columnas se agrega `column`.

### Error

```json
{
  "success": false,
  "message": "Error message",
  "error_code": "ERROR_CODE",
  "warnings": [],
  "request_id": "req_..."
}
```

### Formato de record normalizado

```json
{
  "record_id": "rec...",
  "fields": [
    {
      "field_id": "fld...",
      "field_name": "Nombre",
      "value": "Valor"
    }
  ]
}
```

Si Airtable omite fields vacios, el proxy responde `value: null`.

## Rutas en detalle

### `POST /:base/:table/search`

Body soportado:

- `record_id`
- `field_filters`
- `field_contains`
- `return_fields`
- `max_results` (maximo `1000`)
- `sort_by`
- `sort_direction` (`asc` o `desc`)
- `view`

Comportamiento:

- si viene `record_id`, ignora filtros/sort/view
- paginacion Airtable es interna (no se exponen cursores)
- en drift de schema (renombres en caliente) reintenta automaticamente

### `POST /:base/:table`

- crea 1..N records
- chunk interno de 10
- exito parcial soportado (`failed_records`)

### `PATCH /:base/:table`

- requiere `record_id` + `updated_fields` por item
- update parcial (no reemplaza record completo)
- chunk interno de 10

### `DELETE /:base/:table`

- body: `record_ids: string[]`
- chunk interno de 10
- exito parcial soportado

### `POST /:base/:table/upsert`

- body: `match_fields` + `records`
- valida tipos de `match_fields` (allowlist escalar)
- primero intenta `performUpsert` nativo de Airtable
- fallback manual si no aplica
- chunk interno de 10
- reglas:
  - si falta valor de match en un item: `UPSERT_MATCH_FIELD_VALUE_REQUIRED` (falla solo ese item)
  - multiples matches: `UPSERT_MULTIPLE_MATCHES` (falla solo ese item)

Tipos permitidos para `match_fields`:

- `singleLineText`
- `multilineText`
- `richText`
- `email`
- `url`
- `phoneNumber`
- `number`
- `currency`
- `percent`
- `singleSelect`
- `date`
- `dateTime`

### Columnas

#### `POST /:base/:table/columns`

Body:

- `name` (required)
- `type` (required)
- `description` (optional)
- `options` (optional, se envia directo a Airtable)
- `if_not_exists` (optional)

#### `PATCH /:base/:table/columns/:column`

Body permitido actualmente:

- `name` (optional)
- `description` (optional)

Nota: hoy **no** permite actualizar `options` en columnas existentes.

#### `DELETE /:base/:table/columns/:column`

- intenta borrar columna en Airtable
- si Airtable no soporta el delete para ese caso: `501 COLUMN_DELETE_NOT_SUPPORTED`

## Idempotencia

Aplica en endpoints mutables:

- `POST /:base/:table`
- `PATCH /:base/:table`
- `DELETE /:base/:table`
- `POST /:base/:table/upsert`
- `POST /:base/:table/columns`
- `PATCH /:base/:table/columns/:column`
- `DELETE /:base/:table/columns/:column`

Header:

```http
X-Idempotency-Key: <uuid>
```

Formato UUID esperado: versiones RFC4122 `v1..v5`.

Reglas:

- key ausente: request normal
- key invalida: `400 INVALID_BODY`
- misma key + mismo metodo/path/body canonico: replay exacto (sin reejecutar)
- misma key + body distinto: `409 IDEMPOTENCY_KEY_REUSED`
- request concurrente misma key mientras in-progress:
  - espera hasta `IDEMPOTENCY_WAIT_MS`
  - si no termina: `409 IDEMPOTENCY_IN_PROGRESS`

Scope de huella idempotente:

- `key + method + path + hash SHA-256 de body canonico` (JSON ordenado por claves)

Alcance de persistencia:

- store en memoria del proceso (no deduplica entre replicas)

## Observabilidad

Cada request emite log estructurado (`pino`) con:

- `request_id`
- `method`
- `path`
- `status_code`
- `origin`
- `user` (actualmente `null` en esta version sin sesion)
- `base`
- `table`
- `item_count`
- `duration_ms`
- `retries` (campo reservado; hoy no incrementa desde el cliente Airtable)

## Rate limit, cola y reintentos

- cola independiente por base
- procesamiento secuencial por base (con pace `BASE_PACE_MS`)
- overflow local de cola: `503 QUEUE_OVERLOADED`
- Airtable `429`: backoff + retry
- si agota reintentos por rate limit: `429 AIRTABLE_RATE_LIMITED`

## Manejo de attachments

Lectura normalizada:

- `attachment_id`
- `filename`
- `content_type`
- `size`
- `url`

Escritura:

- mantener existente: `{ "attachment_id": "att..." }`
- desde URL: `{ "file_url": "...", "filename": "..." }`
- desde base64: `{ "base64": "...", "filename": "...", "content_type": "..." }`

Importante:

- el body JSON esta limitado a `10mb` (`express.json`)

## Codigos HTTP usados

- `200` exito general
- `201` create y algunos exitos parciales de create
- `204` preflight permitido
- `400` validacion/body invalido
- `403` origen/referer no permitido
- `404` entidad no encontrada
- `409` conflictos de idempotencia
- `422` formula invalida (Airtable)
- `429` rate limit de Airtable agotado
- `500` error interno
- `501` operacion no soportada (ej. delete columna)
- `502` error upstream Airtable
- `503` sobrecarga local de cola o Airtable no disponible

## Error codes mas comunes

- `INVALID_BODY`
- `INVALID_SORT_DIRECTION`
- `FORBIDDEN`
- `NOT_FOUND`
- `BASE_NOT_FOUND`
- `TABLE_NOT_FOUND`
- `FIELD_NOT_FOUND`
- `VIEW_NOT_FOUND`
- `RECORD_NOT_FOUND`
- `IDEMPOTENCY_KEY_REUSED`
- `IDEMPOTENCY_IN_PROGRESS`
- `QUEUE_OVERLOADED`
- `UPSERT_INVALID_MATCH_FIELD_TYPE`
- `UPSERT_MATCH_FIELD_VALUE_REQUIRED`
- `UPSERT_MULTIPLE_MATCHES`
- `AIRTABLE_RATE_LIMITED`
- `AIRTABLE_ERROR`
- `ATTACHMENT_UPLOAD_FAILED`
- `COLUMN_DELETE_NOT_SUPPORTED`
- `INTERNAL_ERROR`

Tambien pueden aparecer codes nativos de Airtable (ej. `UNKNOWN_FIELD_NAME`, `INVALID_MULTIPLE_CHOICE_OPTIONS`).

## Notas importantes

- `POST /health` no existe; solo `GET /health`.
- `GET /health` responde `{ success, message }` (sin `request_id`).
- Ruta inexistente responde `404 NOT_FOUND` con formato canonico de error.
- En respuestas de exito parcial, la API no cae completa: usa `failed_records`.
- Para estabilidad ante renombres, preferi IDs (`app/tbl/fld/viw/rec`) en frontend.

## Scripts de prueba (opcional)

En `scripts/` hay pruebas de estres/revision real contra Airtable (`airtable-checklist.ts`, `fire-test-landing.ts`, `massive-stress.ts`, `chaos-monkey.ts`, etc.).

Ejemplo:

```bash
npx tsx scripts/airtable-checklist.ts
```
