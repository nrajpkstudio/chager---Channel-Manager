import Constants from 'expo-constants'
import { isRunningInExpoGo } from 'expo'
import * as Device from 'expo-device'
import { Platform } from 'react-native'
import * as SecureStore from 'expo-secure-store'
import { register } from './client'
const key = 'guestfrom.expoPush'
export async function enablePush(token: string) {
  const platform = Platform.OS
  if (!Device.isDevice || isRunningInExpoGo() || (platform !== 'ios' && platform !== 'android'))
    throw Error('Use a development or release build on a physical phone for push notifications.')
  const projectId = Constants.easConfig?.projectId ?? Constants.expoConfig?.extra?.eas?.projectId
  if (typeof projectId !== 'string' || !projectId)
    throw Error('Link the app to an EAS project to enable notifications.')
  const notifications = await import('expo-notifications')
  if (platform === 'android')
    await notifications.setNotificationChannelAsync('default', {
      name: 'Guest messages',
      importance: notifications.AndroidImportance.HIGH,
    })
  const current = await notifications.getPermissionsAsync()
  if (!current.granted && !(await notifications.requestPermissionsAsync()).granted)
    throw Error('Allow notifications in device settings to receive alerts.')
  const push = (await notifications.getExpoPushTokenAsync({ projectId })).data
  const previous = await SecureStore.getItemAsync(key)
  if (previous && previous !== push) await register(token, { token: previous, platform, remove: true })
  await register(token, { token: push, platform })
  await SecureStore.setItemAsync(key, push)
}
export async function disablePush(token: string) {
  const push = await SecureStore.getItemAsync(key)
  if (push) {
    await register(token, {
      token: push,
      platform: Platform.OS === 'ios' ? 'ios' : 'android',
      remove: true,
    })
    await SecureStore.deleteItemAsync(key)
  }
}
