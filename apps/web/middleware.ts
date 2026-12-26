import { NextResponse, type NextRequest } from 'next/server'
/** Only scripts carrying this request's nonce may run, so text from a guest can never become code. */
export function middleware(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64')
  const dev = process.env.NODE_ENV !== 'production'
  const policy = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ''}`,
    // Layout positions the calendar with style attributes.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' https: data:",
    `connect-src 'self'${dev ? ' ws:' : ''}`,
    "font-src 'self'",
    "worker-src 'self'",
    "manifest-src 'self'",
    // Where people sign in to their own channel accounts.
    'frame-src https://app.channex.io https://staging.channex.io',
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ')
  const headers = new Headers(request.headers)
  headers.set('x-nonce', nonce)
  headers.set('Content-Security-Policy', policy)
  const response = NextResponse.next({ request: { headers } })
  response.headers.set('Content-Security-Policy', policy)
  return response
}
// The API sends its own headers, and static files run nothing.
export const config = {
  matcher: '/((?!api/|_next/static|_next/image|sw.js|mark.svg|manifest.webmanifest).*)',
}
