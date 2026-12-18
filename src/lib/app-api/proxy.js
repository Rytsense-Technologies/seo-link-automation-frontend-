import "server-only";

import { BackendConfigError, backendUrl, readBackendConfig } from "./backend-config";
import { BACKEND_UNAVAILABLE_CODE, BACKEND_UNAVAILABLE_STATUS } from "@/lib/api/errors";

/**
 * Forwards a browser request to the Fastify backend.
 *
 * - the backend's status code and JSON body are passed through untouched, so the client keeps the
 *   real error codes (INVALID_STATUS_TRANSITION, ALREADY_LINKED, ...)
 * - x-api-key is attached here, on the server, and never reaches client JavaScript
 * - a backend that is down produces a normal error envelope instead of an unhandled exception
 */

/** Request headers worth forwarding; everything else (cookies, host, auth) is dropped. */
const FORWARDED_REQUEST_HEADERS = ["content-type", "accept"];

const errorBody = (code, message, details) => ({
  error: { code, message, ...(details === undefined ? {} : { details }) },
});

const jsonResponse = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * The default backend timeout: generous (analysis and single-page crawls can be slow) but under
 * the 60 s limit hosting platforms such as Netlify put on server functions, so a slow backend
 * yields the normal BACKEND_UNAVAILABLE envelope instead of the platform killing the request.
 */
export const DEFAULT_BACKEND_TIMEOUT_MS = 55_000;

/** Methods that change data on the backend, and so must come from this app's own pages. */
const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * CSRF guard. Browsers re-send the password gate's Basic credentials on cross-site requests, so a
 * mutation whose Origin header names another site is refused. Requests without an Origin header
 * (same-origin GETs, curl, server-side calls) are let through.
 */
export function isCrossOriginMutation(request) {
  if (!STATE_CHANGING_METHODS.has(request.method.toUpperCase())) return false;
  const origin = request.headers.get("origin");
  if (origin === null) return false;
  let originHost;
  try {
    originHost = new URL(origin).host;
  } catch {
    return true; // "null" or garbage: not this app
  }
  const ownHosts = [
    new URL(request.url).host,
    request.headers.get("host"),
    request.headers.get("x-forwarded-host")?.split(",")[0].trim(),
  ].filter(Boolean);
  return !ownHosts.includes(originHost);
}

/** `options.timeoutMs` aborts the backend call after that many ms. */
export async function proxyToBackend(request, path, options = {}) {
  const { timeoutMs = DEFAULT_BACKEND_TIMEOUT_MS } = options;

  if (isCrossOriginMutation(request)) {
    return jsonResponse(403, errorBody("CROSS_ORIGIN_REQUEST", "Cross-origin requests are not allowed"));
  }

  let config;
  try {
    config = readBackendConfig();
  } catch (error) {
    if (error instanceof BackendConfigError) {
      // A misconfigured server, not a failed backend call.
      return jsonResponse(500, errorBody("BACKEND_NOT_CONFIGURED", error.message));
    }
    throw error;
  }

  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (config.apiKey) headers.set("x-api-key", config.apiKey);

  const method = request.method.toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";
  const search = new URL(request.url).search;

  const init = {
    method,
    headers,
    ...(hasBody ? { body: await request.text() } : {}),
    signal: AbortSignal.timeout(timeoutMs),
    cache: "no-store",
    redirect: "manual",
  };

  // The timeout covers reading the body too, so both steps share one catch: a backend that stalls
  // halfway through its answer still yields the 504 envelope instead of an unhandled exception.
  let response;
  let body;
  try {
    response = await fetch(backendUrl(config, path, search), init);
    body = await response.text();
  } catch (error) {
    const aborted = error?.name === "TimeoutError";  // AbortSignal.timeout, whichever realm made the DOMException
    return jsonResponse(
      BACKEND_UNAVAILABLE_STATUS,
      errorBody(
        BACKEND_UNAVAILABLE_CODE,
        aborted ? `The backend did not respond within ${timeoutMs} ms` : "The backend is unreachable",
      ),
    );
  }

  // Pass the backend's own status and payload through unchanged. Only the two headers below are
  // copied, so a backend redirect's Location (pointing at the backend host) never reaches the browser.
  const contentType = response.headers.get("content-type") ?? "application/json";
  return new Response(body.length ? body : null, {
    status: response.status,
    headers: { "content-type": contentType, "cache-control": "no-store" },
  });
}
