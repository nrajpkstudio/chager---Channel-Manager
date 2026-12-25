import { useMemo, useState } from 'react'
import { FlatList, Pressable, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { router } from 'expo-router'
import type { Message } from '@guestfrom/shared'
import { useWorkspace } from '../../src/workspace'
import { useAuth } from '../../src/session'
import { tabular, Button, Card, Heading, Pill, timeLabel } from '../../src/ui'
import { enablePush } from '../../src/push'
import { errorText } from '../../src/client'
export default function Inbox() {
  const { session } = useAuth()
  const { data, refresh, refreshing, save, can, offline } = useWorkspace()
  const [push, setPush] = useState(''),
    [asking, request] = useState(false),
    [unreadOnly, filter] = useState(false)
  async function subscribe() {
    if (!session) return
    request(true)
    try {
      await enablePush(session.token)
      setPush('Device registered for notifications.')
    } catch (e) {
      setPush(errorText(e))
    } finally {
      request(false)
    }
  }
  const threads = useMemo(() => {
    const latest = new Map<string, Message>()
    const unread = new Set<string>()
    for (const message of data.messages) {
      latest.set(message.booking, message)
      if (message.status === 'unread') unread.add(message.booking)
    }
    return data.bookings
      .flatMap((stay) => {
        const last = latest.get(stay.id)
        return last && (!unreadOnly || unread.has(stay.id))
          ? [{ stay, last, unread: unread.has(stay.id) }]
          : []
      })
      .sort((a, b) => b.last.sent.localeCompare(a.last.sent))
  }, [data, unreadOnly])
  return (
    <SafeAreaView edges={['top']} className="flex-1 bg-canvas">
      <Heading
        title="Inbox"
        kicker="Guest messages"
        action={<Button quiet icon="bell" label="Alerts" disabled={asking} onPress={subscribe} />}
      />
      {push && (
        <Text accessibilityLiveRegion="polite" className="text-muted px-5 pb-3">
          {push}
        </Text>
      )}
      {offline && <Text className="text-clay px-5">Offline · Showing last update</Text>}
      <View className="flex-row px-5 gap-2 mb-4">
        <Button label="All threads" quiet={unreadOnly} onPress={() => filter(false)} />
        <Button label="Unread" quiet={!unreadOnly} onPress={() => filter(true)} />
      </View>
      <FlatList
        data={threads}
        keyExtractor={(item) => item.stay.id}
        refreshing={refreshing}
        onRefresh={refresh}
        contentContainerStyle={{ paddingHorizontal: 20, gap: 12, paddingBottom: 24 }}
        ListEmptyComponent={
          <Text className="text-muted">No {unreadOnly ? 'unread ' : ''}messages.</Text>
        }
        renderItem={({ item: { stay, last, unread } }) => (
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              if (unread && can('read')) void save({ action: 'read', id: stay.id })
              router.push({ pathname: '/thread', params: { id: stay.id } })
            }}
          >
            <Card>
              <View className="flex-row items-center gap-2">
                {unread && <View accessibilityLabel="Unread" className="w-2 h-2 rounded-full bg-teal" />}
                <Text className="flex-1 text-base font-semibold text-ink">{stay.guest}</Text>
                <Text style={tabular} className="text-muted text-xs">
                  {timeLabel(last.sent)}
                </Text>
              </View>
              <Text numberOfLines={2} className={unread ? 'text-ink font-medium' : 'text-muted'}>
                {last.sender === 'host' ? 'You · ' : ''}
                {last.body}
              </Text>
              <Pill name={stay.channel} />
            </Card>
          </Pressable>
        )}
      />
    </SafeAreaView>
  )
}
