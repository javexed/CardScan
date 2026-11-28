# CardScan

A Pokémon card scanner PWA. Photograph a binder page; a vision model (Ollama) plus image embeddings identify each card; review, then add to your collection.

Stack: Vue 3 + Vite PWA, Fastify API, PostgreSQL, an embedding service, Ollama for vision.

## Docs
- [Using CardScan](docs/usage.md)
- [Admin: models and endpoints](docs/admin.md)
- [Architecture](docs/architecture.md)
- [HTTP API](docs/api.md)

## Run
1. `cp compose.example.yml compose.yml` and edit it: set a real DB password and your Ollama address (or set it later in the ⚙️ Admin tab).
2. `docker compose up -d --build`, then open port 8080 (on an iPad: Share → Add to Home Screen).

Requirements: an Ollama host with a vision model (e.g. `ollama pull qwen3-vl:8b`; ~8 GB VRAM) and internet access to TCGdex / pokemontcg.io.

## Security — read this
- **There is no login.** Anyone who can reach the app can read and change your collection. Keep it on a private network; do not expose it to the internet.
- Set `ADMIN_TOKEN` to require a token (`x-admin-token`) for the admin routes.
- `/api/debug/*` routes are off unless `DEBUG_ROUTES=1`. Leave it off.

## Credits & disclaimer
Card data from [TCGdex](https://tcgdex.net) and the Pokémon TCG API, cached locally so the app does not repeatedly hit those free services (see the data repo). This is an unofficial fan project, not affiliated with or endorsed by Nintendo, Creatures, GAME FREAK or The Pokémon Company. Pokémon and card images are trademarks/copyright of their owners.

Licensed under MIT.

## Desktop app (Windows / Mac / Linux)

A self-contained build for people without a server: embedded Postgres, local embedding service, and a first-run screen that finds Ollama, picks a model for your hardware and downloads it.

- Installers are built by GitHub Actions (`.github/workflows/desktop.yml`) when you push a tag like `v0.1.0`, or run it manually.
- The embedding models are downloaded from Hugging Face during the build (`desktop/fetch-models.mjs`). They are not stored in this repository. Note that DINOv3 is released under Meta's own DINOv3 licence and SigLIP2 under Apache-2.0: check the terms before redistributing installers.
- The prebuilt card index and reference vectors (~95 MB) are a release asset named `seed-data/seed.tar.gz`. Regenerate it with `desktop/make-seed.mjs` plus `GET /api/admin/dexdump/<table>` from a running server.
- Local dev: `cd desktop && npm install && npm start` (needs `web` built and `embed`/`api` dependencies installed).
