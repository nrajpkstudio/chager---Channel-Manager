# Chager build checkpoints

1. Passed — PostgreSQL 16.13 + Redis 7.4.2 native. Drizzle migrations applied twice. Type check and Vitest exited 0 (3 tests). One booking, 49 exclusion violations, unfiltered RLS reads, forged writes and envelope integrity verified.
2. Passed — Seven Vitest tests and type check exited 0. Adjacency, contention, nightly inventory, cycles, missing prices, markup, rounding and taxes verified.
3. Passed — Nine Vitest tests and tsc exited 0. Real HTTP round trips 10.0 and 8.4 ms on localhost. Duplicate delivery stored once. Seven rows coalesced into one mock OTA batch through BullMQ. Channex verified with local HTTP fixtures only.
4. Passed — Next.js 15.5.31 production build exited 0. Chromium desktop and mobile passed with zero console or runtime errors, including drag edits, booking, blocking, palette, inbox and local OAuth through Go live.
5. Passed — `pnpm verify:all` exited 0 in the default shell. Strict TypeScript and ESLint passed. All 12 tests across four files passed. `pnpm --filter web build` and `pnpm browser` also exited 0 after the final changes.

## Handoff

Native PostgreSQL and Redis are running. The production web build is serving on loopback port 3000 with the API on 4000 and one local tenant worker. See README.md for a clean restart and release prerequisites. Live OTA, KMS, Stripe and notification credentials were not used. These tests do not establish production partner certification or an uptime SLA.
