# Guestfrom build checkpoints

1. Passed — PostgreSQL 16.13 + Redis 7.4.2 native. Drizzle migrations applied twice. Type check and Vitest exited 0 (3 tests). One booking, 49 exclusion violations, unfiltered RLS reads, forged writes and envelope integrity verified.
2. Passed — Seven Vitest tests and type check exited 0. Adjacency, contention, nightly inventory, cycles, missing prices, markup, rounding and taxes verified.
3. Passed — Nine Vitest tests and tsc exited 0. Real HTTP round trips 10.0 and 8.4 ms on localhost. Duplicate delivery stored once. Seven rows coalesced into one mock OTA batch through BullMQ. Channex verified with local HTTP fixtures only.
4. Passed — Next.js 15.5.31 production build exited 0. Chromium desktop and mobile passed with zero console or runtime errors, including drag edits, booking, blocking, palette, inbox and local OAuth through Go live.
5. Passed — `pnpm verify:all` exited 0 in the default shell. Strict TypeScript and ESLint passed. All 12 tests across four files passed. `pnpm --filter web build` and `pnpm browser` also exited 0 after the final changes.

## Production hardening checkpoint

Access control, channel delivery, inventory rules, billing events and team management were hardened against the 61-item audit. [PRODUCTION_READINESS.md](PRODUCTION_READINESS.md) has the status, evidence and gaps for each item. Verified on macOS with PostgreSQL 16.13, Redis 7.4.2 and an application login that owns nothing.

## Native mobile checkpoint

Guestfrom mobile uses Expo SDK 55, React Native 0.83, Expo Router and NativeWind. The API and app import the same Zod contracts from `packages/shared`. The web app still uses its original cookie login. The worker still delivers queued replies through configured channel connections.

**Verified on Linux against base `aed44d9` with local changes.** The native installer built PostgreSQL 16.13 and Redis 7.4.2. Migrations ran twice and the demo seed loaded. A live HTTP login and workspace read returned 15 rooms, 90 stays, six messages and two channel connections.

- `pnpm verify:all` passed both strict TypeScript checks, ESLint, all 13 Vitest tests and eight Expo/Jest tests. The root and mobile TypeScript projects run separately to isolate Node and React Native timer declarations.
- Fastify and PostgreSQL integration tests cover TOTP login, web login compatibility, bearer authorization, device token isolation and removal, housekeeping, rate changes, block splitting and resync permissions. Expo Router tests render the screens with simulated device modules and network responses.
- `npx expo export --platform all` produced Hermes bundles for iOS and Android. All referenced assets were present. The Next.js production build also passed.
- Physical biometrics, native gestures, APNs/FCM delivery, live OTA credentials and signed builds still require device or deployment testing. This Linux workspace has no iOS Simulator or Android emulator. The export checks JavaScript bundling and does not produce an IPA or APK.

### Start the API and worker

Use Node 24 and pnpm 10.30.3. From the repository root, export the database and Redis variables described in README.md. Use a private development database. In this Cloud workspace the variables are already set and the pinned pnpm is under `/workspace/.bin/node_modules/.bin`.

```sh
export PATH="/workspace/.bin/node_modules/.bin:$PATH"
pnpm install --frozen-lockfile
pnpm db:setup
pnpm exec turbo run dev --filter=api --filter=worker
```

`pnpm db:setup` checks or installs the native services, migrates and seeds the demo. On a workstation with existing PostgreSQL 16 and Redis instances, run `pnpm migrate && pnpm seed` instead. Keep the processes running. The API binds to `127.0.0.1:4000`. The worker processes the sync and message queues. Use one worker per development workspace.

In a development build with no `AUTH_USERS` configured on the development API, tap **Open local demo**. Keep this API private because the demo grants owner access. For an authenticated workspace, provision the member and configure `AUTH_USERS` and `SESSION_KEY` as described in README.md. Sign in with the user ID, password and current six-digit authenticator code. **Use biometric unlock** saves the eight-hour bearer session to SecureStore and locks the app when it enters the background. Without that option, the session stays in memory. Sign out clears the saved session and attempts to unregister this device.

### iOS Simulator

On a Mac with Xcode, an installed iOS Simulator runtime and CocoaPods, run the following in a second terminal from the repository root. The simulator shares the Mac's loopback address.

```sh
cd apps/mobile
export NODE_ENV=development
export EXPO_PUBLIC_API_URL=http://127.0.0.1:4000
npx expo run:ios --device --port 8090
```

Select an installed simulator. For a biometric smoke test use Simulator → Features → Face ID → Enrolled, sign in with biometric unlock enabled, background the app, return and tap **Unlock with biometrics**. Choose **Matching Face** or **Non-matching Face** to exercise the two outcomes.

### Android Emulator

Install Android Studio, JDK 17, the Android SDK and platform tools. Set `ANDROID_HOME` and put its `platform-tools` directory on PATH. Start an Android Virtual Device from Device Manager. Use the emulator's host alias to reach the API.

```sh
cd apps/mobile
export NODE_ENV=development
export EXPO_PUBLIC_API_URL=http://10.0.2.2:4000
adb devices
npx expo run:android --device --port 8090
```

Select the emulator. After the first native build on either platform, restart Metro with `npx expo start --dev-client --port 8090` and press **i** or **a**. Rebuild after changing native dependencies or plugins. Run only one Metro process per port.

### Expo Go and physical phones

Install an SDK 55 compatible client from [Expo Go](https://expo.dev/go). If that version is unavailable for your device, use a development build. The phone and Metro host must be reachable from each other. Use a trusted HTTPS API address reachable by the phone. If the API is behind the web proxy, include its `/api` prefix. For a private test LAN with demo data only, restart the server command with `API_HOST=0.0.0.0` and use the computer's LAN IP with port 4000. Avoid public networks and real credentials over HTTP.

```sh
cd apps/mobile
export NODE_ENV=development
printf 'Reachable API base URL > '
read -r EXPO_PUBLIC_API_URL
export EXPO_PUBLIC_API_URL
npx expo start --go --lan --port 8090
```

Scan the QR code with the iOS camera or Expo Go on Android. For a simulator or emulator, use the matching API URL above and press **i** or **a**. Restart Metro after changing the API address. Expo Go supports the main workflows. Use a native development build for Face ID and remote push registration.

### EAS builds and push setup

Run these commands from `apps/mobile`. Verify ownership of `com.guestfrom.mobile` or change both identifiers in `app.json` before linking. Use an Expo account with access to the intended project.

```sh
npx eas-cli@latest login
npx eas-cli@latest init
printf 'Deployed HTTPS API base URL > '
read -r EXPO_PUBLIC_API_URL
export EXPO_PUBLIC_API_URL
for environment in development preview production
do
  npx eas-cli@latest env:create --environment "$environment" --name EXPO_PUBLIC_API_URL --value "$EXPO_PUBLIC_API_URL" --visibility plaintext
done
```

Use `env:update` for an existing variable. Use separate URLs per environment if appropriate. Release builds require HTTPS. Only the public base URL belongs in the client. Keep database, signing and provider credentials on the server or in the corresponding credential manager.

When EAS prompts for a manual update to dynamic config, copy the project UUID from the CLI into `expo.extra.eas.projectId` in `app.json`. The dynamic config preserves this value. Confirm the linked project with `npx eas-cli@latest project:info`.

For Android push, register the Android package in Firebase and download the matching client configuration to `apps/mobile/google-services.json`. It is ignored by Git. The app config reads `GOOGLE_SERVICES_JSON` as a file path. For local Android builds export the path before running Expo. For EAS create the file variable in each build environment.

```sh
export GOOGLE_SERVICES_JSON="$PWD/google-services.json"
for environment in development preview production
do
  npx eas-cli@latest env:create --environment "$environment" --name GOOGLE_SERVICES_JSON --type file --value "$GOOGLE_SERVICES_JSON" --visibility sensitive
done
```

Upload the FCM v1 service account with `npx eas-cli@latest credentials --platform android`. For iOS use `npx eas-cli@latest credentials --platform ios` to set up APNs and Apple signing. Register physical iOS devices with `npx eas-cli@latest device:create` before an internal build.

```sh
npx eas-cli@latest build --profile development --platform all
npx expo start --dev-client --lan --port 8090
```

Install the development builds from the EAS links, open the development client and scan Metro's QR code. For a standalone internal distribution, a simulator build, or store binaries, choose the corresponding command below.

```sh
npx eas-cli@latest build --profile preview --platform all
npx eas-cli@latest build --profile simulator --platform ios
npx eas-cli@latest build --profile production --platform all
```

On a physical device tap **Inbox → Alerts**, grant notification permission and check for the registration message. The app registers the Expo token with `POST /mobile/push-token`. Migration `0003_mobile_push.sql` stores tokens under the authenticated organization and member with row-level security. This checkpoint covers registration and removal. An Expo push sender is outside this change. The existing worker's Web Push path remains separate.

### Operational checks

- Pull down on Home to reload. Check the organization's date, arrivals, departures and room status. The app refreshes every 15 seconds in the foreground and when returning to the app.
- Tap a calendar cell and choose a quick adjustment, block or unblock. Rates apply to the room type. Blocks affect one door and unblocking preserves neighboring nights. Enter a custom rate or minimum and tap **Save rate and stay** for precise values.
- Open a guest thread, review the reservation card, choose a template, then send. The inbox displays existing Airbnb, Booking.com and Direct conversations. Delivery depends on a configured connection for that channel. The demo seed includes only OTA messages.
- Open Channels and tap **Resync all channels** to retry failures and enqueue inventory updates. Actions follow the server's role permissions.

### Repeat verification

```sh
pnpm verify:all
NODE_ENV=production pnpm --filter web build
cd apps/mobile
NODE_ENV=production npx expo export --platform all
```

The export writes `apps/mobile/dist/metadata.json` and the two native bundles. For a release export set `EXPO_PUBLIC_API_URL` to the deployed HTTPS API before bundling.
