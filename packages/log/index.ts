const secret =
  /(pass(word)?|token|secret|authorization|cookie|credential|api_?key|signature|salt|hash|otp|wrapped|blob)/i
const personal =
  /^(.*_)?(guest(_?(first|last))?_?name|guest|email|mail|phone|first_?name|last_?name|surname|customer|address|ip|body|attachment|raw_ota_payload|user_agent)$|(guest_)?(email|phone)$/i
const scrub = (text: string) =>
  text
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[email]')
    .replace(/\b(Bearer\s+|sk_(live|test)_|rk_(live|test)_|whsec_)[\w.~+/=-]+/gi, '[secret]')
    .replace(/(\/\/[^:/\s@]*:)[^@\s/]+@/g, '$1[secret]@')
    .replace(/(?<![\w-])\+?\d[\d ().]{7,}\d(?![\w-])/g, '[phone]')
export function redact(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return scrub(value)
  if (value === null || typeof value !== 'object') return value
  if (depth > 6) return '[nested]'
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1))
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      k,
      v !== null && v !== undefined && (secret.test(k) || personal.test(k))
        ? '[redacted]'
        : redact(v, depth + 1),
    ]),
  )
}
export function log(level: 'info' | 'warn' | 'error', event: string, fields: object = {}) {
  const line = JSON.stringify({
    time: new Date().toISOString(),
    level,
    event,
    ...(redact(fields) as object),
  })
  if (level === 'error') console.error(line)
  else console.log(line)
}
export function reason(error: unknown) {
  if (!(error instanceof Error)) return { message: 'Unknown failure' }
  return { name: error.name, code: (error as { code?: string }).code, message: scrub(error.message) }
}
