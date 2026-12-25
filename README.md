# Chager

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
- `pnpm native` checks PostgreSQL and Redis and starts installed services with the system service commands. This cloud image lacked both system services. On a bare Linux image the installer builds checksum-verified PostgreSQL 16.13 with btree_gist and Redis 7.4.2 from source using curl, GCC, make and tar. These loopback-only builds are for local development. Set `CHAGER_NATIVE_HOME` to a writable absolute path to change the default `/workspace/.bin`.
- `pnpm migrate` applies checksummed Drizzle SQL and custom migrations in order under a transaction advisory lock. `pnpm seed` is idempotent. `pnpm db:setup` combines native startup, migrations and demo seeding. Use migrations alone against a prepared deployment database.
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

Drag across vacant calendar cells to edit prices, restrictions, blocks or a direct stay. A rate affects its room type and a block affects a single physical door. Keyboard users can move with arrows and press R or B. Use Cmd/Ctrl+K for guest and room lookup. Click sync health to inspect recent deliveries. Inbox replies can include HTTPS attachments and be scheduled.

The ledger uses half-open dates. The database rejects overlapping holds, confirmed stays and blocks on one physical unit. The engine uses savepoints to retry competing assignments and sends new inventory calculations through the transactional outbox. SQL uses the restricted chager_runtime role and transaction-local `set_config('app.current_org_id', $1, true)`, the parameterized equivalent of SET LOCAL. Migration and fixture cleanup privileges must remain isolated from request processing. Use a dedicated runtime login with membership in chager_runtime in a deployment, and a separate administrative login for migration.

## Deployment configuration

- Provision a workspace with `pnpm provision` and exported `ORG_ID` (UUID), `ORG_SLUG`, `ORG_NAME`, `OWNER_ID` and optionally `STRIPE_CUSTOMER_ID`. Include each provisioned UUID in comma-separated `ORG_IDS` for webhook and worker routing. Restart workers on membership list changes.
- Use `NODE_ENV=production`, HTTPS termination with TLS 1.3, and a trusted proxy. Set independent base64-encoded 32-byte `SESSION_KEY` and `WEBHOOK_SECRET`. Supply `AUTH_USERS` securely as a JSON array of records with unique user, org, salt, hash and otp fields. The hash is the hex encoding of Node scrypt(password, salt, 32). The otp field holds the base32 authenticator seed. User IDs must be members of the corresponding organization. Authenticated sessions are signed, HTTP-only and secure. Never expose the local demo as a production tenant.
- Configure AWS region, credentials and `KMS_KEY_ID`, then select `KMS_MODE=aws`. A new random data key encrypts each credential with AES-256-GCM and authenticated organization/channel context. Existing local envelopes require re-encryption or reconnection before switching providers.
- The local OAuth simulator exercises consent, callback, listing review and initial sync. Live operation requires a partner-approved OAuth broker. Configure `APP_ORIGIN`, `OAUTH_AUTHORIZE_URL`, `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET`, `OAUTH_TOKEN_URL`, `OAUTH_LISTINGS_URL` and `CHANNEX_URL` (defaults to staging). The callback is `/api/oauth/callback`. The broker must return a Channex-compatible access token and an array of listings matching the schema in apps/api/connect.ts. Each listing maps to an existing room type. OAuth state is process-local and expires in ten minutes. Use sticky routing if scaling out the API.
- Send JSON events containing id, event and payload to `/api/hooks/{organization UUID}/{provider}` for mock or channex. Provide the SHA-256 HMAC of the exact body as the hex x-signature header. Use an organization-specific signing key derived by hookKey in apps/api/hooks.ts, never the master secret. The Channex bridge must provide booking_id and property_id. Outbound ARI is grouped by tenant, room type, rate plan and adjacent dates. A six-hour worker pulls reservations and republishes the next 365 days.
- Optional credentials include `STRIPE_SECRET_KEY` for an active_units meter and Checkout links, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` for Web Push, and `OTEL_EXPORTER_OTLP_ENDPOINT` for traces. Configure the Stripe meter for last-value usage. Payment links initiate checkout. Settlement accounting requires a separate payment confirmation integration.

## Release scope

The local workflow and mocked partner contracts are tested. Real partner access, token lifecycle, production credentials, external billing, notification delivery, tracing export, regulatory approval, uptime and high-volume latency need deployment-specific validation. Direct Airbnb and Booking.com connectivity certification, special offers, channel-specific cancellation policies and a full listing-content management UI are outside the verified local workflow.
