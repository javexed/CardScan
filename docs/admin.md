# Admin: models and endpoints

Open the **⚙️** tab. Changes apply to new scans immediately; no redeploy.

- **Address / Model**: the Ollama host and vision model used for reading cards. **Test connection** lists the models installed there. **Save** stores it; **Use default** returns to the `OLLAMA_URL` / `OLLAMA_MODEL` environment values.
- **Saved endpoints**: name an address (e.g. "Home server", "This PC") with **Save endpoint**, then tap its name to switch.
- **Installed models**: tap one to select it; 🗑 deletes it from that host (not the model currently in use).
- **Pull a model**: type a name such as `qwen3-vl:8b`; Ollama downloads it with a progress bar and **Cancel**.

## Protecting the admin area
Set `ADMIN_TOKEN` in the environment. The tab then asks for the token (sent as `x-admin-token`). There is no other login, so also keep the app on a private network.

## Network policy (NanoClaw hosting)
A hosted app can only call hosts in its egress allowlist (`x-nanoclaw-egress` in the compose file, plus the platform network policy). A new Ollama host or the ollama.com registry (for pulls) must be allowed there, otherwise the tab reports "Blocked by the network policy".

## Model notes
- `qwen3-vl:8b` is the most accurate tested but slow (~36 s per card on an 8 GB GPU); `qwen2.5vl:7b` is faster, less accurate.
- Models of ~8B parameters need roughly 6–8 GB of VRAM.
