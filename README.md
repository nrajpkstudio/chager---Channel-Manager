# Guestfrom

Multi-tenant channel manager and property management workspace. The monorepo contains a Next.js 15 web app, Fastify API, BullMQ worker and shared PostgreSQL, inventory, security and channel adapter packages.

## Run locally

Use Node 24 and pnpm 10.30.3. This cloud machine already has the local database and Redis connection variables. From the repository root on a fresh instance, run the following commands.

```sh
pnpm install --frozen-lockfile
pnpm db:setup
pnpm dev
```

The web app listens on loopback port 3000 and proxies `/api` to Fastify on port 4000. Turbo starts all three processes. Stop any running production web server and worker before starting another copy. In development, an empty demo workspace is seeded with fictional stays. The UI opens as the demo owner. Keep this instance private.

- Set `DATABASE_URL` to the local `channel_manager` database on port 5432 as `saas_admin`. Set `REDIS_URL` to a dedicated local Redis on port 6379. Use a private environment manager for secrets. The tools inherit exported variables.
- `pnpm native` checks PostgreSQL and Redis and starts installed services with the system service commands. This cloud image lacked both system services. On a bare Linux image the installer builds checksum-verified PostgreSQL 16.13 with btree_gist and Redis 7.4.2 from source using curl, GCC, make and tar. These loopback-only builds are for local development. Set `GUESTFROM_NATIVE_HOME` to a writable absolute path to change the default `/workspace/.bin`.
- `pnpm migrate` applies checksummed Drizzle SQL and custom migrations in order under a transaction advisory lock. `pnpm seed` is idempotent. `SEED_ORG=<workspace id> pnpm seed` adds the same sample data to an existing workspace that has no properties yet, and refuses in production. `pnpm db:setup` combines native startup, migrations and demo seeding. Use migrations alone against a prepared deployment database.
- The default `KMS_MODE=local_mock` generates local 256-bit keys in the ignored `.local/` directory on first use. Keep the key material private and back it up separately from the data. Removing it makes existing encrypted credentials unreadable.
- The workspace uses the database and Redis directly. In a new shell with an incompatible fallback pnpm, prepend `/workspace/.bin/node_modules/.bin` to PATH.

## Verify

```sh
pnpm verify:all
pnpm --filter web build
```

The first command runs strict TypeScript, ESLint and Vitest. Tests require PostgreSQL and Redis, create temporary tenant fixtures and clean up those fixtures. The local timing assertions cover signed webhook round trips on loopback and can be sensitive to machine load.

To test the production frontend, stop the dev processes. Run `pnpm exec turbo run dev --filter=api --filter=worker` in one shell and `pnpm --filter web start` in another. Then run `pnpm browser` with desktop Chromium available at `/usr/bin/chromium` or via `CHROMIUM_PATH`. Use a disposable seeded development workspace. The test edits rates, books and cancels a stay, blocks and releases dates, and reconnects a simulated channel. It checks desktop and mobile views for console, HTTP and runtime errors.

## Operating the workspace

Drag across vacant calendar cells to edit prices, restrictions, blocks or a direct stay. A rate affects its room type and a block affects a single physical door. Keyboard users can move with arrows and press R or B. Use Cmd/Ctrl+K for guest and room lookup. Click sync health to inspect recent deliveries, with the provider's task ID for each. Room types and extra rates are added under Properties & Rates, where **Change prices** edits several rates over several dates and sends them as one update. Inbox replies can include HTTPS attachments and be scheduled.

The ledger uses half-open dates. The database rejects overlapping holds, confirmed stays and blocks on one physical unit. The engine uses savepoints to retry competing assignments and sends new inventory calculations through the transactional outbox. SQL uses the restricted chager_runtime role and transaction-local `set_config('app.current_org_id', $1, true)`, the parameterized equivalent of SET LOCAL. Requests never use migration privileges.

## Deployment configuration

[PRODUCTION_READINESS.md](PRODUCTION_READINESS.md) lists what is verified in code and what still needs outside setup before real guests use the system.

### Build and run

```sh
pnpm install --frozen-lockfile
pnpm migrate
pnpm --filter api --filter worker --filter web build
```

Start each service from its own folder with `pnpm start`. The API and worker start scripts set `NODE_ENV=production`. In production both exit with code 1 and name every setting that is missing, a development default or invalid. Demo sign-in, the mock channel, its webhook and the consent simulator do not exist in production, and `pnpm seed` refuses to run.

- The API serves `/healthz` (process is up) and `/readyz` (database and Redis answer) on `API_PORT`, default 4000. The worker serves both on `WORKER_HEALTH_PORT`, default 4001. Both listen on loopback unless `API_HOST` or `WORKER_HEALTH_HOST` says otherwise.
- `SIGTERM` and `SIGINT` stop new work, finish what is running, close live streams and exit. Allow 30 seconds before killing a process.

### The guestfrom.app server

`deploy/` runs everything on one Ubuntu 24.04 machine that can also host other sites. The website listens on 3200, the API on 4000 and the worker on 4001, all on loopback behind Caddy, each as a systemd service with a memory limit. PostgreSQL and Redis run on the same machine.

1. Copy `deploy/` to the server and run `setup.sh` once. It installs PostgreSQL and Redis, creates the logins and writes fresh secrets to `/srv/guestfrom/guestfrom.env`. Add the key service and email settings to that file.
2. Run `deploy/release.sh <ssh host>` from this checkout for the first release and every later one. It sends the source without `.env` files, builds on the server, migrates, restarts and waits for all three health checks. It keeps the previous release.
3. Point the domain at the server, then append `guestfrom.caddy` to `/etc/caddy/Caddyfile`, run `caddy validate` and reload Caddy.

A dump of the database is written to `/srv/guestfrom/backups` every night and kept for a week. It is on the same disk, so copy it elsewhere before real guests depend on it.

### The iPhone app

Release builds only talk to an `https://` API. From `apps/mobile`, with Xcode signed in to the Apple team:

```sh
export EXPO_PUBLIC_API_URL=https://guestfrom.app/api
npx expo prebuild -p ios && (cd ios && pod install)
xcodebuild archive -workspace ios/Guestfrom.xcworkspace -scheme Guestfrom -configuration Release -destination 'generic/platform=iOS' -archivePath build/Guestfrom.xcarchive CODE_SIGN_STYLE=Automatic DEVELOPMENT_TEAM=<team id> -allowProvisioningUpdates
```

Then upload it from Xcode's Organizer. Raise `ios.buildNumber` in `app.json` for every upload.

The app does not offer sign-up, only sign-in and password reset. Apple requires in-app account deletion from any app that lets people create an account.

### Required settings

| Setting                                      | Meaning                                                                                                                                                                                                                                                                                |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                               | Login used by the API and worker. It must own nothing and be a member of `chager_runtime`.                                                                                                                                                                                             |
| `MIGRATION_DATABASE_URL`                     | Owner login used only by `pnpm migrate`. Migration grants `chager_runtime` to the login in `DATABASE_URL`. Do not give this to the services.                                                                                                                                           |
| `REDIS_URL`                                  | Queues, session revocation, rate limits and connection state. Use persistence and `noeviction`.                                                                                                                                                                                        |
| `SESSION_KEY`, `WEBHOOK_SECRET`              | Two different 32-byte random values, base64 encoded.                                                                                                                                                                                                                                   |
| `ORG_IDS`                                    | `all` to serve every workspace, including ones that sign up later, or a comma-separated list of tenant UUIDs. A fixed list needs an API and worker restart after a change.                                                                                                             |
| `KMS_MODE=aws`, `KMS_KEY_ID`                 | Key that wraps channel credentials and authenticator seeds. Supply AWS region and credentials the usual way. Credentials made with `local_mock` must be reconnected.                                                                                                                   |
| `KMS_MODE=oci`, `KMS_KEY_ID`, `KMS_ENDPOINT` | The same job done by an Oracle Cloud vault, in place of AWS. The key ID is the key's OCID and the endpoint is the vault's cryptographic endpoint. The server signs in as the Oracle machine it runs on, so that machine needs permission to use the key and nothing is stored on disk. |
| `APP_ORIGIN`                                 | Public `https://` origin of the web app. The worker needs it too when Channex is on.                                                                                                                                                                                                   |

### Optional settings

| Setting                                                  | Default     | Meaning                                                                                                                                               |
| -------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `API_HOST`, `WORKER_HEALTH_HOST`                         | `127.0.0.1` | Listening address.                                                                                                                                    |
| `CORS_ORIGINS`                                           | none        | Extra browser origins, comma separated.                                                                                                               |
| `TRUST_PROXY`                                            | loopback    | Proxy addresses allowed to state the client IP. Set this when the load balancer is on another machine, otherwise every visitor shares one rate limit. |
| `DB_POOL_MAX`                                            | 10          | Connections per process. Statements stop after 5 seconds and lock waits after 2.                                                                      |
| `ARI_JOBS_PER_MINUTE`                                    | 60          | Outbound price and availability jobs per tenant. Set it from your provider agreement.                                                                 |
| `SSE_INTERVAL_MS`                                        | 3000        | How often open dashboards check for changes.                                                                                                          |
| `ALLOW_LOOPBACK_SERVICES=1`                              | off         | Permits a local database or Redis address in production, for a sidecar proxy.                                                                         |
| `WEBHOOK_SECRET_PREVIOUS`                                | none        | Keeps old webhook signatures valid during a rotation.                                                                                                 |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`             | none        | Usage metering, guest payment links and the signed `/api/hooks/stripe` endpoint.                                                                      |
| `RESEND_API_KEY`, `MAIL_FROM`                            | none        | Invitations and sign-up emails (API only). Verify the sending domain in Resend first. Example sender: `Guestfrom <invites@guestfrom.app>`.            |
| `RESEND_WEBHOOK_SECRET`, `SUPPORT_FORWARD_TO`            | none        | Passes mail for `support@` on the `APP_ORIGIN` domain to this mailbox (API only). See Support mail below.                                             |
| `CHANNEX_API_KEY`, `CHANNEX_URL`                         | none        | Channel connections. Set both, for the API and worker.                                                                                                |
| `SIGN_UP=open`                                           | closed      | Lets anyone create a workspace at `/signup` (API only). Needs email and `ORG_IDS=all`.                                                                |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | none        | Browser notifications.                                                                                                                                |
| `OTEL_EXPORTER_OTLP_ENDPOINT`                            | none        | Worker traces.                                                                                                                                        |

### Support mail

Resend receives mail for the domain but tells nobody. To pass support mail on, add a webhook in Resend for the `email.received` event with the address `<APP_ORIGIN>/api/hooks/resend`. Put its signing secret in `RESEND_WEBHOOK_SECRET` and the mailbox in `SUPPORT_FORWARD_TO`, then restart the API. The Resend key needs full access, because a sending key cannot read received mail.

Each email arrives from `support@` with the writer's address on the first line, and a reply goes to the writer. Attachments are included. Mail for any other address stays in Resend. If passing it on fails, Resend tries again for about a day, and the original stays in Resend.

### People

`pnpm provision` creates a workspace from `ORG_ID` (UUID), `ORG_SLUG`, `ORG_NAME`, `OWNER_EMAIL` and optionally `STRIPE_CUSTOMER_ID`. It emails the owner an invitation, or prints the link when email is not set up. Run it with the same `APP_ORIGIN`, `RESEND_API_KEY` and `MAIL_FROM` as the API. With a fixed `ORG_IDS` list, add the new ID and restart the API and worker so they serve that workspace.

Everyone else joins from **Settings → Team**, where an owner or admin sends, cancels and removes. An invitation opens `/join`, works once and for 3 days, and sets that person's password and authenticator. Their email address is their user name. If an email cannot be sent, the screen offers the link to pass on.

The older route still works: set `OWNER_ID` in place of `OWNER_EMAIL` and list the owner in `AUTH_USERS`, a JSON array of records with user, org, salt, hash and otp. The hash is the hex encoding of Node `scrypt(password, salt, 32)` and otp is the base32 authenticator seed.

With `SIGN_UP=open`, anyone can also start at `/signup` with a business name, email and currency. The emailed link works for one day and carries the request, signed, so nothing is stored for an unconfirmed address. The workspace and its owner are created together once the password and authenticator are set. The reply is the same whether or not an address already has an account. Limits are 3 sign-ups an hour for an address and 10 for a connection. The worker starts serving a new workspace within about 15 seconds. New workspaces are in trial, and nothing ends a trial automatically yet.

**Forgot your password?** on the sign-in page emails a link that works for one hour. Choosing a new password also needs a current code from that person's authenticator. It ends all their sessions, spends any other reset links and emails them a notice. Someone who has lost their authenticator has to be removed and invited again. A sole owner cannot be recovered that way yet, so keep two owners. Accounts listed in `AUTH_USERS` are not covered.

There is no guest email yet.

### Webhooks

Channel events arrive at `/api/hooks/{organization UUID}/channex`. A sender proves itself in one of two ways.

- Channex sends the header `x-channex-token`. Guestfrom sets this up itself when a property is connected, with a different value for each workspace. Channex retries for a day, so an event is accepted for 25 hours. It only names a booking, which is then fetched from Channex, so a repeat cannot change anything.
- A bridge sends `x-timestamp` and `x-signature`, the hex HMAC-SHA256 of `timestamp + "." + body` under the tenant key from `hookKey` in `packages/security/index.ts`. These are refused after five minutes.

Never hand out `WEBHOOK_SECRET` itself. In Stripe, send these events to `/api/hooks/stripe`: `customer.subscription.created`, `.updated` and `.deleted`; `checkout.session.completed`, `.async_payment_succeeded` and `.expired`; `charge.refunded` and `charge.dispute.created`.

### Connecting channels

Guestfrom reaches Booking.com, Airbnb and others through [Channex](https://channex.io), with one Channex account for the whole business. Customers never see or enter a key.

Set `CHANNEX_API_KEY` for the API and worker, and `CHANNEX_URL` to `https://staging.channex.io/api/v1` for testing or `https://app.channex.io/api/v1` once Channex has certified Guestfrom. Without a key, the connect screen says that channels are not switched on.

An owner or admin then opens **Channels → Connect channel**, fills in the contact details channels insist on, and signs in to each channel on Channex's own page inside Guestfrom.

- **Setting up.** The property, its room types, rates and webhook are created at Channex once, and later changes to names and rooms follow within a minute. The first update covers 500 nights in two calls.
- **Sending.** Changes to one property within a couple of seconds go out together, at most one call for room counts and one for prices. Channex allows ten of each a minute for a property. Guestfrom sends eight, and keeps two for nights that must close at once. A booking sends only the new room count, unless it changes how long a stay can be. Everything is sent in full once a day at most, between one and five in the morning.
- **Receiving.** A booking is confirmed to Channex only after it is saved here. Every five minutes the worker also collects any booking whose notice was lost or whose fetch failed during an outage. Guest messages and connection problems arrive the same way.
- **Certification.** Sync health lists the task IDs that Channex's form asks for. [CHANNEX_CERTIFICATION.md](CHANNEX_CERTIFICATION.md) holds the answers from the test system.

Guest messages need the Channex Messages app on each property, which Channex charges for separately. Attachments in replies are sent as a link.

`apps/api/connect.ts` also holds an OAuth broker flow (`OAUTH_AUTHORIZE_URL`, `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET`, `OAUTH_TOKEN_URL`, `OAUTH_LISTINGS_URL`) for a future direct partner. Nothing in the app uses it outside the local demo.

## Release scope

The local workflow and mocked partner contracts are tested. Real partner access, token lifecycle, production credentials, external billing, notification delivery, tracing export, regulatory approval, uptime and high-volume latency need deployment-specific validation. [PRODUCTION_READINESS.md](PRODUCTION_READINESS.md) records each one. Direct Airbnb and Booking.com connectivity certification, special offers, channel-specific cancellation policies and a full listing-content management UI are outside the verified local workflow.
