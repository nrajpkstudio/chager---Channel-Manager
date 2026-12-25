import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import {
  Alert,
  AppState,
  Image,
  KeyboardAvoidingView,
  Linking,
  Platform,
  ScrollView,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native'
import * as Local from 'expo-local-authentication'
import * as SecureStore from 'expo-secure-store'
import { mobileSession, type Login, type Session } from '@guestfrom/shared'
import icon from '../assets/icon.png'
import { Button, fieldStyle } from './ui'
import { signIn, signOut, signUpOffer, errorText, origin } from './client'
import { disablePush } from './push'

const key = 'guestfrom.session'
const Auth = createContext<{
  session: Session | null
  start: (s: Session, lock: boolean) => void
  logout: () => void
} | null>(null)
export function useAuth() {
  const auth = useContext(Auth)
  if (!auth) throw Error('Session provider missing')
  return auth
}
export function SessionProvider({ children }: { children: ReactNode }) {
  const [session, set] = useState<Session | null>(null)
  const [protectedSession, protect] = useState(false)
  function start(s: Session, lock: boolean) {
    protect(lock)
    set(s)
  }
  function logout() {
    set(null)
    void Promise.all([
      SecureStore.deleteItemAsync(key),
      SecureStore.deleteItemAsync(key + '.enabled'),
    ]).catch(() => Alert.alert('Unable to clear the secure store.'))
    if (session)
      void disablePush(session.token)
        .catch(() =>
          Alert.alert(
            'Signed out',
            'Could not unregister this device. Turn off notifications in device settings.',
          ),
        )
        // Last, because unregistering still needs the session. An expired one is already over.
        .then(() => signOut(session.token))
        .catch(() => undefined)
  }
  useEffect(() => {
    if (!session) return
    const validate = () => {
      if (session.expires <= Date.now()) logout()
    }
    const timer = setTimeout(validate, Math.max(0, session.expires - Date.now()))
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'background' && protectedSession) set(null)
      if (state === 'active') validate()
    })
    return () => {
      clearTimeout(timer)
      sub.remove()
    }
  }, [session, protectedSession])
  return <Auth.Provider value={{ session, start, logout }}>{children}</Auth.Provider>
}
export function LoginScreen() {
  const { start } = useAuth()
  const [user, setUser] = useState(''),
    [password, setPassword] = useState(''),
    [code, setCode] = useState('')
  const [supported, support] = useState(false),
    [remember, setRemember] = useState(false),
    [saved, hasSaved] = useState(false)
  const [busy, loading] = useState(false),
    [error, report] = useState(''),
    [links, offer] = useState<{ label: string; url: string }[]>([])
  useEffect(() => {
    // Without an answer there are simply no extra buttons. Signing in still works.
    signUpOffer()
      .then(({ open, url, reset }) =>
        offer([
          ...(reset ? [{ label: 'Forgot your password?', url: reset }] : []),
          ...(open ? [{ label: 'Create your account', url }] : []),
        ]),
      )
      .catch(() => offer([]))
  }, [])
  useEffect(() => {
    void Promise.all([
      Local.hasHardwareAsync(),
      Local.isEnrolledAsync(),
      SecureStore.getItemAsync(key + '.enabled'),
    ])
      .then(([hardware, enrolled, flag]) => {
        support(hardware && enrolled)
        hasSaved(Boolean(flag))
      })
      .catch(() => report('Biometrics unavailable. Sign in with your password.'))
  }, [])
  async function enter(input?: Login) {
    loading(true)
    report('')
    try {
      if (!input) {
        const auth = await Local.authenticateAsync({
          promptMessage: 'Unlock Guestfrom',
          disableDeviceFallback: true,
          biometricsSecurityLevel: 'strong',
        })
        if (!auth.success) throw Error('Unlock cancelled. Try again or use your password.')
        const stored: unknown = JSON.parse((await SecureStore.getItemAsync(key)) ?? 'null')
        const previous = mobileSession.safeParse(stored)
        if (
          !previous.success ||
          previous.data.expires <= Date.now() ||
          typeof stored !== 'object' ||
          !stored ||
          !('origin' in stored) ||
          stored.origin !== origin
        ) {
          hasSaved(false)
          await SecureStore.deleteItemAsync(key)
          await SecureStore.deleteItemAsync(key + '.enabled')
          throw Error('Sign in again to renew your session.')
        }
        start(previous.data, true)
        return
      }
      const session = await signIn(input)
      if (remember) {
        await SecureStore.setItemAsync(key, JSON.stringify({ ...session, origin }), {
          keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
        })
        await SecureStore.setItemAsync(key + '.enabled', '1')
      } else {
        await SecureStore.deleteItemAsync(key)
        await SecureStore.deleteItemAsync(key + '.enabled')
      }
      start(session, remember)
    } catch (e) {
      report(errorText(e))
    } finally {
      loading(false)
    }
  }
  return (
    <KeyboardAvoidingView
      className="flex-1 bg-canvas"
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView
        contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', padding: 26, gap: 14 }}
        keyboardShouldPersistTaps="handled"
      >
        <View className="flex-row items-center gap-2 mb-5">
          <Image source={icon} style={{ width: 48, height: 48, borderRadius: 12 }} />
          <Text className="text-2xl font-semibold text-ink">Guestfrom</Text>
        </View>
        <Text accessibilityRole="header" className="text-4xl font-semibold text-ink tracking-tight">
          Welcome back
        </Text>
        <Text className="text-base text-muted mb-2">Sign in to manage your stays.</Text>
        {supported && saved && (
          <Button
            icon="unlock"
            label="Unlock with biometrics"
            quiet
            disabled={busy}
            onPress={() => void enter()}
          />
        )}
        <TextInput
          accessibilityLabel="Email or user name"
          placeholder="Email or user name"
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="username"
          value={user}
          onChangeText={setUser}
          style={fieldStyle}
        />
        <TextInput
          accessibilityLabel="Password"
          placeholder="Password"
          secureTextEntry
          autoComplete="current-password"
          value={password}
          onChangeText={setPassword}
          style={fieldStyle}
        />
        <TextInput
          accessibilityLabel="Authenticator code"
          placeholder="6-digit authenticator code"
          keyboardType="number-pad"
          value={code}
          onChangeText={setCode}
          maxLength={6}
          style={fieldStyle}
        />
        {supported && (
          <View className="flex-row items-center justify-between">
            <Text className="text-ink text-base">Use biometric unlock</Text>
            <Switch
              accessibilityLabel="Use biometric unlock"
              value={remember}
              onValueChange={setRemember}
            />
          </View>
        )}
        {error && (
          <Text accessibilityRole="alert" className="text-clay">
            {error}
          </Text>
        )}
        <Button
          label={busy ? 'Signing in…' : 'Sign in'}
          disabled={busy || !user.trim() || !password || !/^\d{6}$/.test(code)}
          onPress={() => void enter({ user: user.trim(), password, code })}
        />
        {links.map(({ label, url }) => (
          <Button
            key={label}
            quiet
            label={label}
            onPress={() =>
              void Linking.openURL(url).catch(() => report('Open ' + url + ' in your browser.'))
            }
          />
        ))}
      </ScrollView>
    </KeyboardAvoidingView>
  )
}
