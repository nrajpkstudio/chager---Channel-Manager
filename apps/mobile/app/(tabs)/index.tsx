import { FlatList, Pressable, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { housekeeping, type Unit, type Stay } from '@guestfrom/shared'
import { useAuth } from '../../src/session'
import { useWorkspace } from '../../src/workspace'
import { tabular, Button, Card, Heading, Pill, Section, dateLabel } from '../../src/ui'
import { Health } from '../../src/health'
import { PolicyLinks } from '../../src/policy'

function Agenda({ title, stays }: { title: string; stays: Stay[] }) {
  const { data } = useWorkspace()
  return (
    <>
      <Section>
        {title} · {stays.length}
      </Section>
      <Card>
        {stays.length === 0 && <Text className="text-muted">None scheduled today</Text>}
        {stays.map((stay, i) => {
          const unit = data.units.find((u) => u.id === stay.unit)
          return (
            <View
              key={stay.id}
              className="flex-row items-center gap-3 py-2"
              style={i ? { borderTopColor: '#ECF0EF', borderTopWidth: 1, paddingTop: 14 } : undefined}
            >
              <View className="flex-1 gap-1">
                <Text className="text-base font-semibold text-ink">{stay.guest}</Text>
                <Text style={tabular} className="text-muted">
                  {unit ? unit.property + ' · Room ' + unit.number : 'Overbooked · No room'}
                  {stay.status === 'hold' ? ' · Hold' : ''}
                </Text>
              </View>
              <Pill name={stay.channel} />
            </View>
          )
        })}
      </Card>
    </>
  )
}
export function Turnover({ unit }: { unit: Unit }) {
  const { busy, save, can } = useWorkspace()
  return (
    <Card>
      <View className="flex-row items-center justify-between">
        <Text style={tabular} className="text-base text-ink font-semibold">
          {unit.property} · {unit.number}
        </Text>
        <Text className="text-xs text-muted">{unit.room}</Text>
      </View>
      <View className="flex-row rounded-xl bg-canvas p-1">
        {housekeeping.options.map((value) => {
          const active = value === unit.clean,
            label = value[0].toUpperCase() + value.slice(1)
          return (
            <Pressable
              key={value}
              accessibilityRole="button"
              accessibilityLabel={label + ' room ' + unit.number}
              accessibilityState={{ selected: active }}
              disabled={busy || active || !can('clean')}
              onPress={() => void save({ action: 'clean', id: unit.id, value })}
              className="flex-1 items-center justify-center rounded-lg"
              style={{
                minHeight: 44,
                backgroundColor: active
                  ? value === 'dirty'
                    ? '#FEEBE5'
                    : value === 'clean'
                      ? '#DFF0EB'
                      : '#F7EEDB'
                  : 'transparent',
              }}
            >
              <Text
                className="font-medium"
                style={{
                  color: active
                    ? value === 'dirty'
                      ? '#993D28'
                      : value === 'clean'
                        ? '#12675D'
                        : '#805615'
                    : '#60716F',
                }}
              >
                {label}
              </Text>
            </Pressable>
          )
        })}
      </View>
    </Card>
  )
}
export default function Today() {
  const { data, refresh, refreshing, save, can, busy } = useWorkspace()
  const rooms = data.role === 'housekeeping'
  const { logout } = useAuth()
  const today = data.org.today,
    stays = data.bookings.filter((b) => b.status !== 'blocked')
  const arrivals = stays.filter((b) => b.start === today),
    departures = stays.filter((b) => b.end === today)
  const priority = new Set([...departures, ...arrivals].map((s) => s.unit))
  const units = [...data.units].sort((a, b) => Number(priority.has(b.id)) - Number(priority.has(a.id)))
  return (
    <SafeAreaView edges={['top']} className="flex-1 bg-canvas">
      <FlatList
        data={units}
        keyExtractor={(u) => u.id}
        refreshing={refreshing}
        onRefresh={refresh}
        contentContainerStyle={{ paddingBottom: 24 }}
        ListHeaderComponent={
          <>
            <Heading
              title="Today"
              kicker={data.org.name}
              action={<Button label="Sign out" quiet onPress={logout} />}
            />
            <View className="px-5 gap-2 mb-3">
              <Text className="text-base text-muted mb-2">
                {dateLabel(today, { weekday: 'long', month: 'long', day: 'numeric' })}
              </Text>
              {!rooms && (
                <>
                  <Health />
                  {data.alerts.map((alert) => (
                    <Card key={alert.id}>
                      <Text
                        accessibilityRole={alert.severity === 'high' ? 'alert' : undefined}
                        className={alert.severity === 'high' ? 'text-clay' : 'text-ink'}
                      >
                        {alert.message}
                      </Text>
                      {can('alert_ack') && (
                        <Button
                          quiet
                          label="Dismiss"
                          disabled={busy}
                          onPress={() => void save({ action: 'alert_ack', id: alert.id })}
                        />
                      )}
                    </Card>
                  ))}
                  <Agenda title="Check-ins" stays={arrivals} />
                  <Agenda title="Check-outs" stays={departures} />
                </>
              )}
              <Section>Housekeeping · {units.length}</Section>
            </View>
          </>
        }
        ListEmptyComponent={<Text className="text-muted px-5">No active rooms</Text>}
        ListFooterComponent={<PolicyLinks />}
        renderItem={({ item }) => (
          <View className="px-5 mb-3">
            <Turnover unit={item} />
          </View>
        )}
      />
    </SafeAreaView>
  )
}
