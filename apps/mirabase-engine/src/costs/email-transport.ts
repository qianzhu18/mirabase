import { createHash, createHmac } from "node:crypto"

import { S3Client } from "@aws-sdk/client-s3"

/**
 * Email transport, shared by the operator notification email channel (`bootstrap/operator-notifier.ts`) and, in the
 * hosted service, sign-in codes and billing reminders. The open build uses it only for operator notifications, which
 * it sends as plain text; the hosted build adds an HTML part rendered from the same content.
 */
export type NoticeEmail = {
  readonly to: string
  readonly subject: string
  readonly text: string
  /** The HTML alternative. Absent: the message is plain text only. */
  readonly html?: string | undefined
}

export type SesTextEmailConfig = { readonly from: string; readonly sesRegion: string }

export type SigV4Credentials = {
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly sessionToken?: string | undefined
}

export type SigV4Request = {
  readonly method: string
  readonly host: string
  readonly path: string
  readonly body: string
  readonly region: string
  readonly service: string
  readonly credentials: SigV4Credentials
  /** `YYYYMMDDTHHMMSSZ` */
  readonly amzDate: string
  readonly headers?: Readonly<Record<string, string>>
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex")
}

function hmac(key: string | Buffer, value: string): Buffer {
  return createHmac("sha256", key).update(value, "utf8").digest()
}

/**
 * SigV4 for a single POST. Written by hand to avoid another SDK client for a feature that is off by default; the
 * algorithm is pinned to the official AWS test vectors (`developer-auth.unit.test.ts`). The path is fixed and there is
 * no query string.
 */
export function signSigV4(request: SigV4Request): Readonly<Record<string, string>> {
  const headers: Record<string, string> = {
    ...request.headers,
    host: request.host,
    "x-amz-date": request.amzDate,
    ...(request.credentials.sessionToken === undefined ? {} : { "x-amz-security-token": request.credentials.sessionToken }),
  }
  const names = Object.keys(headers).map((name) => name.toLowerCase()).toSorted()
  const lowered = new Map(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value.trim()]))
  const canonicalHeaders = names.map((name) => `${name}:${lowered.get(name) ?? ""}\n`).join("")
  const signedHeaders = names.join(";")
  const canonical = [request.method, request.path, "", canonicalHeaders, signedHeaders, sha256Hex(request.body)].join("\n")
  const day = request.amzDate.slice(0, 8)
  const scope = `${day}/${request.region}/${request.service}/aws4_request`
  const toSign = ["AWS4-HMAC-SHA256", request.amzDate, scope, sha256Hex(canonical)].join("\n")
  const key = [day, request.region, request.service, "aws4_request"]
    .reduce<string | Buffer>((current, part) => hmac(current, part), `AWS4${request.credentials.secretAccessKey}`)
  const signature = hmac(key, toSign).toString("hex")
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${request.credentials.accessKeyId}/${scope}, `
      + `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  }
}

function amzDateOf(now: Date): string {
  return now.toISOString().replaceAll(/[-:]|\.\d{3}/gu, "")
}

function renderBody(from: string, message: NoticeEmail): string {
  return JSON.stringify({
    FromEmailAddress: from,
    Destination: { ToAddresses: [message.to] },
    Content: {
      Simple: {
        Subject: { Data: message.subject, Charset: "UTF-8" },
        Body: {
          Text: { Data: message.text, Charset: "UTF-8" },
          ...(message.html === undefined ? {} : { Html: { Data: message.html, Charset: "UTF-8" } }),
        },
      },
    },
  })
}

/**
 * Operator notification email for local development (`MIRABASE_EMAIL_DELIVERY=log`): writes one log line and sends
 * nothing.
 */
export function createLogTextEmailTransport(write: (line: string) => void = (line) => { process.stderr.write(`${line}\n`) }) {
  return (message: NoticeEmail): Promise<void> => {
    write(`[dev-email] notice to ${message.to}: ${message.subject}`)
    return Promise.resolve()
  }
}

const SEND_TIMEOUT_MS = 10_000

/**
 * Sends an email through SES v2 `SendEmail`: plain text, plus the HTML alternative when the message has one.
 * Credentials come from the SDK default chain.
 */
export function createSesTextEmailTransport(config: SesTextEmailConfig, fetchImpl: typeof fetch = fetch) {
  const host = `email.${config.sesRegion}.amazonaws.com`
  const path = "/v2/email/outbound-emails"
  const credentialClient = new S3Client({ region: config.sesRegion })
  return async (message: NoticeEmail): Promise<void> => {
    const credentials = await credentialClient.config.credentials()
    const body = renderBody(config.from, message)
    const headers = signSigV4({
      method: "POST", host, path, body, region: config.sesRegion, service: "ses",
      credentials, amzDate: amzDateOf(new Date()), headers: { "content-type": "application/json" },
    })
    const { host: _host, ...sendable } = headers
    const response = await fetchImpl(`https://${host}${path}`, {
      method: "POST", headers: sendable, body, signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`ses_send_failed: status ${response.status}`)
  }
}
