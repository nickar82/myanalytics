# MyAnalytics

Android app showing all of Nickar's numbers in one place: visitors on the 6 sites (GA4),
YouTube channels, Pro sales (Polar), itch.io (SWRC '89) and Google Play apps.

How it works
- `collector/collect.mjs` runs every hour in GitHub Actions (`.github/workflows/collect.yml`).
  It reads every source with keys kept in GitHub secrets, encrypts everything with `DASH_PASSWORD`
  (PBKDF2 + AES-256-GCM) and publishes `data.json` to the `data` branch. Nothing readable is public.
- The app (`app/`) is a small Android shell around `app/src/main/assets/index.html`. It downloads
  `data.json`, unlocks it with your password on the phone and shows the dashboard.
- `.github/workflows/build.yml` builds the APK on every app change and publishes it under Releases.

Secrets (Settings → Secrets and variables → Actions); each one is optional except the password:
`DASH_PASSWORD`, `GOOGLE_SA_JSON`, `YOUTUBE_API_KEY`, `ITCH_API_KEY`, `POLAR_TOKEN`.
Plain settings (sites, GA4 property IDs, YouTube handles, Play reports bucket) are in `collector/config.json`.

Test the screen with fake numbers: `node collector/collect.mjs --demo --out /tmp/demo.json` (password `demo`).
