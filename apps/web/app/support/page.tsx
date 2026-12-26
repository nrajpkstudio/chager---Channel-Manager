import Link from 'next/link'
import { company, Mail } from '../legal'
export const metadata = {
  title: 'Support · Guestfrom',
  description: 'How to get help with Guestfrom',
}
export default function Support() {
  return (
    <main className="prose">
      <h1>Support</h1>
      <p>
        Email <Mail /> for help with the Guestfrom website or mobile app. Tell us your business name and
        what you were doing. Never send us your password or an authenticator code.
      </p>
      <h2>I forgot my password</h2>
      <p>
        Open <a href="/reset">Reset your password</a> and enter your email. The link we send works for 1
        hour. You will also need a code from your authenticator app.
      </p>
      <h2>I lost my authenticator app</h2>
      <p>
        Ask an owner or admin of your workspace to remove you and invite you again. If you are the only
        owner, email us.
      </p>
      <h2>I cannot sign in to the mobile app</h2>
      <p>
        Use the same email and password as on the website, with a current 6-digit code. Codes change
        every 30 seconds, so check that your phone sets its time automatically.
      </p>
      <h2>A booking or price has not reached a channel</h2>
      <p>
        Open Channels and choose Resync all channels. If it still fails, email us the property name and
        the dates.
      </p>
      <h2>I want to delete my account or data</h2>
      <p>
        Email us from the address you sign in with. See{' '}
        <a href="/privacy#delete">Your choices and deletion</a> for what happens next.
      </p>
      <h2>Contact</h2>
      <p>
        {company}
        <br />
        <Mail />
      </p>
      <p>
        <a href="/privacy">Privacy policy</a> · <Link href="/">Sign in</Link>
      </p>
    </main>
  )
}
