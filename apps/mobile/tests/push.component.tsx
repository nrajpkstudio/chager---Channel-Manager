import { enablePush, disablePush } from '../src/push'
import * as Notifications from 'expo-notifications'
import * as SecureStore from 'expo-secure-store'
import { register } from '../src/client'

jest.mock('expo', () => ({ isRunningInExpoGo: () => false }))
jest.mock('expo-constants', () => ({ easConfig: { projectId: 'project' } }))
jest.mock('expo-device', () => ({ isDevice: true }))
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(),
  setItemAsync: jest.fn(),
  deleteItemAsync: jest.fn(),
}))
jest.mock('../src/client', () => ({ register: jest.fn() }))
jest.mock('expo-notifications', () => ({
  getPermissionsAsync: async () => ({ granted: false }),
  requestPermissionsAsync: jest.fn(async () => ({ granted: true })),
  getExpoPushTokenAsync: jest.fn(async () => ({ data: 'ExpoPushToken[device]' })),
}))
it('requests permission, registers the EAS token and removes it on sign out', async () => {
  await enablePush('session')
  expect(Notifications.requestPermissionsAsync).toHaveBeenCalled()
  expect(Notifications.getExpoPushTokenAsync).toHaveBeenCalledWith({ projectId: 'project' })
  expect(register).toHaveBeenCalledWith('session', { platform: 'ios', token: 'ExpoPushToken[device]' })
  jest.mocked(SecureStore.getItemAsync).mockResolvedValue('ExpoPushToken[device]')
  await disablePush('session')
  expect(register).toHaveBeenCalledWith('session', {
    platform: 'ios',
    token: 'ExpoPushToken[device]',
    remove: true,
  })
})
