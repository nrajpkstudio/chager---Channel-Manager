import '@fontsource-variable/inter'
import './style.css'
export const metadata = {
  title: 'Chager · Hospitality workspace',
  description: 'Reservations, rates and guest conversations',
  manifest: '/manifest.webmanifest',
}
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  )
}
