# Notes for Claude

## Working with the user
- Reply in Hebrew. Show a screenshot of every visual change before pushing it.
- Don't mention `/clear` in every reply. Only when the conversation is getting long/heavy, say it's a good time
  to `/clear`, and first write what the next session needs into this file and `docs/PLAY_LAUNCH_PLAN.md` (commit + push).
- Do as much as possible yourself (code, CI, store texts and images, privacy pages, uploads through CI).
  The owner only does what needs their accounts: Play Console, Firebase/Google Cloud console, GitHub
  Secrets, their phone, recruiting testers. Write those steps so they can be done from a phone.
- Secrets never go in git: keystores and service-account JSON live in GitHub Secrets; a key generated
  in a session is sent to the owner, not committed. Public ids (Firebase web config) are fine in code.

## Google Play launch (in progress, started 2026-11-12)
- The plan, the decisions and every step: `docs/PLAY_LAUNCH_PLAN.md` (Hebrew). Stage 0 is decided (see the doc). The GitHub APK is frozen (v92; on 9.12 the owner asked for hops to their phone until Play works: `github-apk-once.yml` (workflow_dispatch) publishes a release, `android-v97-1`, `android-v98-2`, v99; v97+ has no updater, so the owner installs by hand from `https://github.com/ohavs/Work-log/releases/latest/download/work-log-vNN.apk`): `android.yml` builds only the Play AAB
  (versionCode 1000 + run number, upload key = the existing `ANDROID_KEYSTORE_*` secrets).
- The owner asked: give their steps ONE AT A TIME (one form per message), in Hebrew only, complete in the reply (links, exact text to copy),
  never "see the repo".
- Model: `ohavs/Currency-26` (public, clone read-only to compare), approved for production on 2026-11-12.
  Its `CLAUDE.md`, `docs/PLAY_LAUNCH_PLAN.md`, `.github/workflows/release.yml` and `play-listing.yml` are the
  reference for flavors, the Play upload, fastlane listing and the forms' answers.
- The owner asked: once I have console access (service account, step 4), review everything they filled in App content.
- The public site for privacy/deletion pages is `ohavs/ohavs.github.io` (add it with `add_repo`, access push).
- Where we stopped (9.12): App content is done except **Store listing**. The app is v98 (icon: orange "timesheet" since v96,
  `tools/icons/make.mjs`). Store images: `node tools/store/capture.mjs && node tools/store/screenshots.mjs` (fonts and
  captures are fetched/regenerated, gitignored). Round 3 ("panorama", Hebrew only) is waiting for the owner's verdict;
  the owner rejected Currency's brutalist look and magnified pieces of the screen, and asked to look at polished
  listings in the store for inspiration. After approval: the same in en-US, then the Store listing form (texts in
  `store/listing/<locale>/*.txt`; the owner uploads images by hand until the service account exists).
- The owner paused the listing for an app change: v97 = pay month (`settings.monthEndDay`, their job closes on the
  25th → December = 26.11–25.12; all monthly sums go through `monthRange`/`monthScope`) + a date-range report on the
  Reports page (calendar chip). The Reports bar gained a chip, so the store captures may need regenerating.
  v98: the main workplace is a named card in Settings (`settings.mainJobName`, filter value `__main`).
  v99: every `LocalNotifications.schedule()` passes `isExactNotification: false` — plugin 8.3 otherwise opens the
  "Alarms & reminders" screen on each call, since the manifest removes `SCHEDULE_EXACT_ALARM` (owner saw it on clock-in).
  Next: ask the owner whether anything else in the app needs fixing; then back to the Store listing (round 3 verdict).

## Releasing a change
Every user-visible change must bump **both** version numbers together, or the app won't update:
- `APP_VERSION` in `js/app.js` (e.g. `'v93'` → `'v94'`) — the Android versionName.
- `CACHE` in `sw.js` (e.g. `'worklog-v93'` → `'worklog-v94'`) — the PWA service worker cache.

Pushing to `claude/hebrew-work-tracker-pwa-m0mv4q` deploys the web app to Firebase Hosting and
builds the signed Play bundle (artifact `work-log-play-bundle`; sent to Play once `PLAY_SERVICE_ACCOUNT_JSON` exists). Changes to `*.md` and `docs/` don't build a bundle, and
are not served by Hosting or packed into the APK.
