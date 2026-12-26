import { Linking } from 'react-native'
import { fireEvent, screen, renderRouter, waitFor } from 'expo-router/testing-library'
import * as Local from 'expo-local-authentication'
import * as SecureStore from 'expo-secure-store'
import type { Workspace } from '@guestfrom/shared'
import { origin } from '../src/client'

jest.mock('../global.css', () => ({}))
jest.mock('@gorhom/bottom-sheet', () => ({
  __esModule: true,
  ...jest.requireActual('@gorhom/bottom-sheet/mock'),
}))
jest.mock(
  'react-native-safe-area-context',
  () => jest.requireActual('react-native-safe-area-context/jest/mock').default,
)
jest.mock('@expo/vector-icons/Feather', () => 'Icon')
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(),
  setItemAsync: jest.fn(),
  deleteItemAsync: jest.fn(),
}))
jest.mock('expo-local-authentication', () => ({
  hasHardwareAsync: async () => true,
  isEnrolledAsync: async () => true,
  authenticateAsync: jest.fn(),
}))
const id = '11111111-1111-4111-8111-111111111111'
const workspace: Workspace = {
  org: {
    name: 'Harbor',
    default_currency: 'USD',
    today: '2026-05-03',
    tax_percentage: '0',
    tourism_fee: '0',
    billing_status: 'active',
  },
  role: 'owner',
  user: 'test',
  local: true,
  payments: false,
  units: [
    {
      id,
      number: '101',
      clean: 'clean',
      room: 'Suite',
      type: id,
      property: 'Quay',
      city: 'Bath',
      price: 180,
      plan: id,
    },
  ],
  bookings: [
    {
      id,
      unit: id,
      type: id,
      start: '2026-05-03',
      end: '2026-05-04',
      guest: 'Ada',
      channel: 'Direct',
      status: 'confirmed',
      amount: 180,
      paid: 0,
      currency: 'USD',
    },
  ],
  messages: [
    {
      booking: id,
      body: 'Hello',
      sender: 'guest',
      status: 'unread',
      sent: '2026-05-03T04:00:00.000Z',
      attachment: null,
    },
  ],
  rates: [{ plan: id, day: '2026-05-04', price: 110, min: 2, cta: true, ctd: false, stop: false }],
  channels: [{ id, name: 'Airbnb', provider: 'mock', status: 'active', rooms: 1, markup: 0 }],
  logs: [],
  health: { pending: 0, failed: 1, stamp: null },
  tasks: [],
  alerts: [
    {
      id,
      severity: 'high',
      kind: 'overbooked',
      message: 'No free room for a guest',
      stamp: '2026-05-03T04:00:00.000Z',
    },
  ],
}
const session = { token: 'saved', expires: Date.now() + 3600000 }
const calls: unknown[] = []
let served = workspace
type Offer = { open: boolean; url: string; reset: string | null }
const closed: Offer = { open: false, url: 'https://guestfrom.app/signup', reset: null }
let offer = closed
beforeEach(() => {
  jest.clearAllMocks()
  calls.length = 0
  served = workspace
  offer = closed
  jest.mocked(SecureStore.getItemAsync).mockResolvedValue(null)
  jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    if (init?.body) calls.push(JSON.parse(String(init.body)))
    const data = String(url).endsWith('/workspace')
      ? served
      : String(url).endsWith('/login')
        ? session
        : String(url).endsWith('/signup')
          ? offer
          : { ok: true }
    return new Response(JSON.stringify(data), { status: 200 })
  })
})
afterEach(() => jest.restoreAllMocks())
async function fillIn() {
  renderRouter('./app')
  fireEvent.changeText(await screen.findByLabelText('Email or user name'), 'desk')
  fireEvent.changeText(screen.getByLabelText('Password'), 'example password')
  fireEvent.changeText(screen.getByLabelText('Authenticator code'), '123456')
}
async function open() {
  await fillIn()
  fireEvent.press(screen.getByText('Sign in'))
  await screen.findByText('Today')
}
it('offers only a real sign-in, with a button tall enough to tap', async () => {
  await fillIn()
  expect(screen.queryByText(/demo/i)).toBeNull()
  expect(screen.getByRole('button', { name: 'Sign in' })).toHaveStyle({ minHeight: 46 })
})
it('opens password reset in the browser only while it is offered, and never offers sign-up', async () => {
  const visit = jest.spyOn(Linking, 'openURL').mockResolvedValue(true)
  const { unmount } = renderRouter('./app')
  await screen.findByText('Welcome back')
  await waitFor(() => expect(global.fetch).toHaveBeenCalledWith(origin + '/signup', expect.anything()))
  expect(screen.queryByText('Forgot your password?')).toBeNull()
  unmount()
  offer = { ...closed, open: true, reset: 'https://guestfrom.app/reset' }
  renderRouter('./app')
  fireEvent.press(await screen.findByText('Forgot your password?'))
  expect(visit).toHaveBeenCalledWith('https://guestfrom.app/reset')
  expect(screen.queryByText('Create your account')).toBeNull()
})
it('links to the privacy policy and support before and after signing in', async () => {
  const visit = jest.spyOn(Linking, 'openURL').mockResolvedValue(true)
  await fillIn()
  fireEvent.press(screen.getByText('Privacy policy'))
  expect(visit).toHaveBeenLastCalledWith('https://guestfrom.app/privacy')
  fireEvent.press(screen.getByText('Sign in'))
  await screen.findByText('Today')
  fireEvent.press(screen.getByText('Support'))
  expect(visit).toHaveBeenLastCalledWith('https://guestfrom.app/support')
})
it('does not offer alerts the server cannot send yet', async () => {
  await open()
  fireEvent.press(screen.getByText('Inbox'))
  await screen.findByText('Hello')
  expect(screen.queryByText('Alerts')).toBeNull()
})
it('signs in, renders today and writes a housekeeping change with the bearer token', async () => {
  await open()
  expect(screen.getByText('Ada')).toBeTruthy()
  expect(screen.getByText('Check-ins · 1')).toHaveStyle({ fontVariant: ['tabular-nums'] })
  fireEvent.press(screen.getByLabelText('Dirty room 101'))
  await waitFor(() => expect(calls).toContainEqual({ action: 'clean', id, value: 'dirty' }))
  expect(global.fetch).toHaveBeenCalledWith(
    origin + '/change',
    expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer saved' }) }),
  )
})
it('unlocks only after biometric success', async () => {
  jest.mocked(SecureStore.getItemAsync).mockResolvedValue(JSON.stringify({ ...session, origin }))
  jest
    .mocked(Local.authenticateAsync)
    .mockResolvedValueOnce({ success: false, error: 'user_cancel' })
    .mockResolvedValueOnce({ success: true })
  renderRouter('./app')
  fireEvent.press(await screen.findByText('Unlock with biometrics'))
  await screen.findByText(/Unlock cancelled/)
  expect(global.fetch).not.toHaveBeenCalledWith(origin + '/workspace', expect.anything())
  fireEvent.press(screen.getByText('Unlock with biometrics'))
  await screen.findByText('Today')
})
it('edits a night without changing arrival and departure restrictions', async () => {
  await open()
  fireEvent.press(screen.getByText('Calendar'))
  fireEvent.press(await screen.findByLabelText('Quay 101 2026-05-04 Open'))
  fireEvent.press(await screen.findByText('Rate +10'))
  await waitFor(() =>
    expect(calls).toContainEqual({
      action: 'rate',
      unit: id,
      start: '2026-05-04',
      end: '2026-05-05',
      price: 120,
      min: 2,
      cta: true,
      ctd: false,
      stop: false,
    }),
  )
})
it('opens a direct guest thread and sends a template', async () => {
  await open()
  fireEvent.press(screen.getByText('Inbox'))
  fireEvent.press(await screen.findByText('Hello'))
  fireEvent.press(await screen.findByText('Arrival'))
  await waitFor(() => expect(screen.getByText('Send')).toBeEnabled())
  fireEvent.press(screen.getByText('Send'))
  await waitFor(() =>
    expect(calls).toContainEqual({ action: 'reply', id, body: expect.stringContaining('arrival time') }),
  )
})
it('shows failed syncs and requests resync', async () => {
  await open()
  fireEvent.press(screen.getByText('Channels'))
  await screen.findByText('1 failed sync')
  expect(screen.queryByText(/mock/)).toBeNull()
  fireEvent.press(screen.getByText('Resync all channels'))
  await screen.findByText(/Resync requested/)
  expect(calls).toContainEqual({ action: 'sync' })
})
it('uses secure storage for opt-in login and clears it on logout', async () => {
  await fillIn()
  fireEvent(await screen.findByLabelText('Use biometric unlock'), 'valueChange', true)
  fireEvent.press(screen.getByText('Sign in'))
  fireEvent.press(await screen.findByText('Sign out'))
  await screen.findByText('Welcome back')
  expect(calls[0]).toEqual({ user: 'desk', password: 'example password', code: '123456' })
  expect(SecureStore.setItemAsync).toHaveBeenCalledWith(
    'guestfrom.session',
    JSON.stringify({ ...session, origin }),
    expect.anything(),
  )
  expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith('guestfrom.session')
})
it('blocks a single vacant night in two taps', async () => {
  await open()
  fireEvent.press(screen.getByText('Calendar'))
  fireEvent.press(await screen.findByLabelText('Quay 101 2026-05-04 Open'))
  fireEvent.press(await screen.findByText('Block this night'))
  await waitFor(() =>
    expect(calls).toContainEqual({ action: 'block', unit: id, start: '2026-05-04', end: '2026-05-05' }),
  )
})
it('shows a high priority alert and lets the desk dismiss it', async () => {
  await open()
  fireEvent.press(await screen.findByText('Dismiss'))
  expect(screen.getByText('No free room for a guest')).toBeTruthy()
  await waitFor(() => expect(calls).toContainEqual({ action: 'alert_ack', id }))
})
it('gives housekeeping only its rooms', async () => {
  served = {
    ...workspace,
    role: 'housekeeping',
    units: [{ ...workspace.units[0], price: null }],
    bookings: [],
    messages: [],
    rates: [],
    channels: [],
    alerts: [],
  }
  await open()
  expect(await screen.findByLabelText('Dirty room 101')).toBeEnabled()
  for (const hidden of ['Calendar', 'Inbox', 'Channels', 'No channels connected', 'Check-ins · 0'])
    expect(screen.queryByText(hidden)).toBeNull()
})
it('ends the session on the server when signing out', async () => {
  await open()
  fireEvent.press(screen.getByText('Sign out'))
  await waitFor(() =>
    expect(global.fetch).toHaveBeenCalledWith(
      origin + '/logout',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer saved' }),
      }),
    ),
  )
})
