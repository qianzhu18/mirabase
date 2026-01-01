import { createLogTextEmailTransport, createSesTextEmailTransport, type NoticeEmail } from "../costs/email-transport.js"
import {
  OPERATOR_NOTIFY_ENV,
  OperatorNotifyConfigurationError,
  combineNotifiers,
  createEmailNotifier,
  withNotifyKinds,
  createWebhookNotifier,
  type OperatorNotifier,
  type OperatorNotifyChannels,
} from "../costs/operator-notifier.js"
import { hostedPorts } from "../hosted-seam/ports.js"

type Env = Readonly<Record<string, string | undefined>>

export type OperatorNotifierOptions = {
  readonly fetchImpl?: typeof fetch
  readonly writeLog?: (line: string) => void
}

/**
 * The single place where the operator notifier is assembled; all operator notifications share the
 * `MIRABASE_OPERATOR_NOTIFY_*` channels. Returns undefined when no channel is configured.
 *
 * The email channel uses `MIRABASE_EMAIL_FROM` and `MIRABASE_SES_REGION` and fails at startup without them.
 */
export function createOperatorNotifier(
  channels: OperatorNotifyChannels,
  env: Env,
  options: OperatorNotifierOptions = {},
): OperatorNotifier | undefined {
  const notifiers: OperatorNotifier[] = []
  if (channels.webhookUrl !== undefined) {
    notifiers.push(createWebhookNotifier(channels.webhookUrl, channels.webhookSecret, options.fetchImpl))
  }
  if (channels.emailTo !== undefined) {
    const send = emailTransport(env, options)
    // The hosted build lays the notification out in its email template (read at send time: ports are installed after
    // this module is evaluated); the open build sends the text as written.
    notifiers.push(createEmailNotifier(channels.emailTo, (message) => send(hostedPorts()?.operatorEmail?.(message) ?? message)))
  }
  const combined = combineNotifiers(notifiers)
  return combined === undefined ? undefined : withNotifyKinds(combined, channels.kinds)
}

function emailTransport(env: Env, options: OperatorNotifierOptions): (message: NoticeEmail) => Promise<void> {
  // `log` is honored only where the hosted build allows it (`console-config.ts`); the open build has no console and
  // sends through SES regardless.
  if (env["MIRABASE_EMAIL_DELIVERY"]?.trim() === "log" && hostedPorts()?.operatorEmailLogDelivery(env) === true) {
    return createLogTextEmailTransport(options.writeLog)
  }
  const from = env["MIRABASE_EMAIL_FROM"]?.trim()
  const sesRegion = env["MIRABASE_SES_REGION"]?.trim()
  if (from === undefined || from === "" || sesRegion === undefined || sesRegion === "") {
    throw new OperatorNotifyConfigurationError(`${OPERATOR_NOTIFY_ENV.email} needs MIRABASE_EMAIL_FROM and MIRABASE_SES_REGION`)
  }
  return createSesTextEmailTransport({ from, sesRegion }, options.fetchImpl)
}
