import type { ServerOptions } from "node:http"

/**
 * Keep-alive, headers and request timeouts of the Node HTTP server.
 *
 * Node's default `keepAliveTimeout` is 5 s. A load balancer in front with a longer idle timeout (here 3600 s) forwards
 * requests to sockets Node has already closed, which causes occasional 502s.
 *
 * `keepAliveTimeout` must exceed the load balancer's idle timeout and `headersTimeout` must exceed that. Node also
 * requires `headersTimeout <= requestTimeout` (default 300 s) and `createServer` throws ERR_OUT_OF_RANGE otherwise, so
 * all three are set together.
 */
export const LB_IDLE_TIMEOUT_SECONDS = 3_600

/** 5 s of margin so the load balancer always considers the connection idle before Node closes it. */
export const KEEP_ALIVE_TIMEOUT_MS = (LB_IDLE_TIMEOUT_SECONDS + 5) * 1_000

// The main defense against slow request headers (slowloris) is therefore the load balancer, not Node: `headersTimeout`
// is about 60 minutes. A server exposed without a load balancer lacks this defense.
export const HEADERS_TIMEOUT_MS = KEEP_ALIVE_TIMEOUT_MS + 1_000

/**
 * Limit for the whole request; equal to headersTimeout, which satisfies Node's invariant. `/v1` bodies are small JSON
 * (uploads go directly to the object store). `/v2` `PUT files` accepts up to 16 MiB, so reading the body has its own
 * time limit (`MIRABASE_DEVELOPER_BODY_READ_TIMEOUT_SECONDS`, 408 on timeout), and the Space write slot is taken only
 * after the body is read.
 */
export const REQUEST_TIMEOUT_MS = HEADERS_TIMEOUT_MS

export function httpServerOptions(): ServerOptions {
  return {
    keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
    headersTimeout: HEADERS_TIMEOUT_MS,
    requestTimeout: REQUEST_TIMEOUT_MS,
  }
}
