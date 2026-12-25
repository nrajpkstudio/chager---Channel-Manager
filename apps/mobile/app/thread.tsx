import { useState } from 'react'
import {
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { router, useLocalSearchParams } from 'expo-router'
import { useWorkspace } from '../src/workspace'
import { tabular, Button, Card, Pill, dateLabel, fieldStyle, timeLabel } from '../src/ui'
const templates = [
  ['Arrival', 'Thanks for sharing your arrival time. We look forward to welcoming you!'],
  ['Checking', 'Let me check with the team and get back to you shortly.'],
  ['Departure', 'Thank you for staying with us. Have a safe journey home!'],
]
export default function Thread() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const { data, busy, can, save } = useWorkspace()
  const [body, write] = useState('')
  const stay = data.bookings.find((b) => b.id === id)
  const unit = data.units.find((u) => u.id === stay?.unit)
  const messages = data.messages.filter((m) => m.booking === id).reverse()
  const back = (
    <Button
      quiet
      label="Inbox"
      icon="chevron-left"
      onPress={() => (router.canGoBack() ? router.back() : router.replace('/inbox'))}
    />
  )
  if (!stay)
    return (
      <SafeAreaView>
        {back}
        <Text>Reservation unavailable</Text>
      </SafeAreaView>
    )
  return (
    <SafeAreaView className="flex-1 bg-canvas">
      <KeyboardAvoidingView
        className="flex-1 px-4"
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <View className="flex-row gap-3 items-center py-3">
          {back}
          <Text numberOfLines={1} className="text-xl font-semibold text-ink flex-1">
            {stay.guest}
          </Text>
        </View>
        <Card>
          <View className="flex-row justify-between items-center gap-2">
            <Text style={tabular} className="flex-1 text-ink font-medium">
              {unit?.property} · Room {unit?.number}
            </Text>
            <Pill name={stay.channel} />
          </View>
          <Text style={tabular} className="text-muted">
            {dateLabel(stay.start)} – {dateLabel(stay.end)} · {stay.currency} {stay.amount.toFixed(2)} ·{' '}
            {stay.status}
          </Text>
        </Card>
        <FlatList
          inverted
          className="flex-1"
          data={messages}
          keyExtractor={(m, i) => m.sent + ':' + (messages.length - i)}
          contentContainerStyle={{ gap: 12, paddingVertical: 18 }}
          renderItem={({ item: m }) => {
            const host = m.sender === 'host'
            return (
              <View
                style={{ alignSelf: host ? 'flex-end' : 'flex-start', maxWidth: '88%' }}
                className={host ? 'bg-mist rounded-2xl p-4 gap-2' : 'bg-white rounded-2xl p-4 gap-2'}
              >
                <Text selectable className="text-base text-ink leading-6">
                  {m.body}
                </Text>
                {m.attachment && (
                  <Text selectable className="text-teal">
                    {m.attachment}
                  </Text>
                )}
                <Text
                  style={tabular}
                  className={m.status === 'failed' ? 'text-xs text-clay' : 'text-xs text-muted'}
                >
                  {timeLabel(m.sent)}
                  {host ? ' · ' + m.status : ''}
                </Text>
              </View>
            )
          }}
        />
        {can('reply') && (
          <View className="pb-2 gap-2">
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={{ gap: 8 }}
            >
              {templates.map(([name, reply]) => (
                <Pressable
                  key={name}
                  accessibilityRole="button"
                  className="rounded-full bg-mist justify-center px-4"
                  style={{ minHeight: 44 }}
                  onPress={() => write(reply)}
                >
                  <Text className="text-teal font-medium">{name}</Text>
                </Pressable>
              ))}
            </ScrollView>
            <View className="flex-row gap-2 items-end">
              <TextInput
                multiline
                maxLength={3000}
                editable={!busy}
                accessibilityLabel="Reply"
                placeholder="Write a reply…"
                value={body}
                onChangeText={write}
                style={[fieldStyle, { flex: 1, maxHeight: 120 }]}
              />
              <Button
                icon="send"
                label="Send"
                disabled={busy || !body.trim()}
                onPress={async () => {
                  if (await save({ action: 'reply', id, body: body.trim() })) write('')
                }}
              />
            </View>
          </View>
        )}
      </KeyboardAvoidingView>
    </SafeAreaView>
  )
}
