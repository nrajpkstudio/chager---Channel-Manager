import { tabular } from './ui'
import { Text, View } from 'react-native'
import Feather from '@expo/vector-icons/Feather'
import { useWorkspace } from './workspace'
export function Health() {
  const {
    data: { health, channels },
    offline,
  } = useWorkspace()
  const problem = channels.filter((c) => c.status !== 'active').length
  const warning = offline || health.failed || problem
  const message = offline
    ? 'Offline · Showing last update'
    : health.failed
      ? health.failed + (health.failed === 1 ? ' failed sync' : ' failed syncs')
      : problem
        ? problem + (problem === 1 ? ' inactive channel' : ' inactive channels')
        : health.pending
          ? health.pending + (health.pending === 1 ? ' update pending' : ' updates pending')
          : channels.length
            ? health.stamp
              ? 'All channels in sync'
              : 'Awaiting first sync'
            : 'No channels connected'
  return (
    <View
      className="flex-row items-center rounded-xl gap-2 px-4 py-3"
      style={{ backgroundColor: warning ? '#FCEDE6' : '#E8F3EF' }}
    >
      <Feather
        name={warning ? 'alert-circle' : 'activity'}
        size={17}
        color={warning ? '#9D4434' : '#12675D'}
      />
      <Text style={tabular} className={warning ? 'font-medium text-clay' : 'font-medium text-teal'}>
        {message}
      </Text>
    </View>
  )
}
