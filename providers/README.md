# Spün Media API — Providers Layer

The Providers Layer is the upstream resolution service behind the consumer-facing
Spün Media API. Given a title (by external ID or by search), it queries a chain of
upstream providers and returns **one normalized response envelope** for playable
**streams**, downloadable **files**, and **subtitle** tracks — regardless of which
provider ultimately answered.

It is a distinct service from the consumer Spün Media API:

- **Name:** Spün Media API - Providers Layer
- **Version:** 2.0.0 (reported live at `GET /`)

The layer is **manifest-driven**: `manifest.json` is the single source of truth for
which providers exist, what media types and capabilities they serve, and the order
in which they are tried. Provider modules on disk are inert until registered there.

---

## Contents

- [Quick start](#quick-start)
- [Base URL & authentication](#base-url--authentication)
- [Media types & ID systems](#media-types--id-systems)
- [Endpoints](#endpoints)
- [Query parameters](#query-parameters)
- [Response envelope](#response-envelope)
- [Sample responses](#sample-responses)
- [Errors](#errors)
- [Configuration](#configuration)
- [Architecture notes](#architecture-notes)

---

## Quick start

```bash
npm install
# set TMDB_API_KEY and ADMIN_KEY in .env (see Configuration)
npm run dev        # generates provider ids, then runs with tsx watch
```

The service listens on `process.env.PORT` (default `10000`). For a production build:

```bash
npm run build      # gen ids → tsc → copy manifest into dist
npm start          # node dist/providers/index.js
```

---

## Base URL & authentication

All content endpoints are **public** — no key required:

- `GET /`
- `GET /health`
- `GET /stream/...`, `GET /download/...`, `GET /subtitles/...`
- `GET /subtitles/p` (capability-token proxy; the token is the auth)

The only gated surface is administration:

- `POST /admin/*` requires the `X-Admin-Key` header. If no admin key is configured the
  admin surface is disabled and returns `503 ADMIN_DISABLED`.

CORS is restricted to the Spün Media origins; allowed headers are `Content-Type`,
`X-Internals-Key`, `X-Admin-Key`, `X-Log-Upload-Key`.

---

## Media types & ID systems

`:type` is always one of `movies`, `series`, `anime`.

Not every ID system is valid for every media type — the resolver rejects mismatches:

| Media type | Valid `:idSystem` |
|------------|-------------------|
| `movies`   | `tmdb`, `imdb`    |
| `series`   | `tmdb`, `imdb`    |
| `anime`    | `anilist`, `mal`  |

`imdb` IDs are translated to TMDB internally; `mal` IDs resolve through AniList. The
response always echoes the **requested** `id`/`idSystem` (search routes echo the
resolved canonical ID the layer landed on).

---

## Endpoints

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/` | Self-contained API reference (this surface, as JSON) |
| GET | `/health` | Provider health summary |
| GET | `/stream/:type/:idSystem/:id` | Playable streams by external ID |
| GET | `/stream/:type/search` | Playable streams by title search |
| GET | `/download/:type/:idSystem/:id` | Downloads by external ID |
| GET | `/download/:type/search` | Downloads by title search |
| GET | `/subtitles/:type/:idSystem/:id` | Subtitle tracks by external ID |
| GET | `/subtitles/:type/search` | Subtitle tracks by title search |
| GET | `/subtitles/p?t=<token>` | Serves a sealed subtitle reference as VTT |
| POST | `/admin/logs/flush` | Flush & archive the current provider log (admin) |

### `GET /`

Returns the reference object: service `name`, `version` (read from `package.json`),
a short `description`, the `mediaTypes` and per-type `idSystems`, and the endpoint
list with each route's query parameters. Informational only — it never resolves a
provider or runs a health check.

### `GET /health`

Returns the health summary. Overall `status` is one of `healthy`, `degraded`, `down`,
`unknown`, with per-provider status and response time.

```jsonc
{
  "status": "degraded",
  "summary": { "healthy": 12, "degraded": 1, "down": 0, "unknown": 7 },
  "providers": {
    "vidnest": { "status": "healthy",  "response_time": "412ms" },
    "castle":  { "status": "degraded", "response_time": "1890ms" },
    "kaa":     { "status": "unknown",  "response_time": null }
  }
}
```

### `GET /stream/:type/:idSystem/:id` · `/stream/:type/search`

Resolve playable streams. The first provider returning at least one usable stream wins;
the rest are skipped. Streams are de-duplicated and capped per normalized quality,
with anime sub/dub variants balanced across the available slots.

### `GET /download/:type/:idSystem/:id` · `/download/:type/search`

Resolve downloadable files. For a **series** with **neither** `season` nor `episode`
supplied, the layer enumerates every episode of the season (count from TMDB, capped at
60) and merges the passes. Downloads are grouped per file and tagged with
`season`/`episode`.

### `GET /subtitles/:type/:idSystem/:id` · `/subtitles/:type/search`

Resolve standalone subtitle tracks via the subtitle-provider chain (same first-success
fallback model). Tracks are canonicalized to a language code + display name,
de-duplicated, and capped per language. SubDL archive references are sealed into
playable `/subtitles/p` URLs; other providers return direct file URLs.

### `GET /subtitles/p?t=<token>`

Browser-facing subtitle proxy. Verifies the capability token, fetches/unzips/converts
the track to VTT, and streams it with `Content-Type: text/vtt`. The token **is** the
auth — there is no key. Invalid or expired tokens return `403 SECURE_LINK_ERROR`.

### `POST /admin/logs/flush`

Admin-only. Flushes and archives the current provider log. Requires `X-Admin-Key`.

---

## Query parameters

Path parameters (`type`, `idSystem`, `id`) are shown in the path itself. The query
parameters below are appended to the URL. `appliesTo` narrows a parameter to the media
types where it actually has effect; **absence means it applies to every media type**.

| Param | Type / values | Default | Required | appliesTo | Notes |
|-------|---------------|---------|----------|-----------|-------|
| `?title` | string | — | **yes** (search routes) | all | Title to search for. |
| `?year` | integer | — | no | all | Release year hint. |
| `?tmdb_id` | integer | — | no | all | Supply a known TMDB id. |
| `?imdb_id` | string | — | no | all | Supply a known IMDb id. |
| `?anilist_id` | integer | — | no | all | Supply a known AniList id. |
| `?mal_id` | integer | — | no | all | Supply a known MAL id. |
| `?season` | integer | `1` | no | `series` | Season number. |
| `?episode` | integer | `1` | no | `series`, `anime` | Episode number. |
| `?language` | `sub` \| `dub` | `both` | no | `anime` | Audio preference for streams/downloads. `both` merges sub + dub. |
| `?language` | string (code) | — | no | all | Subtitle language filter on `/subtitles` (e.g. `en`, `ja`, `pt`; matches the primary subtag, so `pt` matches `pt-BR`). |

`?language` has two meanings depending on the route: an **audio preference**
(`sub`/`dub`) on stream/download routes, and a **subtitle language code** on
`/subtitles` routes.

---

## Response envelope

Every content endpoint returns the same envelope. Field order is the contract:
media information, then `results`, then media-level `subtitles` last.

```jsonc
{
  "title": "Example Movie",
  "type": "movies",          // movies | series | anime
  "id": 12345,               // echoes the request (search: the resolved id)
  "idSystem": "tmdb",        // tmdb | imdb | anilist | mal
  "media": "streams",        // selects the shape of results[]
  "results": [ /* StreamResult[] | DownloadResult[] | SubtitleResult[] */ ],
  "subtitles": [ /* SubtitleResult[] — omitted entirely when empty */ ]
}
```

`subtitles` is **media-level** and carried once at the top level — never nested inside
an individual stream or download.

### Result shapes

```jsonc
// StreamResult (media: "streams")
{ "url": "string", "audio": "string", "format": "mp4|hls|dash|mkv|embed",
  "quality": "4k|1080p|720p|480p|360p|auto", "headers": {} }

// DownloadResult (media: "downloads")
{ "url": "string", "audio": "string", "format": "mp4|mkv|dash",
  "quality": "4k|1080p|720p|480p|360p|auto",
  "filename": "string|null", "size": "string|null",
  "season": 1, "episode": 3,            // present when known
  "headers": {} }

// SubtitleResult (media: "subtitles", and the media-level subtitles[])
{ "url": "string", "language": "English", "language_code": "en",
  "format": "vtt|srt", "headers": {} }
```

---

## Sample responses

Synthetic placeholders are used for all URLs.

### Streams — `GET /stream/anime/anilist/21?language=sub`

```jsonc
{
  "title": "One Piece",
  "type": "anime",
  "id": 21,
  "idSystem": "anilist",
  "media": "streams",
  "results": [
    {
      "url": "https://cdn.example.com/hls/21/sub/1080/master.m3u8",
      "audio": "Original",
      "format": "hls",
      "quality": "1080p",
      "headers": {}
    },
    {
      "url": "https://cdn.example.com/mp4/21/sub/720.mp4",
      "audio": "Original",
      "format": "mp4",
      "quality": "720p",
      "headers": {}
    }
  ],
  "subtitles": [
    {
      "url": "https://subs.example.com/en/21.vtt",
      "language": "English",
      "language_code": "en",
      "format": "vtt",
      "headers": {}
    }
  ]
}
```

### Downloads — `GET /download/series/tmdb/1396` (bulk: all of season 1)

```jsonc
{
  "title": "Breaking Bad",
  "type": "series",
  "id": 1396,
  "idSystem": "tmdb",
  "media": "downloads",
  "results": [
    {
      "url": "https://files.example.com/bb/s01e01.mkv",
      "audio": "Original",
      "format": "mkv",
      "quality": "1080p",
      "filename": "Breaking.Bad.S01E01.1080p.mkv",
      "size": "1.42 GB",
      "season": 1,
      "episode": 1,
      "headers": {}
    },
    {
      "url": "https://files.example.com/bb/s01e02.mkv",
      "audio": "Original",
      "format": "mkv",
      "quality": "1080p",
      "filename": "Breaking.Bad.S01E02.1080p.mkv",
      "size": "1.38 GB",
      "season": 1,
      "episode": 2,
      "headers": {}
    }
  ]
}
```

### Subtitles — `GET /subtitles/movies/tmdb/550?language=en`

```jsonc
{
  "title": "Fight Club",
  "type": "movies",
  "id": 550,
  "idSystem": "tmdb",
  "media": "subtitles",
  "results": [
    {
      "url": "https://subs.example.com/en/550-en.vtt",
      "language": "English",
      "language_code": "en",
      "format": "vtt",
      "headers": {}
    }
  ]
}
```

---

## Errors

Errors use a consistent shape. Common codes:

| Code | HTTP | Meaning |
|------|------|---------|
| `BAD_REQUEST` | 400 | Unknown media type / id system, or missing `title`. |
| `NOT_FOUND` | 404 | The id/id system resolved to no content. |
| `STREAMS_UNAVAILABLE` | 503 | No playable stream found across providers. |
| `DOWNLOADS_UNAVAILABLE` | 503 | No download found across providers. |
| `SECURE_LINK_ERROR` | 403 | Invalid or expired `/subtitles/p` token. |
| `ADMIN_DISABLED` | 503 | Admin surface not configured. |
| `UNAUTHORIZED` | 401 | Missing/invalid `X-Admin-Key`. |
| `INTERNAL_ERROR` | 500 | Unexpected failure. |

```jsonc
{
  "code": "STREAMS_UNAVAILABLE",
  "error": "No playable streams found",
  "description": "No usable stream was found across the available infrastructure.",
  "action": "Try again later or select another title."
}
```

---

## Configuration

Environment variables (names only — never commit values). Required keys must be set or
the service refuses to start.

| Variable | Required | Purpose |
|----------|----------|---------|
| `TMDB_API_KEY` | yes | Title/ID resolution and episode counts. |
| `ADMIN_KEY` | yes | Enables and authenticates `/admin/*`. |
| `PORT` | no | Listen port (default `10000`). |
| `INTERNALS_KEY` | no | Internal service auth. |
| `DARATECH_API_BASE` | no | Daratech provider base URL. |
| `DARATECH_API_KEY` | no | Daratech provider key. |
| `SUBDL_API_KEY` | no | SubDL subtitle provider key. |
| `OPENSUBTITLES_API_KEY` | no | OpenSubtitles provider key. |
| `JIMAKU_API_KEY` | no | Jimaku subtitle provider key. |
| `SUBTITLE_PROXY_TOKEN_SECRET` | no | Seals `/subtitles/p` tokens (falls back to `INTERNALS_KEY`). |
| `DATABASE_URL` | no | Persists request-time health records. |
| `LOG_UPLOAD_URL` / `LOG_UPLOAD_KEY` | no | Remote log archival target. |
| `NODE_ENV` | no | Runtime mode. |

See `.env.example` for the full list.

---

## Architecture notes

- **Manifest registry.** At startup the registry parses `manifest.json`, validates
  each entry, detects priority conflicts (colliding priorities for the same
  media type + capability are all skipped for that operation only), and builds the
  dispatch table. Disabled or invalid providers are never loaded.
- **First-success fallback.** For each media type + capability, providers are tried
  in ascending priority; the first to return at least one usable result wins. This is
  identical for streaming, downloading, and subtitles.
- **Eligibility.** A provider runs only if the input carries an ID system it declares
  (or it is title/fuzzy-only with `supportedIds: []`). The sentinel `0` never counts
  as a valid ID.
- **Health.** A background monitor tests each provider in isolation (without the
  fallback chain) and records status; unhealthy providers are suppressed at request
  time. Request-time records are persisted when `DATABASE_URL` is set.
- **Subtitle proxy.** SubDL returns archives, so its tracks are sealed into
  capability tokens and served as VTT through `/subtitles/p`. OpenSubtitles and Jimaku
  return direct file URLs and pass through untouched.