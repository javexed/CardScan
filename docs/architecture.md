# Architecture

```
iPad PWA (Vue 3, Vite)  ->  api (Fastify, Node)  ->  Postgres
                                  |-> embed (artwork embeddings, ONNX)
                                  |-> Ollama (vision model)
                                  |-> TCGdex / Pokémon TCG API (card data, images)
```

## Services (`compose.example.yml`)
- **app**: serves the built web app and the `/api` routes.
- **embed**: sidecar that turns card artwork into vectors for similarity search.
- **db**: Postgres 16. The schema (`db/schema.sql`) is applied on startup.

## Scan pipeline (`api/src/server.js`, `api/src/page.js`)
1. Crop to the page, deskew.
2. `flattenPage`: find yellow card borders, fit a 3x3 (or other) lattice, warp the whole page flat.
3. Otherwise `detectBoxes` (model-found card boxes) or `detectGrid` (fixed grid fallback).
4. Per card: crop, flatten, vision read (name, number, HP, attacks).
5. `resolve`: rank candidates by text, validate with artwork distance and attack-title checks, tie-break with side-by-side photo pick.
6. Results saved for review; accepted cards go to `collection`.

## Data (tables)
`cards`, `collection`, `price_history`, `last_scan`, `photos`, `events` (scan diagnostics), `card_cache`, `ref_images`, `settings` (admin overrides), plus local indexes of TCGdex cards and artwork fingerprints.

## Configuration (environment)
| Variable | Meaning |
|---|---|
| `DATABASE_URL` | Postgres connection string |
| `OLLAMA_URL`, `OLLAMA_MODEL` | Default vision endpoint and model (overridable in Admin) |
| `EMBED_URL` | Embedding sidecar |
| `PORT` | HTTP port (8080) |
| `ADMIN_TOKEN` | Optional token for `/api/admin/*` |
| `DEBUG_ROUTES` | `1` enables `/api/debug/*` (development only) |

## Web app (`web/src`)
`App.vue` (shell, tabs, scan flow), `Deck.vue` (review), `Photos.vue`, `Binder.vue`, `Admin.vue`, `GridOverlay.vue`. A service worker precaches the app shell.
