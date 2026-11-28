# HTTP API

All routes are under `/api`. JSON unless noted. No login; `/api/admin/*` needs `x-admin-token` when `ADMIN_TOKEN` is set.

**Scanning:** `POST /scan`, `POST /rescan`, `GET|PUT|DELETE /last-scan`, `GET /last-scan/image`, `GET /last-scan/tile/:n`
**Photos:** `POST /photos`, `GET /photos`, `GET /photos/:id/{info,thumb,image}`, `POST /photos/:id/{open,rescan}`, `DELETE /photos/:id`
**Cards:** `GET /search`, `POST /verify`
**Collection:** `POST /collection`, `GET /collection`, `DELETE /collection/:id`, `GET /stats`
**Health:** `GET /health`
**Admin:** `GET|PUT|DELETE /admin/ollama`, `POST /admin/ollama/test`, `GET|PUT|DELETE /admin/endpoints`, `POST|GET|DELETE /admin/ollama/pull`, `DELETE /admin/ollama/model`
**Debug (only with `DEBUG_ROUTES=1`):** `/debug/*`
