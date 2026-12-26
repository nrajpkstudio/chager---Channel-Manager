import { type ReactNode } from 'react'
import { Pressable, StyleSheet, Text, View, type TextStyle } from 'react-native'
import Feather from '@expo/vector-icons/Feather'
// NativeWind 4 does not translate CSS font-variant-numeric to the native text prop.
export const tabular: TextStyle = { fontVariant: ['tabular-nums'] }
export const hair = { borderWidth: StyleSheet.hairlineWidth, borderColor: '#CBD6D3' }
export const dateLabel = (
  day: string,
  options: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' },
) => new Date(day).toLocaleDateString('en-US', { timeZone: 'UTC', ...options })
export const timeLabel = (stamp: string) =>
  new Date(stamp).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
export const shift = (day: string, count: number) =>
  new Date(Date.parse(day) + count * 86400000).toISOString().slice(0, 10)
export function Card({ children }: { children: ReactNode }) {
  return (
    <View className="rounded-2xl bg-white p-4 gap-2" style={hair}>
      {children}
    </View>
  )
}
export function Heading({
  title,
  kicker,
  action,
}: {
  title: string
  kicker: string
  action?: ReactNode
}) {
  return (
    <View className="flex-row items-center justify-between px-5 pt-5 pb-4">
      <View className="flex-1 gap-1">
        <Text className="uppercase tracking-widest text-xs font-semibold text-teal">{kicker}</Text>
        <Text accessibilityRole="header" className="text-4xl font-semibold text-ink tracking-tight">
          {title}
        </Text>
      </View>
      {action}
    </View>
  )
}
export function Section({ children }: { children: ReactNode }) {
  return (
    <Text
      style={tabular}
      accessibilityRole="header"
      className="text-lg font-semibold text-ink mt-3 mb-1"
    >
      {children}
    </Text>
  )
}
export function Button({
  label,
  onPress,
  disabled,
  quiet = false,
  icon,
}: {
  label: string
  onPress: () => void
  disabled?: boolean
  quiet?: boolean
  icon?: React.ComponentProps<typeof Feather>['name']
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      className={
        quiet
          ? 'bg-mist rounded-xl items-center justify-center px-4 flex-row gap-2 active:opacity-75'
          : 'bg-teal rounded-xl items-center justify-center px-4 flex-row gap-2 active:opacity-75'
      }
      // NativeWind drops a style function when className is set, so this has to be a plain object.
      style={{ minHeight: 46, ...(disabled && { opacity: 0.48 }) }}
    >
      {icon && <Feather size={17} color={quiet ? '#12675D' : 'white'} name={icon} />}
      <Text className={quiet ? 'text-teal font-semibold' : 'text-white font-semibold'}>{label}</Text>
    </Pressable>
  )
}
export function Pill({ name }: { name: string }) {
  const air = name === 'Airbnb',
    booking = name === 'Booking.com'
  return (
    <View
      className="px-2 py-1 rounded-lg self-start"
      style={{ backgroundColor: air ? '#FFF0F1' : booking ? '#EDF3FD' : '#EBF4EF' }}
    >
      <Text
        className="text-xs font-medium"
        style={{ color: air ? '#A54252' : booking ? '#335E97' : '#35675B' }}
      >
        {name}
      </Text>
    </View>
  )
}
export const fieldStyle = {
  ...hair,
  borderRadius: 12,
  backgroundColor: '#FFFFFF',
  paddingHorizontal: 14,
  paddingVertical: 12,
  fontSize: 16,
  color: '#192B2A',
  minHeight: 48,
}
