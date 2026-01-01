/**
 * The port the engine listens on: `MIRABASE_PORT`, 4010 when unset.
 *
 * A value that is not a port number stops the start with a message that names the variable. Without this check
 * `Number.parseInt` returns NaN and Node fails inside `listen` with a RangeError that names neither. The usual cause
 * is Kubernetes: a Service called `mirabase` makes the kubelet inject `MIRABASE_PORT=tcp://10.x.x.x:80` into every
 * pod of the namespace (service links), over the value the image sets.
 */
export function resolveListenPort(env: Readonly<Record<string, string | undefined>>): number {
  const raw = (env["MIRABASE_PORT"] ?? "4010").trim()
  if (raw === "") return 4010
  const port = /^\d{1,5}$/u.test(raw) ? Number.parseInt(raw, 10) : Number.NaN
  if (Number.isNaN(port) || port > 65535) {
    const hint = raw.includes("://")
      ? " This looks like a Kubernetes service link (a Service named `mirabase` in the namespace): set enableServiceLinks: false on the pod, or set MIRABASE_PORT in the container's env."
      : ""
    throw new Error(`MIRABASE_PORT must be a port number from 0 to 65535, but it is ${JSON.stringify(raw.slice(0, 80))}.${hint}`)
  }
  return port
}
