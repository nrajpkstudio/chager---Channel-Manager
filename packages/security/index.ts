import { randomBytes, createCipheriv, createDecipheriv, createHmac, timingSafeEqual } from 'node:crypto'
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { KMSClient, GenerateDataKeyCommand, DecryptCommand } from '@aws-sdk/client-kms'
import { z } from 'zod'
import { assertNoTransaction } from '../db'
export function secret(name: string) {
  const value = process.env[name]
  if (value) {
    const key = Buffer.from(value, 'base64')
    if (key.length !== 32) throw Error(name + ' must encode 32 bytes')
    return key
  }
  if (process.env.NODE_ENV === 'production') throw Error('Missing ' + name)
  const dir = new URL('../../.local/', import.meta.url)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = new URL(name, dir)
  try {
    writeFileSync(file, randomBytes(32), { mode: 0o600, flag: 'wx' })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  return readFileSync(file)
}
export function sign(key: Buffer | string, body: string) {
  return createHmac('sha256', key).update(body).digest('hex')
}
export function verify(key: Buffer | string, body: string, signature: string) {
  const expected = Buffer.from(sign(key, body)),
    actual = Buffer.from(signature)
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}
function seal(key: Buffer, plain: Buffer, context: string) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(context))
  const payload = Buffer.concat([cipher.update(plain), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), payload])
}
function open(key: Buffer, blob: Buffer, context: string) {
  const decipher = createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12))
  decipher.setAAD(Buffer.from(context))
  decipher.setAuthTag(blob.subarray(12, 28))
  return Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()])
}
interface Provider {
  generate(context: string): Promise<{ key: Buffer; wrapped: Buffer; keyId: string }>
  unwrap(wrapped: Buffer, keyId: string, context: string): Promise<Buffer>
}
export class LocalKMS implements Provider {
  constructor(private master = secret('LOCAL_MASTER_KEY')) {}
  async generate(context: string) {
    const key = randomBytes(32)
    return { key, wrapped: seal(this.master, key, context), keyId: 'local_mock' }
  }
  async unwrap(wrapped: Buffer, keyId: string, context: string) {
    if (keyId !== 'local_mock') throw Error('Unexpected wrapping key')
    return open(this.master, wrapped, context)
  }
}
export class AwsKMS implements Provider {
  private kms = new KMSClient({ maxAttempts: 3, requestHandler: { requestTimeout: 5000 } })
  async generate(context: string) {
    assertNoTransaction()
    const r = await this.kms.send(
      new GenerateDataKeyCommand({
        KeyId: process.env.KMS_KEY_ID,
        KeySpec: 'AES_256',
        EncryptionContext: { context },
      }),
    )
    if (!r.Plaintext || !r.CiphertextBlob || !r.KeyId) throw Error('KMS key generation failed')
    return { key: Buffer.from(r.Plaintext), wrapped: Buffer.from(r.CiphertextBlob), keyId: r.KeyId }
  }
  async unwrap(wrapped: Buffer, keyId: string, context: string) {
    assertNoTransaction()
    const r = await this.kms.send(
      new DecryptCommand({ KeyId: keyId, CiphertextBlob: wrapped, EncryptionContext: { context } }),
    )
    if (!r.Plaintext) throw Error('KMS decryption failed')
    return Buffer.from(r.Plaintext)
  }
}
export interface OciKeys {
  generateDataEncryptionKey(request: {
    generateKeyDetails: {
      includePlaintextKey: boolean
      keyId: string
      keyShape: { length: number }
      associatedData?: Record<string, string>
    }
  }): Promise<{ generatedKey: { ciphertext: string; plaintext?: string } }>
  decrypt(request: {
    decryptDataDetails: { ciphertext: string; keyId: string; associatedData?: Record<string, string> }
  }): Promise<{ decryptedData: { plaintext: string } }>
}
// The server proves who it is through the machine it runs on, so no Oracle key is stored on it.
async function ociKeys(): Promise<OciKeys> {
  const [{ KmsCryptoClient, models }, { InstancePrincipalsAuthenticationDetailsProviderBuilder }] =
    await Promise.all([import('oci-keymanagement'), import('oci-common')])
  const client = new KmsCryptoClient({
    authenticationDetailsProvider:
      await new InstancePrincipalsAuthenticationDetailsProviderBuilder().build(),
  })
  client.endpoint = String(process.env.KMS_ENDPOINT)
  const algorithm = models.KeyShape.Algorithm.Aes
  return {
    generateDataEncryptionKey: ({ generateKeyDetails: details }) =>
      client.generateDataEncryptionKey({
        generateKeyDetails: { ...details, keyShape: { ...details.keyShape, algorithm } },
      }),
    decrypt: (request) => client.decrypt(request),
  }
}
async function within<T>(work: Promise<T>) {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Error('KMS did not answer in time')), 10000)
  })
  try {
    return await Promise.race([work, late])
  } finally {
    clearTimeout(timer)
  }
}
export class OciKMS implements Provider {
  private client?: Promise<OciKeys>
  constructor(
    private keyId = String(process.env.KMS_KEY_ID),
    private open = ociKeys,
  ) {}
  private connect() {
    this.client ??= this.open().catch((error: unknown) => {
      this.client = undefined
      throw error
    })
    return this.client
  }
  async generate(context: string) {
    assertNoTransaction()
    const { generatedKey } = await within(
      this.connect().then((client) =>
        client.generateDataEncryptionKey({
          generateKeyDetails: {
            includePlaintextKey: true,
            keyId: this.keyId,
            keyShape: { length: 32 },
            associatedData: { context },
          },
        }),
      ),
    )
    if (!generatedKey.plaintext || !generatedKey.ciphertext) throw Error('KMS key generation failed')
    return {
      key: Buffer.from(generatedKey.plaintext, 'base64'),
      wrapped: Buffer.from(generatedKey.ciphertext),
      keyId: this.keyId,
    }
  }
  async unwrap(wrapped: Buffer, keyId: string, context: string) {
    assertNoTransaction()
    const { decryptedData } = await within(
      this.connect().then((client) =>
        client.decrypt({
          decryptDataDetails: { ciphertext: wrapped.toString(), keyId, associatedData: { context } },
        }),
      ),
    )
    if (!decryptedData.plaintext) throw Error('KMS decryption failed')
    return Buffer.from(decryptedData.plaintext, 'base64')
  }
}
// One for the whole process, because signing in to Oracle takes several requests.
let oci: OciKMS | undefined
function provider() {
  const mode = process.env.KMS_MODE ?? 'local_mock'
  if (mode === 'aws') return new AwsKMS()
  if (mode === 'oci') return (oci ??= new OciKMS())
  if (mode === 'local_mock' && process.env.NODE_ENV !== 'production') return new LocalKMS()
  throw Error('Use KMS_MODE=aws or KMS_MODE=oci in production')
}
export type Envelope = { keyId: string; wrapped: string; blob: string }
export async function encrypt(data: Record<string, string>, context: string, kms = provider()) {
  const { key, keyId, wrapped } = await kms.generate(context)
  try {
    return {
      keyId,
      wrapped: wrapped.toString('base64'),
      blob: seal(key, Buffer.from(JSON.stringify(data)), context).toString('base64'),
    }
  } finally {
    key.fill(0)
  }
}
export async function decrypt(data: Envelope, context: string, kms = provider()) {
  const key = await kms.unwrap(Buffer.from(data.wrapped, 'base64'), data.keyId, context)
  try {
    return z
      .record(z.string(), z.string())
      .parse(JSON.parse(open(key, Buffer.from(data.blob, 'base64'), context).toString()))
  } finally {
    key.fill(0)
  }
}
/** The key a provider's events for one workspace are checked with. */
export const hookKey = (org: string, provider: string, name = 'WEBHOOK_SECRET') =>
  sign(secret(name), org + ':' + provider)
/** Channex sends this fixed header with every event. It can also sign them, but only with one key for all hotels. */
export const hookToken = (org: string, provider: string, name?: string) =>
  sign(hookKey(org, provider, name), 'token')
