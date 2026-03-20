# Airtable Proxy API

API backend lista para produccion para trabajar con Airtable de forma segura, estable y escalable.

Pensada para equipos que quieren:

- exponer una API limpia al frontend
- evitar exponer el token de Airtable
- soportar operaciones masivas sin romper por rate limit
- resistir cambios de schema (renombres de fields, tablas o views)

## Que resuelve

Este proyecto encapsula toda la complejidad de Airtable:

- resolucion de base, tabla, view y field por nombre o ID
- paginacion interna automatica (sin cursores publicos)
- chunking interno para create/patch/delete/upsert
- cola por base + pacing conservador
- retry con backoff para 429 y errores transitorios
- idempotencia en endpoints mutables
- formato de respuesta uniforme

## Casos de uso tipicos

- formularios de registro en landings
- paneles admin con operaciones batch
- integraciones internas donde se requiere robustez y trazabilidad

## Stack

- Node.js 20
- TypeScript
- Express 5
- `fetch` nativo para llamadas a Airtable
- `zod` para validacion
- `pino` para logs estructurados

## Inicio rapido

1. Clonar repositorio
2. Instalar dependencias
3. Configurar `.env`
4. Levantar API

```bash
npm install
cp .env.example .env
npm run dev
```

Build para produccion:

```bash
npm run build
npm start
```

Tests:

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
| `CORS_ALLOWED_ORIGINS` | Si* | - | Fallback si `ALLOWED_ORIGINS` no existe |
| `LOG_LEVEL` | No | `info` | Nivel de logs |
| `SCHEMA_TTL_MS` | No | `300000` | TTL de cache de schema |
| `BASE_PACE_MS` | No | `250` | Pausa entre tareas de la misma base |
| `RETRY_MAX_ATTEMPTS` | No | `6` | Reintentos al hablar con Airtable |
| `RETRY_INITIAL_MS` | No | `500` | Backoff inicial |
| `RETRY_MAX_MS` | No | `8000` | Backoff maximo |
| `REQUEST_TIMEOUT_MS` | No | `30000` | Timeout por request a Airtable |
| `QUEUE_MAX_SIZE` | No | `2000` | Capacidad maxima por cola/base |
| `IDEMPOTENCY_TTL_MS` | No | `86400000` | TTL de respuestas idempotentes |
| `IDEMPOTENCY_WAIT_MS` | No | `10000` | Espera maxima en estado in-progress |

\*Debe existir al menos una de estas dos: `ALLOWED_ORIGINS` o `CORS_ALLOWED_ORIGINS`.  
Si existen ambas, se usa `ALLOWED_ORIGINS`.

## Seguridad

### Principios

- `AIRTABLE_TOKEN` vive solo en backend
- el frontend nunca ve secretos
- CORS + trusted-origin guard para limitar origenes permitidos

### Comportamiento actual

- `GET /health` es publico
- el resto de endpoints requiere `Origin` permitido
- si llega `Referer`, su origen tambien debe estar permitido
- preflight `OPTIONS` con origen no permitido devuelve `403 FORBIDDEN`

## Endpoints

### Salud

- `GET /health`

### Schema

- `GET /:base/schema`
- `GET /:base/:table/schema`

### Records

- `POST /:base/:table/search`
- `GET /:base/:table/:record_id`
- `POST /:base/:table`
- `PATCH /:base/:table`
- `DELETE /:base/:table`
- `POST /:base/:table/upsert`

### Columnas

- `POST /:base/:table/columns`
- `PATCH /:base/:table/columns/:column`
- `DELETE /:base/:table/columns/:column`

## Identificadores soportados

- `:base`: nombre o ID `app...`
- `:table`: nombre o ID `tbl...`
- `:record_id`: ID `rec...`
- fields en body: nombre o ID `fld...`
- `view`: nombre o ID `viw...`
- `:column`: nombre o ID `fld...`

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

## Formato de records normalizados

```json
{
  "record_id": "recXXXXXXXXXXXXXX",
  "fields": [
    {
      "field_id": "fldAAAAAAAAAAAAAA",
      "field_name": "Nombre",
      "value": "Lautaro"
    }
  ]
}
```

Si Airtable omite fields vacios, el proxy devuelve `value: null`.

## Idempotencia en writes

Aplica a:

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

Reglas:

- sin header: ejecucion normal
- key invalida: `400 INVALID_BODY`
- misma key + mismo metodo/path/body canonico: replay exacto (sin reejecutar)
- misma key + body distinto: `409 IDEMPOTENCY_KEY_REUSED`
- request concurrente con misma key en curso:
  - espera hasta `IDEMPOTENCY_WAIT_MS`
  - si no finaliza, devuelve `409 IDEMPOTENCY_IN_PROGRESS`

Fingerprint usado:

- `idempotency_key + method + path + hash SHA-256 del body canonico`

Persistencia actual:

- store en memoria de proceso (single instance)

## Comportamiento de operaciones de escritura

### Create (`POST /:base/:table`)

- acepta uno o muchos records
- procesa en chunks de hasta 10
- soporta exito parcial con `failed_records`

### Patch (`PATCH /:base/:table`)

- requiere `record_id` + `updated_fields` por item
- actualizacion parcial (no reemplaza record completo)
- chunks de hasta 10

### Delete (`DELETE /:base/:table`)

- body: `record_ids: string[]`
- chunks de hasta 10
- exito parcial permitido

### Upsert (`POST /:base/:table/upsert`)

- requiere `match_fields` + `records`
- intenta `performUpsert` nativo de Airtable primero
- fallback manual si no aplica
- chunks de hasta 10
- si un item no trae todos los `match_fields`: `UPSERT_MATCH_FIELD_VALUE_REQUIRED`
- si encuentra multiples matches: `UPSERT_MULTIPLE_MATCHES`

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

### Search (`POST /:base/:table/search`)

Soporta:

- `record_id`
- `field_filters`
- `field_contains`
- `return_fields`
- `max_results` (max 1000)
- `sort_by`
- `sort_direction` (`asc` o `desc`)
- `view`

Reglas:

- si llega `record_id`, ignora filtros/sort/view
- la paginacion de Airtable se maneja internamente
- incluye retries por schema drift ante renombres

## Endpoints de schema

- `GET /:base/schema`: devuelve `base` con `base_id`, `base_name`, `tables`
- `GET /:base/:table/schema`: devuelve `table` con metadata completa de la tabla

## Endpoints de columnas

### Crear columna (`POST /:base/:table/columns`)

Body:

- `name` (required)
- `type` (required)
- `description` (optional)
- `options` (optional)
- `if_not_exists` (optional)

### Actualizar columna (`PATCH /:base/:table/columns/:column`)

Body permitido:

- `name` (optional)
- `description` (optional)

Nota: actualmente no actualiza `options` en este endpoint.

### Eliminar columna (`DELETE /:base/:table/columns/:column`)

- intenta borrar columna usando metadata API
- si Airtable no soporta la operacion en ese caso, responde:
  - `501 COLUMN_DELETE_NOT_SUPPORTED`

## Attachments

Lectura normalizada:

- `attachment_id`
- `filename`
- `content_type`
- `size`
- `url`

Escritura soportada:

- mantener existente: `{ "attachment_id": "att..." }`
- agregar desde URL: `{ "file_url": "https://...", "filename": "archivo.pdf" }`
- agregar desde base64: `{ "base64": "...", "filename": "archivo.pdf", "content_type": "application/pdf" }`

Limite actual:

- `express.json` con limite de `10mb`

## Rate limit, colas y retry

- cola independiente por base
- procesamiento secuencial por base
- pacing configurable (`BASE_PACE_MS`)
- saturacion local de cola: `503 QUEUE_OVERLOADED`
- `429` de Airtable -> retry con backoff
- si agota reintentos en rate limit: `429 AIRTABLE_RATE_LIMITED`

## Observabilidad

Cada request genera logs estructurados con:

- `request_id`
- `method`
- `path`
- `status_code`
- `origin`
- `base`
- `table`
- `item_count`
- `duration_ms`
- `retries` (reservado; hoy no incrementa desde el cliente Airtable)

## Codigos HTTP

- `200` exito general
- `201` creacion exitosa
- `204` preflight valido
- `400` body/validacion invalida
- `403` origen no permitido
- `404` entidad no encontrada
- `409` conflicto (idempotencia)
- `422` formula invalida en Airtable
- `429` rate limit de Airtable agotado
- `500` error interno
- `501` operacion no soportada
- `502` error upstream Airtable
- `503` sobrecarga local o indisponibilidad upstream

## Error codes frecuentes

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

Tambien pueden aparecer codigos nativos de Airtable, por ejemplo:

- `UNKNOWN_FIELD_NAME`
- `INVALID_MULTIPLE_CHOICE_OPTIONS`

## Ejemplos rapidos

Buscar por igualdad:

```json
{
  "field_filters": {
    "Estado": "Activo"
  }
}
```

Crear registros:

```json
{
  "records": [
    {
      "Nombre": "Juan",
      "Email": "juan@mail.com"
    }
  ]
}
```

Upsert:

```json
{
  "match_fields": ["Email"],
  "records": [
    {
      "Email": "juan@mail.com",
      "Nombre": "Juan"
    }
  ]
}
```

## Scripts de prueba

En `scripts/` hay utilidades de test de carga y verificacion contra Airtable real:

- `airtable-checklist.ts`
- `fire-test-landing.ts`
- `massive-stress.ts`
- `chaos-monkey.ts`
- `create-1000-once.ts`

Ejemplo:

```bash
npx tsx scripts/airtable-checklist.ts
```

## Notas de produccion

- rota y protege el `AIRTABLE_TOKEN`
- nunca expongas secretos en frontend
- usa HTTPS en entorno real
- define `ALLOWED_ORIGINS` con dominios exactos
- para mayor resiliencia horizontal, mover idempotencia a un store distribuido (ej: Redis)
