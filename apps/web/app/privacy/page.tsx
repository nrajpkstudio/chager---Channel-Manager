import Link from 'next/link'
import { company, Mail, updated } from '../legal'
export const metadata = {
  title: 'Privacy policy · Guestfrom',
  description: 'What Guestfrom collects, why, who receives it and how to have it deleted',
}
export default function Privacy() {
  return (
    <main className="prose">
      <h1>Privacy policy</h1>
      <p>Last updated {updated}</p>
      <p>
        Guestfrom is a workspace for hotels and rental hosts to manage bookings, rates and guest
        messages. It is run by {company} (“we”). This policy covers the Guestfrom website and mobile app.
      </p>
      <h2>Whose information this covers</h2>
      <p>
        <b>People who use Guestfrom.</b> We decide how your account information is used, as described
        here.
      </p>
      <p>
        <b>Guests of a property.</b> The property decides what guest information it keeps in Guestfrom.
        We store and process it for the property. If you are a guest, contact the property first. You can
        also write to us and we will pass your request on.
      </p>
      <h2>What we collect</h2>
      <ul>
        <li>
          <b>Account details.</b> Your email or user name, business name, role, currency and time zone.
          We store a one-way hash of your password, not the password itself, and an encrypted copy of
          your authenticator key.
        </li>
        <li>
          <b>Property details.</b> Names, addresses, contact details, rooms, rates and availability that
          your team enters.
        </li>
        <li>
          <b>Bookings and guests.</b> Guest names, email addresses, phone numbers, stay dates, number of
          guests, amounts and payment status. These come from your team or from the booking channels you
          connect.
        </li>
        <li>
          <b>Messages.</b> Conversations between your team and guests, including links to attachments.
        </li>
        <li>
          <b>Support emails.</b> Your address and what you write or attach when you contact us.
        </li>
        <li>
          <b>Activity records.</b> Sign-ins and changes made in a workspace, with the user, time, IP
          address and browser or app version.
        </li>
        <li>
          <b>Browser notifications.</b> If you turn them on, the address your browser gives us to deliver
          them.
        </li>
      </ul>
      <p>
        We do not use advertising or analytics tools, we do not track you across other apps or websites,
        and we do not sell personal information. The mobile app does not ask for your location, contacts,
        photos, camera or microphone.
      </p>
      <h2>Face ID and fingerprint unlock</h2>
      <p>
        If you turn on biometric unlock, your phone checks your face or fingerprint. We never receive
        that data. Your sign-in is kept in your phone’s secure storage and removed when you sign out.
      </p>
      <h2>Cookies</h2>
      <p>
        The website uses one cookie, which keeps you signed in for up to 8 hours. It is not used for
        advertising or analytics.
      </p>
      <h2>How we use information</h2>
      <ul>
        <li>To run your workspace, and keep bookings, rates and messages in step with your channels.</li>
        <li>To sign you in, protect accounts and investigate misuse.</li>
        <li>To send account emails, such as invitations, sign-up links and password resets.</li>
        <li>To bill for the service, and to create payment links when a property asks for them.</li>
        <li>To answer support requests and meet legal duties.</li>
      </ul>
      <h2>Who receives it</h2>
      <p>
        We share only what each provider needs to do its job. We require each of them to protect it to at
        least the standard in this policy.
      </p>
      <ul>
        <li>
          <b>Oracle Cloud</b> hosts Guestfrom and its data.
        </li>
        <li>
          <b>Channex</b> connects workspaces to booking channels. Through it, property details, rates,
          bookings and messages pass to and from the channels a property chooses to connect.
        </li>
        <li>
          <b>Resend</b> delivers account emails and receives the emails you send to support.
        </li>
        <li>
          <b>Google</b> hosts the mailbox where we read support emails.
        </li>
        <li>
          <b>Stripe</b> handles billing and guest payments. Card details go to Stripe, and we never
          receive full card numbers.
        </li>
        <li>
          <b>Your browser’s notification service</b> delivers notifications, if you turn them on.
        </li>
      </ul>
      <p>
        We may also disclose information when the law requires it. These providers may process
        information outside your country.
      </p>
      <h2>How long we keep it</h2>
      <p>
        We keep workspace information while the workspace is open. Activity records stay for the life of
        the workspace, even after a person leaves the team, because they protect everyone in it. They are
        deleted with the workspace. Nightly backups are overwritten within about a week.
      </p>
      <h2 id="delete">Your choices and deletion</h2>
      <p>
        Write to <Mail /> to see, correct, export or delete your information, or to withdraw a permission
        you gave us. An owner can ask us to delete the whole workspace. We may ask for proof that the
        request is yours. We complete deletion within 30 days, apart from anything the law requires us to
        keep, and we will tell you if that applies. You can also turn off notifications in your browser
        at any time.
      </p>
      <p>
        Depending on where you live, you may have further rights, including the right to complain to your
        data protection authority.
      </p>
      <h2>Security</h2>
      <p>
        Connections are encrypted, and every sign-in needs an authenticator code. Each workspace’s data
        is kept separate, and channel credentials are encrypted. No system is perfectly secure. If a
        breach affects your information, we will tell you as the law requires.
      </p>
      <h2>Children</h2>
      <p>
        Guestfrom is for businesses and is not meant for children. A booking may record how many children
        are staying.
      </p>
      <h2>Changes and contact</h2>
      <p>
        If this policy changes, we will update this page and its date. For any question, write to{' '}
        {company} at <Mail />.
      </p>
      <p>
        <a href="/support">Support</a> · <Link href="/">Sign in</Link>
      </p>
    </main>
  )
}
