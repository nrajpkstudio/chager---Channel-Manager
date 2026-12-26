import { Tabs } from 'expo-router'
import Feather from '@expo/vector-icons/Feather'
import { useWorkspace } from '../../src/workspace'
const tabs = [
  ['index', 'Home', 'home'],
  ['calendar', 'Calendar', 'calendar'],
  ['inbox', 'Inbox', 'message-square'],
  ['channels', 'Channels', 'radio'],
] as const
export default function Navigation() {
  const { data } = useWorkspace()
  const unread = new Set(data.messages.filter((m) => m.status === 'unread').map((m) => m.booking)).size
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: '#12675D',
        tabBarInactiveTintColor: '#687775',
        tabBarStyle: { backgroundColor: 'white', borderTopColor: '#E4EAE8' },
        tabBarLabelStyle: { fontWeight: '600', fontSize: 12 },
      }}
    >
      {tabs.map(([name, title, icon]) => (
        <Tabs.Screen
          key={name}
          name={name}
          options={{
            title,
            // Housekeeping works from its room list. Nothing else is sent to that role.
            ...(data.role === 'housekeeping' && name !== 'index' ? { href: null } : {}),
            tabBarBadge: name === 'inbox' && unread ? unread : undefined,
            tabBarBadgeStyle: { backgroundColor: '#12675D', color: 'white' },
            tabBarIcon: ({ color }) => <Feather name={icon} size={21} color={color} />,
          }}
        />
      ))}
    </Tabs>
  )
}
