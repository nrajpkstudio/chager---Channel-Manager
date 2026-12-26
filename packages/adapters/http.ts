import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { assertNoTransaction } from '../db'
export interface Call {
  correlation: string
  method: string
  path: string
  status: number | null
  ms: number
  /** The provider's own references for the work it queued. */
  tasks?: string[]
}
const calls = new AsyncLocalStorage<Call[]>()
/** Runs work and returns every provider request it made, whether or not it succeeded. */
export async function record<T>(run: () => Promise<T>) {
  const made: Call[] = []
  try {
    return { calls: made, value: await calls.run(made, run) }
  } catch (error) {
    return { calls: made, error: error ?? Error('Unknown failure') }
  }
}
export const note = (call: Call) => void calls.getStore()?.push(call)
/** Keeps the provider's references with the request that was just made. */
export function refer(tasks: string[]) {
  const last = calls.getStore()?.at(-1)
  if (last) last.tasks = tasks
}
// Identifiers in paths can point at a guest thread or booking, so only the shape is kept.
const shape = (url: string) => new URL(url).pathname.replace(/\/(?=[^/]*\d)[\w%.-]{8,}(?=\/|$)/g, '/:id')
/** The only way out to a provider: never inside a transaction, always bounded, always recorded. */
export async function outbound(url: string, init: RequestInit, timeout = 12000) {
  assertNoTransaction()
  const correlation = randomUUID(),
    start = Date.now()
  let status: number | null = null
  try {
    const headers = new Headers(init.headers)
    headers.set('X-Correlation-Id', correlation)
    const response = await fetch(url, {
      redirect: 'error',
      ...init,
      headers,
      signal: AbortSignal.timeout(timeout),
    })
    status = response.status
    return response
  } finally {
    note({ correlation, method: init.method ?? 'GET', path: shape(url), status, ms: Date.now() - start })
  }
}
export class RemoteError extends Error {
  constructor(
    public status: number,
    public retryAfter?: number,
    /** The provider's own words about a refused request. */
    public detail?: string,
  ) {
    super('Channel responded ' + status + (detail ? ': ' + detail : ''))
  }
  get retryable() {
    return this.status === 408 || this.status === 429 || this.status >= 500
  }
}
/** Milliseconds from a Retry-After header, in either of its two forms, capped at an hour. */
export function retryAfter(header: string | null, now = Date.now()) {
  if (!header) return undefined
  const wait = /^\d+$/.test(header.trim()) ? Number(header) * 1000 : Date.parse(header) - now
  return Number.isFinite(wait) ? Math.min(Math.max(wait, 0), 3600000) : undefined
}
const steps = [2000, 8000, 32000, 120000]
/** Exponential steps with jitter, never sooner than the provider asked for. */
export function backoff(attempt: number, error?: unknown, random = Math.random) {
  const base = steps[Math.min(Math.max(attempt, 1), steps.length) - 1]
  const wait = Math.round(base * (0.5 + random()))
  const asked = error instanceof RemoteError ? error.retryAfter : undefined
  return asked === undefined ? wait : Math.max(wait, asked + Math.round(random() * 1000))
}
