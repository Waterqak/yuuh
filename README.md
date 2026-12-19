# Project Unist Bot — organized server files

This is the cleaned source package for the Project Unist Discord ↔ Roblox bridge. It contains the complete updated `index.js`, dashboard assets, shared libraries, and the existing Waved/session data files.

## What is included

- `index.js` — complete updated bot entry point, including `/whitelist/check` and Resident-role synchronization.
- `lib/` — configuration, persistence, and dashboard security modules.
- `public/` — dashboard scripts and stylesheets.
- `dashboard.html` — dashboard page.
- `data/` — existing Waved links and saved last-session records, retained from the uploaded archive.
- `backups/` — existing dated source backups plus the pre-whitelist `index.js` rollback copy.
- `package.json` and `package-lock.json` — exact Node dependencies and lockfile from the uploaded project.
- `.env.example` — variable-name template only; it contains no real credentials.

## Intentionally excluded

The live `.env`, `config/admin.json`, `.npm` cache, and `node_modules` are not included. The first two contain credentials/authentication material; the latter two are generated/cache files and can be rebuilt from the lockfile. Do not replace the live Wispbyte `.env` or `config/admin.json` with templates.

## Deployment layout

Upload the contents of this folder into the bot server root while preserving the folder paths. Keep your current Wispbyte `.env`, `config/admin.json`, and `data/` files on the server; the `data/` copies in this archive are retained as a backup/reference. Run `npm ci` only when you intend to refresh installed dependencies. Start the bot using the existing startup command (`npm start`).

## Whitelist endpoint contract

`GET /whitelist/check?userId=<RobloxUserId>&username=<RobloxUsername>`

The endpoint validates `x-api-key` against the existing `sharedSecret`, then checks `data/wavedMembers.json` via the existing persistence layer. An approved linked Waved record returns `HTTP 200` with `{"allowed":true}`. An unapproved record returns `HTTP 200` with `{"allowed":false,"reason":"Your Waved application is not approved."}`. Authentication/input/service errors return non-2xx responses and `allowed:false`, allowing the Roblox `Bridge.checkWave` retry/fail-closed behavior to work.

## Important deployment checks

1. Keep Roblox's `HttpService:GetSecret("LENS")` value identical to Wispbyte's `sharedSecret` environment variable.
2. Keep the live `data/wavedMembers.json`; do not replace active account links with an older archive copy.
3. Ensure the Discord bot has Manage Roles and Manage Nicknames, and place its highest role above `Resident` and generated `Identity #RRGGBB` roles.
4. This archive has not been started against live Discord/Roblox services. The JavaScript entry point passed `node --check`; live endpoint/role tests still need a running bot and Roblox server.
5. The npm audit warning has not been diagnosed from an actual `npm audit` report yet; this package deliberately does not force dependency upgrades.
