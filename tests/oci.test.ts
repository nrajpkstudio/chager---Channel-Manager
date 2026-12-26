import { randomBytes } from 'node:crypto'
import { expect, it } from 'vitest'
import { productionProblems } from '../packages/config'
import { decrypt, encrypt, OciKMS, type OciKeys } from '../packages/security'

const vault = 'https://example-crypto.kms.eu-frankfurt-1.oraclecloud.com'
// Stands in for the vault. It binds each data key to its context, as Oracle does.
function keys(): OciKeys {
  const held = new Map<string, { plaintext: string; context?: string }>()
  return {
    async generateDataEncryptionKey({ generateKeyDetails: input }) {
      const ciphertext = randomBytes(16).toString('base64'),
        plaintext = randomBytes(input.keyShape.length).toString('base64')
      held.set(input.keyId + ciphertext, { plaintext, context: input.associatedData?.context })
      return { generatedKey: { ciphertext, plaintext } }
    },
    async decrypt({ decryptDataDetails: input }) {
      const found = held.get(input.keyId + input.ciphertext)
      if (!found || found.context !== input.associatedData?.context) throw Error('Refused by the vault')
      return { decryptedData: { plaintext: found.plaintext } }
    },
  }
}
it('P06 the Oracle vault wraps credentials and refuses another context or key', async () => {
  const kms = new OciKMS('ocid1.key.test', async () => keys())
  const sealed = await encrypt({ token: 'channel-secret' }, 'org-a:channel', kms)
  expect(JSON.stringify(sealed)).not.toContain('channel-secret')
  expect(sealed.keyId).toBe('ocid1.key.test')
  expect(await decrypt(sealed, 'org-a:channel', kms)).toEqual({ token: 'channel-secret' })
  await expect(decrypt(sealed, 'org-b:channel', kms)).rejects.toThrow('Refused by the vault')
  await expect(decrypt({ ...sealed, keyId: 'ocid1.key.other' }, 'org-a:channel', kms)).rejects.toThrow()
})
it('P06 an empty answer from the vault is an error, and a failed sign-in is tried again', async () => {
  const empty: OciKeys = {
    generateDataEncryptionKey: async () => ({ generatedKey: { ciphertext: 'x' } }),
    decrypt: async () => ({ decryptedData: { plaintext: '' } }),
  }
  const broken = new OciKMS('k', async () => empty)
  await expect(encrypt({ a: 'b' }, 'c', broken)).rejects.toThrow('KMS key generation failed')
  await expect(broken.unwrap(Buffer.from('x'), 'k', 'c')).rejects.toThrow('KMS decryption failed')
  let tries = 0
  const recovering = new OciKMS('k', async () => {
    if (!tries++) throw Error('Metadata service unavailable')
    return keys()
  })
  await expect(encrypt({ a: 'b' }, 'c', recovering)).rejects.toThrow('Metadata service unavailable')
  expect((await encrypt({ a: 'b' }, 'c', recovering)).keyId).toBe('k')
})
it('P06 production accepts the Oracle vault only with its https address', () => {
  const kms = (env: Record<string, string>) =>
    productionProblems(
      { NODE_ENV: 'production', KMS_KEY_ID: 'ocid1.key.test', ...env },
      'worker',
    ).filter((p) => p.startsWith('KMS'))
  expect(kms({ KMS_MODE: 'oci', KMS_ENDPOINT: vault })).toEqual([])
  expect(kms({ KMS_MODE: 'oci' })).toEqual(['KMS_ENDPOINT is missing'])
  expect(kms({ KMS_MODE: 'oci', KMS_ENDPOINT: 'http://kms' })).toHaveLength(1)
  expect(kms({ KMS_MODE: 'local_mock' })).toEqual(['KMS_MODE must be aws or oci'])
})
