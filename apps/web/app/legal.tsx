/** Shown publicly. The name must match the Apple Developer account. */
export const company = 'Nikhil Raj'
export const contact = 'support@guestfrom.app'
export const updated = '26 December 2026'
export const Mail = () => <a href={'mailto:' + contact}>{contact}</a>
export function PolicyLinks() {
  return (
    <p>
      <a href="/privacy">Privacy policy</a> · <a href="/support">Support</a>
    </p>
  )
}
