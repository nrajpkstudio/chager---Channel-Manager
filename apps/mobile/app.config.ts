import type { ConfigContext, ExpoConfig } from 'expo/config'

// EAS file variables resolve to a path on the build machine.
export default function configure({ config }: ConfigContext): ExpoConfig {
  const { name, slug } = config
  if (!name || !slug) throw Error('Set the Expo name and slug in app.json.')
  const googleServicesFile: string | undefined = process.env.GOOGLE_SERVICES_JSON
  const android = googleServicesFile ? { ...config.android, googleServicesFile } : config.android
  return { ...config, name, slug, android }
}
