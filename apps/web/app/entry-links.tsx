'use client'
import { useEffect, useState } from 'react'
import { api } from './model'
import { PolicyLinks } from './legal'
type Offer = { open: boolean; reset: string | null }
/** Shown under the sign-in form. Each link appears only while the server offers it. */
export function EntryLinks() {
  const [offer, set] = useState<Offer>()
  useEffect(() => {
    api<Offer>('signup')
      .then(set)
      .catch(() => set(undefined))
  }, [])
  return (
    <>
      {offer?.reset && (
        <p>
          <a href="/reset">Forgot your password?</a>
        </p>
      )}
      {offer?.open && (
        <p>
          New to Guestfrom? <a href="/signup">Create your account</a>
        </p>
      )}
      <PolicyLinks />
    </>
  )
}
