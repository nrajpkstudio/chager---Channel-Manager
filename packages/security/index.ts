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
function provider() {
  const mode = process.env.KMS_MODE ?? 'local_mock'
  if (mode === 'aws') return new AwsKMS()
  if (mode === 'local_mock' && process.env.NODE_ENV !== 'production') return new LocalKMS()
  throw Error('Use KMS_MODE=aws in production')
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
