import { Alert, Linking, Pressable, Text, View } from 'react-native'
const pages = [
  ['Privacy policy', 'https://guestfrom.app/privacy'],
  ['Support', 'https://guestfrom.app/support'],
] as const
/** Apple requires the policy, and a way to reach us, inside the app. */
export function PolicyLinks() {
  return (
    <View className="flex-row justify-center gap-4">
      {pages.map(([label, url]) => (
        <Pressable
          key={url}
          accessibilityRole="link"
          className="justify-center px-2"
          style={{ minHeight: 44 }}
          onPress={() =>
            void Linking.openURL(url).catch(() => Alert.alert('Open ' + url + ' in your browser.'))
          }
        >
          <Text className="text-muted underline">{label}</Text>
        </Pressable>
      ))}
    </View>
  )
}
