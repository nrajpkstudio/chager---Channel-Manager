import { api, type Change, type Login, type PushRegistration } from '@guestfrom/shared'
import { Platform } from 'react-native'

export const origin = (
  process.env.EXPO_PUBLIC_API_URL ??
  (Platform.OS === 'android' ? 'http://10.0.2.2:4000' : 'http://127.0.0.1:4000')
).replace(/\/+$/, '')
export class Unauthorized extends Error {}
async function request<T>(
  route: { path: string; output: { parse: (value: unknown) => T } },
  token?: string,
  body?: unknown,
) {
  if (!__DEV__ && !origin.startsWith('https://')) throw Error('Set an HTTPS API URL for this build.')
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 15000)
  try {
    const response = await fetch(origin + route.path, {
      method: body ? 'POST' : 'GET',
      credentials: 'omit',
      signal: controller.signal,
      headers: {
        'x-guestfrom': '1',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    })
    if (response.status === 401)
      throw new Unauthorized(
        token ? 'Session expired. Please sign in again.' : 'Check your login and authenticator code.',
      )
    const value: unknown = await response.json()
    if (!response.ok)
      throw Error(
        typeof value === 'object' && value && 'error' in value && typeof value.error === 'string'
          ? value.error
          : 'Request failed.',
      )
    return route.output.parse(value)
  } finally {
    clearTimeout(timeout)
  }
}
export const signIn = (input: Login) => request(api.login, undefined, input)
export const signUpOffer = () => request(api.signup)
export const loadWorkspace = (token: string) => request(api.workspace, token)
export const update = (token: string, input: Change) => request(api.change, token, input)
export const register = (token: string, input: PushRegistration) => request(api.push, token, input)
export const signOut = (token: string) => request(api.logout, token, {})
export function errorText(error: unknown) {
  if (error instanceof Error && error.name !== 'ZodError' && error.name !== 'SyntaxError')
    return error.message
  return 'Unexpected API response. Check the server and try again.'
}
