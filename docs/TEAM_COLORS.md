# Team colors

The backend attaches `participants[].color` to every event. Web charts and native probability lines use that color; home and away fall back to `#4168F7` and `#EF4765` when a team has no usable logo. The line length still comes from implied probability, never from the image.

## Resolution and caching

1. `teamKey(event, name)` identifies a team by sport, competition and normalized name. A future sportsbook adapter only needs to provide those event fields and home/away names before `teamAssets.enrich` runs. If a provider renames a team, map the alias in the adapter to the canonical name first.
2. `npm run logos:import` downloads verified raster crests through the existing allowlisted source pipeline. It extracts a saturated logo hue once and stores the palette alongside the logo in `server/data/team-assets/registry.json`. Another team key sharing the same image reuses the palette.
3. `npm run colors:backfill` extracts palettes from already saved images without network calls. Both commands are idempotent. They do not run image processing in `/api/events` requests.
4. Where extraction chooses a poor color, add an entry to `config/team-colors.json`, keyed by the backend's team key: `{ "soccer:eng.1:example": { "primary": "#123456", "secondary": "#ABCDEF" } }`. Run `npm run colors:backfill` again. Curated colors take priority over extraction.
5. When opponents have similar colors, the response chooses the away team's distinct secondary hue or a blue/red fallback. Team names and numeric percentages remain visible.

The registry and images are currently local files under ignored `server/data`. They persist across local restarts, but multiple backend instances need a shared durable asset store and a registry database before production deployment. Mount the same `ROVVA_ASSET_DIR` on all instances or migrate this registry behind a database adapter. The current import job is explicit; schedule it after new provider fixtures arrive rather than downloading logos during event requests.
