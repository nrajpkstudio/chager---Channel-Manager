import { useState } from 'react'
import { RefreshControl, ScrollView, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useWorkspace } from '../../src/workspace'
import { tabular, Button, Card, Heading, Pill, Section, timeLabel } from '../../src/ui'
import { Health } from '../../src/health'
export default function Channels() {
  const { data, refresh, refreshing, save, can, busy } = useWorkspace()
  const [queued, notice] = useState(false)
  return (
    <SafeAreaView edges={['top']} className="flex-1 bg-canvas">
      <Heading title="Channels" kicker="Distribution" />
      <ScrollView
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
        contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: 30, gap: 12 }}
      >
        <Health />
        {data.channels.map((channel) => {
          const last = data.logs.find((l) => l.channel === channel.id)
          return (
            <Card key={channel.id}>
              <View className="flex-row justify-between items-center">
                <Pill name={channel.name} />
                <Text
                  className={
                    channel.status === 'active' ? 'text-teal capitalize' : 'text-clay capitalize'
                  }
                >
                  {channel.status}
                </Text>
              </View>
              <Text style={tabular} className="text-ink text-base">
                {channel.rooms} room types · {channel.provider === 'mock' ? 'Sample channel' : 'Channex'}
              </Text>
              {last && (
                <Text style={tabular} className="text-muted">
                  Last request {timeLabel(last.stamp)} · HTTP {last.code ?? '—'}
                </Text>
              )}
            </Card>
          )
        })}
        {!data.channels.length && (
          <Text className="text-muted">Connect a channel in the web workspace.</Text>
        )}
        {can('sync') && (
          <Button
            icon="refresh-cw"
            label="Resync all channels"
            disabled={busy || !data.channels.length}
            onPress={async () => notice(await save({ action: 'sync' }))}
          />
        )}
        {queued && (
          <Text accessibilityLiveRegion="polite" className="text-teal">
            Resync requested for all room types.
          </Text>
        )}
        <Section>Recent activity</Section>
        {!data.logs.length && <Text className="text-muted">No sync events yet.</Text>}
        {data.logs.map((log, index) => (
          <View key={index} className="flex-row items-center justify-between gap-2 py-2">
            <View className="flex-1">
              <Text className="text-ink font-medium">
                {data.channels.find((c) => c.id === log.channel)?.name ?? 'Workspace'} ·{' '}
                {log.direction.replace(/_/g, ' ')}
              </Text>
              <Text style={tabular} className="text-muted text-xs">
                {new Date(log.stamp).toLocaleString()} {log.ms !== null ? ' · ' + log.ms + ' ms' : ''}
              </Text>
            </View>
            <Text
              style={tabular}
              className={log.code !== null && log.code < 400 ? 'text-teal' : 'text-clay'}
            >
              {log.code ?? 'No response'}
            </Text>
          </View>
        ))}
      </ScrollView>
    </SafeAreaView>
  )
}
