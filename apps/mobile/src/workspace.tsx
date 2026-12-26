import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { ActivityIndicator, Alert, AppState, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { canChange, type Workspace, type Change } from '@guestfrom/shared'
import { loadWorkspace, update, errorText, Unauthorized } from './client'
import { useAuth } from './session'
import { Button } from './ui'
type State = {
  data: Workspace
  refresh: () => Promise<void>
  refreshing: boolean
  busy: boolean
  offline: string
  save: (change: Change) => Promise<boolean>
  can: (action: Change['action']) => boolean
}
const Store = createContext<State | null>(null)
export function useWorkspace() {
  const state = useContext(Store)
  if (!state) throw Error('Workspace unavailable')
  return state
}
export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const { session, logout } = useAuth()
  const token = session?.token
  const [data, set] = useState<Workspace>(),
    [offline, report] = useState(''),
    [refreshing, spin] = useState(false),
    [busy, saving] = useState(false)
  const generation = useRef(0),
    writing = useRef(false)
  const load = useCallback(async () => {
    if (!token) return
    const id = ++generation.current
    try {
      const snapshot = await loadWorkspace(token)
      if (id === generation.current) {
        set(snapshot)
        report('')
      }
    } catch (e) {
      if (id !== generation.current) return
      if (e instanceof Unauthorized) logout()
      else report(errorText(e))
    }
  }, [token, logout])
  useEffect(() => {
    void load()
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void load()
    })
    const timer = setInterval(() => {
      if (AppState.currentState === 'active' && !writing.current) void load()
    }, 15000)
    return () => {
      generation.current++
      sub.remove()
      clearInterval(timer)
    }
  }, [load])
  async function refresh() {
    spin(true)
    await load()
    spin(false)
  }
  async function save(change: Change) {
    if (!token || writing.current) return false
    writing.current = true
    saving(true)
    try {
      await update(token, change)
      await load()
      return true
    } catch (e) {
      if (e instanceof Unauthorized) logout()
      else Alert.alert('Unable to save', errorText(e))
      return false
    } finally {
      writing.current = false
      saving(false)
    }
  }
  if (!token) return children
  if (!data)
    return (
      <SafeAreaView className="flex-1 bg-canvas">
        <View className="flex-1 justify-center px-6 gap-4">
          {offline ? (
            <>
              <Text className="text-clay">{offline}</Text>
              <Button label="Retry" onPress={refresh} />
              <Button quiet label="Sign out" onPress={logout} />
            </>
          ) : (
            <ActivityIndicator color="#12675D" />
          )}
        </View>
      </SafeAreaView>
    )
  return (
    <Store.Provider
      value={{
        data,
        offline,
        refresh,
        refreshing,
        save,
        busy,
        can: (action) => canChange(data.role, action),
      }}
    >
      {children}
    </Store.Provider>
  )
}
