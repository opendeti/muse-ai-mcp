# Changelog

## 0.3.0

- Security: the local session bridge (`POST /session` on `127.0.0.1:37421–37440`) now accepts a browser session only with `X-Deti-Runtime-Secret` equal to `DETI_RUNTIME_SECRET` (constant-time compare); no Origin, an extension Origin alone, or a wrong secret answer `403` and are logged with the reason only. `/status` and `/health` no longer name pending account ids or labels. Deti Bridge now seals a session to Deti, which hands it over.

## 0.2.0

- Standardized `deti-plugin.json` (`category: "media"`, `purpose`, `models`, `media`, `skill`, removed `tools`/`askAdmin`), added `SKILL.md` and `SKILL.vi.md`, split `videoProxy` for video-submit/reset only, hardened `muse_reset_muse`, and added multi-account auto-dispatch across 18 `muse_*` tools.

## 0.1.0

- Initial release of `@deti/muse-ai-mcp` with Deti Bridge session login, chat/Hatch VM execution, image/video generation, and job media download.
