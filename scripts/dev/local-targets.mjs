#!/usr/bin/env node
// `pnpm dev:stack` must only ever touch this machine. `.env.dev` is appended after the stack's own
// settings, so a `.env.dev` copied from a staging environment could point the stack at a remote database: `up` would then
// migrate it and open a `local` tenant with a root key in it, and `down` would delete only the local volumes.
//
// Run by stack.sh with exactly the engine's environment (engine.env sourced into an empty environment). Exits 1 and names
// every variable whose host is not this machine, unless the caller set MIRABASE_DEV_STACK_ALLOW_REMOTE=1 in the shell that
// ran `pnpm dev:stack` (stack.sh passes only that; a value inside `.env.dev` does not count).
import { fileURLToPath } from 'node:url'

/** Hosts that are this machine: localhost (and `*.localhost`), 127.0.0.0/8, ::1. */
export function isLoopbackHost(host) {
  const name = host.replace(/^\[|\]$/gu, '').toLowerCase()
  if (name === 'localhost' || name.endsWith('.localhost')) return true
  if (name === '::1' || name === '0:0:0:0:0:0:0:1') return true
  const octets = name.split('.')
  return octets.length === 4 && octets[0] === '127' && octets.every((octet) => /^\d{1,3}$/u.test(octet) && Number(octet) <= 255)
}

/** A Unix-domain socket: libpq and node-postgres both read a host that starts with `/` as a socket directory on this machine. */
function isSocketPath(host) {
  return host.startsWith('/')
}

function decoded(text) {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/** `host[:port]` and `[v6]:port` items of a URI's host list (libpq allows `postgres://a:1,b:2/db`). */
function netlocHosts(authority) {
  const hosts = authority.slice(authority.lastIndexOf('@') + 1)
  return hosts.split(',').map((item) => {
    if (item.startsWith('[')) return item.slice(1, item.includes(']') ? item.indexOf(']') : undefined)
    const colon = item.indexOf(':')
    return decoded(colon < 0 ? item : item.slice(0, colon))
  })
}

/** libpq `key=value` connection strings: values may be single-quoted with backslash escapes. */
function conninfoPairs(text) {
  const pairs = []
  const pattern = /([A-Za-z_]+)\s*=\s*(?:'((?:\\.|[^'\\])*)'|(\S*))/gu
  for (const match of text.matchAll(pattern)) pairs.push([match[1].toLowerCase(), (match[2] ?? match[3] ?? '').replace(/\\(.)/gu, '$1')])
  return pairs
}

/**
 * Every host a PostgreSQL client could connect to for this connection string, read the way libpq and node-postgres read
 * it (review: the URL's host was checked, but `?host=` overrides it in both clients, and a URL without a host
 * falls back to `PGHOST`). Returns `{ hosts }`, or `{ unverifiable }` when the target is decided somewhere this check
 * cannot read (a service file) or the value is not a connection string at all.
 *
 * - URI form (`postgres://` / `postgresql://`): every host in the comma-separated host list, every `host` and `hostaddr`
 *   query value (comma-separated too), percent-decoded, so `%2Fvar%2Frun%2Fpostgresql` is the socket directory it names.
 *   No host anywhere means the client's default: `PGHOST`/`PGHOSTADDR` (checked separately) or this machine.
 * - `socket:` URIs (node-postgres) name a socket path.
 * - `key=value` strings (libpq): `host` and `hostaddr`.
 * - `service` in either form: the hosts are in a service file; unverifiable.
 */
export function databaseHosts(value) {
  const scheme = /^([a-z][a-z0-9+.-]*):/iu.exec(value)?.[1]?.toLowerCase()
  if (scheme === 'socket') return { hosts: [decoded(value.slice('socket:'.length).replace(/^\/\/(?=\/)/u, '').split('?')[0])] }
  let hosts
  let params
  if (scheme === 'postgres' || scheme === 'postgresql') {
    const rest = value.slice(scheme.length + 1).replace(/^\/\//u, '')
    const end = rest.search(/[/?#]/u)
    const authority = end < 0 ? rest : rest.slice(0, end)
    const query = rest.includes('?') ? rest.slice(rest.indexOf('?') + 1).split('#')[0] : ''
    hosts = netlocHosts(authority)
    params = [...new URLSearchParams(query)].map(([key, item]) => [key.toLowerCase(), item])
  } else if (scheme === undefined && value.includes('=')) {
    hosts = []
    params = conninfoPairs(value)
  } else {
    return { unverifiable: value }
  }
  if (params.some(([key]) => key === 'service')) return { unverifiable: 'service' }
  for (const [key, item] of params) if (key === 'host' || key === 'hostaddr') hosts.push(...item.split(','))
  // An empty item is the client default (a local socket, or `localhost` in node-postgres): this machine.
  return { hosts: hosts.map((host) => host.trim()).filter((host) => host !== '') }
}

/** Is every one of these hosts this machine (loopback, or a socket under a local path)? */
function remoteHosts(hosts) {
  return hosts.filter((host) => !isLoopbackHost(host) && !isSocketPath(host))
}

/** The host a non-database variable points at, or undefined when it names none. */
export function hostOf(name, value) {
  if (name === 'MIRABASE_HOST') return value
  let url
  try {
    url = new URL(value)
  } catch {
    // Not a URL at all: name it, so a typo cannot slip a remote target past the check.
    return value
  }
  return url.hostname === '' ? undefined : url.hostname
}

const DATABASE_URL = /^MIRABASE_[A-Z0-9_]*DATABASE_URL$/u
/** libpq reads these when the connection string leaves them out; node-postgres reads `PGHOST`. Both read them from `.env.dev`. */
const LIBPQ_HOST_ENV = ['PGHOST', 'PGHOSTADDR']
/** These move the target into a service file this check cannot read. */
const LIBPQ_SERVICE_ENV = ['PGSERVICE', 'PGSERVICEFILE', 'PGSYSCONFDIR']

/** Variables that decide where the stack reads and writes. */
export function targetVariables(env) {
  return Object.keys(env).filter((name) => DATABASE_URL.test(name) || LIBPQ_HOST_ENV.includes(name) || LIBPQ_SERVICE_ENV.includes(name)
    || name === 'MIRABASE_OBJECT_STORE_ENDPOINT' || name === 'MIRABASE_QDRANT_URL' || name === 'MIRABASE_HOST').sort()
}

/** `NAME (host)` for every target that is not this machine. */
export function remoteTargets(env) {
  return targetVariables(env).flatMap((name) => {
    const value = env[name] ?? ''
    if (value === '') return []
    if (LIBPQ_SERVICE_ENV.includes(name)) return [`${name} (service file)`]
    if (LIBPQ_HOST_ENV.includes(name)) {
      const remote = remoteHosts(value.split(',').map((host) => host.trim()).filter((host) => host !== ''))
      return remote.length === 0 ? [] : [`${name} (${remote.join(', ')})`]
    }
    if (DATABASE_URL.test(name)) {
      const parsed = databaseHosts(value)
      if (parsed.unverifiable !== undefined) return [`${name} (${parsed.unverifiable})`]
      const remote = remoteHosts(parsed.hosts)
      return remote.length === 0 ? [] : [`${name} (${remote.join(', ')})`]
    }
    const host = hostOf(name, value)
    return host === undefined || isLoopbackHost(host) ? [] : [`${name} (${host})`]
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const remote = remoteTargets(process.env)
  if (remote.length > 0 && process.env.MIRABASE_DEV_STACK_ALLOW_REMOTE !== '1') {
    console.error(`these point beyond this machine: ${remote.join(', ')}. The dev stack migrates its database and opens a tenant with a root key in it; check .env.dev, or run with MIRABASE_DEV_STACK_ALLOW_REMOTE=1 if you mean it.`)
    process.exitCode = 1
  } else if (remote.length > 0) {
    console.error(`MIRABASE_DEV_STACK_ALLOW_REMOTE=1: using ${remote.join(', ')}`)
  }
}
