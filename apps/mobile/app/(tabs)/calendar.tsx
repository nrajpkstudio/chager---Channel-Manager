import { useMemo, useRef, useState } from 'react'
import { Animated, FlatList, Pressable, ScrollView, Text, View } from 'react-native'
import BottomSheet, {
  BottomSheetBackdrop,
  BottomSheetScrollView,
  BottomSheetTextInput,
} from '@gorhom/bottom-sheet'
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context'
import type { Rate, Stay, Unit } from '@guestfrom/shared'
import { useWorkspace } from '../../src/workspace'
import { tabular, Button, Heading, dateLabel, fieldStyle, hair, shift } from '../../src/ui'

type Selection = { unit: Unit; day: string; stay?: Stay; rate?: Rate }
const width = 84,
  labelWidth = 116,
  span = 14
export function Editor({ selection, close }: { selection: Selection; close: () => void }) {
  const { unit, day, rate, stay } = selection
  const { save, can, busy, data } = useWorkspace()
  const [price, setPrice] = useState(String(rate?.price ?? unit.price ?? '')),
    [min, setMin] = useState(String(rate?.min ?? 1))
  const range = { unit: unit.id, start: day, end: shift(day, 1) }
  const valid =
    /^\d+([.,]\d{1,2})?$/.test(price) &&
    Number(price.replace(',', '.')) <= 10000000 &&
    /^\d+$/.test(min) &&
    Number(min) >= 1 &&
    Number(min) <= 365
  const editRate = async (amount: number, nights: number) => {
    if (
      await save({
        action: 'rate',
        ...range,
        price: amount,
        min: nights,
        cta: rate?.cta ?? false,
        ctd: rate?.ctd ?? false,
        stop: rate?.stop ?? false,
      })
    )
      close()
  }
  const inset = useSafeAreaInsets()
  return (
    <BottomSheet
      enablePanDownToClose
      onClose={close}
      keyboardBehavior="interactive"
      android_keyboardInputMode="adjustResize"
      backdropComponent={(props) => (
        <BottomSheetBackdrop {...props} appearsOnIndex={0} disappearsOnIndex={-1} />
      )}
    >
      <BottomSheetScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: 22, paddingBottom: 24 + inset.bottom, gap: 14 }}
      >
        <Text className="text-xl font-semibold text-ink">
          {unit.property} · {unit.number}
        </Text>
        <Text className="text-muted">
          {dateLabel(day, { weekday: 'long', month: 'long', day: 'numeric' })} ·{' '}
          {stay ? (stay.status === 'blocked' ? 'Blocked' : stay.guest) : 'Vacant'}
        </Text>
        {can('block') && (!stay || (stay.status === 'blocked' && stay.channel === 'Direct')) && (
          <Button
            quiet
            disabled={busy}
            icon={stay ? 'unlock' : 'lock'}
            label={stay ? 'Unblock this night' : 'Block this night'}
            onPress={async () => {
              if (
                await save(
                  stay ? { action: 'unblock', id: stay.id, day } : { action: 'block', ...range },
                )
              )
                close()
            }}
          />
        )}
        <Text className="font-semibold text-base text-ink">Rates · All {unit.room} rooms</Text>
        <View className="flex-row gap-3">
          <View className="flex-1 gap-2">
            <Text className="text-muted">Nightly · {data.org.default_currency}</Text>
            <BottomSheetTextInput
              accessibilityLabel="Nightly rate"
              keyboardType="decimal-pad"
              selectTextOnFocus
              editable={can('rate')}
              value={price}
              onChangeText={setPrice}
              style={[fieldStyle, tabular]}
            />
          </View>
          <View className="flex-1 gap-2">
            <Text className="text-muted">Minimum stay</Text>
            <BottomSheetTextInput
              accessibilityLabel="Minimum stay"
              keyboardType="number-pad"
              selectTextOnFocus
              editable={can('rate')}
              value={min}
              onChangeText={setMin}
              style={[fieldStyle, tabular]}
            />
          </View>
        </View>
        {can('rate') && (
          <>
            <View className="flex-row justify-between gap-2">
              {([-10, 10, 0] as const).map((delta) => {
                const amount = Number(price.replace(',', '.')) + delta,
                  nights = Number(min) + (delta === 0 ? 1 : 0)
                const disabled = busy || !valid || amount < 0 || amount > 10000000 || nights > 365
                return (
                  <Pressable
                    accessibilityRole="button"
                    key={delta}
                    className="flex-1 items-center justify-center rounded-xl bg-mist"
                    style={{ minHeight: 44, opacity: disabled ? 0.4 : 1 }}
                    disabled={disabled}
                    onPress={() => void editRate(Math.round(amount * 100) / 100, nights)}
                  >
                    <Text className="font-medium text-teal">
                      {delta === 0 ? 'Min +1' : delta > 0 ? 'Rate +10' : 'Rate −10'}
                    </Text>
                  </Pressable>
                )
              })}
            </View>
            <Text className="text-xs text-muted">Quick adjustments save immediately.</Text>
            <Button
              label="Save rate and stay"
              disabled={!valid || busy}
              onPress={() => void editRate(Number(price.replace(',', '.')), Number(min))}
            />
          </>
        )}
        <Button quiet label="Close" onPress={close} />
      </BottomSheetScrollView>
    </BottomSheet>
  )
}
export default function Calendar() {
  const { data, offline } = useWorkspace()
  const [offset, move] = useState(0),
    [selection, select] = useState<Selection>()
  const strip = useRef<ScrollView>(null)
  const x = useRef(new Animated.Value(0)).current
  const scroll = useMemo(
    () => Animated.event([{ nativeEvent: { contentOffset: { x } } }], { useNativeDriver: true }),
    [x],
  )
  const pinned = { transform: [{ translateX: x }] }
  const first = shift(data.org.today, offset)
  const days = useMemo(() => Array.from({ length: span }, (_, i) => shift(first, i)), [first])
  const { rates, stays } = useMemo(() => {
    const rates = new Map(data.rates.map((rate) => [rate.plan + rate.day, rate]))
    const stays = new Map<string, Stay>()
    for (const stay of data.bookings)
      for (const day of days) if (stay.start <= day && day < stay.end) stays.set(stay.unit + day, stay)
    return { rates, stays }
  }, [data, days])
  function page(value: number) {
    strip.current?.scrollTo({ x: 0, animated: false })
    move(value)
  }
  return (
    <SafeAreaView edges={['top']} className="flex-1 bg-canvas">
      <Heading
        title="Calendar"
        kicker={'Nightly rates · ' + data.org.default_currency}
        action={<Button quiet label="Today" onPress={() => page(0)} />}
      />
      <View className="flex-row items-center justify-between px-4 mb-4">
        <Button label="‹" quiet disabled={offset <= -168} onPress={() => page(offset - span)} />
        <Text style={tabular} className="text-ink font-semibold">
          {dateLabel(first)} –{' '}
          {dateLabel(days[span - 1], { month: 'short', day: 'numeric', year: 'numeric' })}
        </Text>
        <Button label="›" quiet disabled={offset >= 532} onPress={() => page(offset + span)} />
      </View>
      {offline && <Text className="text-clay px-5 mb-3">Offline · Showing last update</Text>}
      <Animated.ScrollView
        ref={strip}
        horizontal
        onScroll={scroll}
        scrollEventThrottle={16}
        bounces={false}
        contentContainerStyle={{ width: labelWidth + span * width }}
      >
        <View style={{ flex: 1 }}>
          <View className="flex-row pb-2">
            <Animated.View
              style={[
                {
                  width: labelWidth,
                  zIndex: 2,
                  backgroundColor: '#FAFAFA',
                  justifyContent: 'center',
                  paddingLeft: 16,
                },
                pinned,
              ]}
            >
              <Text className="text-muted">Room</Text>
            </Animated.View>
            {days.map((day) => (
              <View key={day} style={{ width }} className="items-center">
                <Text className="text-muted text-xs">{dateLabel(day, { weekday: 'short' })}</Text>
                <Text
                  className={
                    day === data.org.today
                      ? 'text-teal text-lg font-bold'
                      : 'text-ink text-lg font-medium'
                  }
                >
                  {day.slice(-2)}
                </Text>
              </View>
            ))}
          </View>
          <FlatList
            data={data.units}
            keyExtractor={(u) => u.id}
            nestedScrollEnabled
            ListEmptyComponent={<Text className="text-muted px-5">No active rooms</Text>}
            renderItem={({ item: unit }) => (
              <View className="flex-row" style={{ minHeight: 78 }}>
                <Animated.View
                  style={[
                    {
                      width: labelWidth,
                      zIndex: 2,
                      backgroundColor: '#FAFAFA',
                      paddingLeft: 14,
                      justifyContent: 'center',
                    },
                    pinned,
                  ]}
                >
                  <Text style={tabular} className="text-ink font-semibold">
                    {unit.number}
                  </Text>
                  <Text numberOfLines={2} className="text-muted text-xs">
                    {unit.property}
                  </Text>
                </Animated.View>
                {days.map((day) => {
                  const stay = stays.get(unit.id + day),
                    rate = rates.get(unit.plan + day)
                  const label =
                    stay?.status === 'blocked'
                      ? 'Blocked'
                      : stay
                        ? stay.guest
                        : rate?.stop
                          ? 'Stop sell'
                          : 'Open'
                  return (
                    <Pressable
                      key={day}
                      accessibilityRole="button"
                      accessibilityLabel={unit.property + ' ' + unit.number + ' ' + day + ' ' + label}
                      onPress={() => select({ unit, day, stay, rate })}
                      style={{
                        width: width - 6,
                        margin: 3,
                        ...hair,
                        backgroundColor:
                          stay?.status === 'blocked' || rate?.stop
                            ? '#ECEFEE'
                            : stay
                              ? '#E8F3EF'
                              : '#FFFFFF',
                      }}
                      className="justify-center items-center rounded-xl gap-1"
                    >
                      <Text
                        style={tabular}
                        numberOfLines={1}
                        adjustsFontSizeToFit
                        className="text-ink font-semibold"
                      >
                        {rate?.price ?? unit.price}
                      </Text>
                      <Text numberOfLines={1} className="text-xs text-muted px-1">
                        {label}
                      </Text>
                    </Pressable>
                  )
                })}
              </View>
            )}
          />
        </View>
      </Animated.ScrollView>
      {selection && <Editor selection={selection} close={() => select(undefined)} />}
    </SafeAreaView>
  )
}
