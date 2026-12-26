import { orgs } from '../../packages/db'
/** Starts every workspace that is not served yet and reports how many that was. */
export async function serveNew(served: Set<string>, start: (org: string) => void) {
  const fresh = (await orgs()).filter((org) => !served.has(org))
  for (const org of fresh) {
    served.add(org)
    start(org)
  }
  return fresh.length
}
