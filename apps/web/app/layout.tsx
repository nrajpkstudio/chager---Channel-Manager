import '@fontsource-variable/inter'
import './style.css'
export const metadata = {
  title: 'Guestfrom · Hospitality workspace',
  description: 'Reservations, rates and guest conversations',
  manifest: '/manifest.webmanifest',
}
// Each response needs its own script nonce, so the shell cannot be prerendered.
export const dynamic = 'force-dynamic'
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  )
}
