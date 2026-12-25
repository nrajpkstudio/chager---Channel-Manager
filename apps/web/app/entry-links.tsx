'use client'
import { useEffect, useState } from 'react'
import { api } from './model'
type Offer = { open: boolean }
/** Shown under the sign-in form. The link appears only while sign-up is open. */
export function EntryLinks() {
  const [offer, set] = useState<Offer>()
  useEffect(() => {
    api<Offer>('signup')
      .then(set)
      .catch(() => set(undefined))
  }, [])
  return (
    <>
      {offer?.open && (
        <p>
          New to Guestfrom? <a href="/signup">Create your account</a>
        </p>
      )}
    </>
  )
}
