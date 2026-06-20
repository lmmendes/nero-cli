import { mkdir, stat as fsStat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Result, ok, err } from "../util/result.ts";

/** Maximum number of HTTPS-only redirect hops following the original request. */
export const MAX_REDIRECTS = 5;

/** v2 nero version baked into the User-Agent header. */
const NERO_VERSION = "0.1.0";
const USER_AGENT = `nero/${NERO_VERSION} (+https://github.com/lmmendes/nero)`;
const ACCEPT_HEADER =
  "application/xml, text/xml, application/octet-stream;q=0.5, */*;q=0.1";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface AuditEmitter {
  audit(method: "GET", url: string): void;
}

export type FetchOutcome =
  | {
      readonly kind: "updated";
      readonly originalUrl: string;
      readonly finalUrl: string;
      readonly etag: string | null;
      readonly lastModified: string | null;
      readonly bytesReceived: number;
      /** Path to the freshly written cache file containing the response body. */
      readonly cachedPath: string;
    }
  | {
      readonly kind: "unchanged";
      readonly originalUrl: string;
      readonly finalUrl: string;
      readonly etag: string | null;
      readonly lastModified: string | null;
    }
  | {
      readonly kind: "failed";
      readonly originalUrl: string;
      readonly finalUrl: string | null;
      readonly reason: string;
    };

export interface FetchOptions {
  readonly audit: AuditEmitter;
  /** Strong validator from a previous successful 200; sent verbatim as `If-None-Match`. */
  readonly etag?: string | null;
  /** Validator from a previous successful 200; sent verbatim as `If-Modified-Since`. */
  readonly lastModified?: string | null;
  /** Directory to write the cached body into; auto-created if missing. */
  readonly cacheDir?: string;
  /** Override the destination filename within `cacheDir`; defaults to a UUID-named tempfile. */
  readonly cacheFileName?: string;
  /** Inject a fetch implementation; defaults to `globalThis.fetch`. */
  readonly fetchImpl?: typeof fetch;
}

/**
 * Validate that a URL string is well-formed and uses the `https://` scheme.
 *
 * Returns the parsed `URL` on success. On failure, returns the offending
 * URL string and the disallowed scheme (or a parse-error message) so the
 * caller can surface a precise reason on stderr.
 */
export function requireHttps(input: string): Result<URL, string> {
  let url: URL;
  try {
    url = new URL(input);
  } catch (e) {
    return err(`invalid url '${input}': ${(e as Error).message}`);
  }
  if (url.protocol !== "https:") {
    return err(
      `non-https url rejected: '${input}' (scheme '${url.protocol}'); only https:// is allowed`,
    );
  }
  return ok(url);
}

/**
 * GET a URL with the audit guarantee:
 *   - Every outbound URL — including each redirect hop — is announced on
 *     the `audit` channel BEFORE the network call is dispatched.
 *   - All hops must be `https://`; anything else aborts the source.
 *   - Up to `MAX_REDIRECTS` (5) redirect hops are followed manually so
 *     the caller controls auditing and re-validation.
 *
 * On a 2xx response, the body is streamed atomically to a cache file
 * under `options.cacheDir` and `kind: 'updated'` is returned. On 304,
 * `kind: 'unchanged'` is returned and no body is read. Any other status,
 * a network error, or a redirect that violates the cap or the
 * HTTPS-only rule resolves to `kind: 'failed'`.
 */
export async function fetchWithAudit(
  originalUrl: string,
  options: FetchOptions,
): Promise<FetchOutcome> {
  const initial = requireHttps(originalUrl);
  if (!initial.ok) {
    return {
      kind: "failed",
      originalUrl,
      finalUrl: null,
      reason: initial.error,
    };
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const baseHeaders: Record<string, string> = {
    "user-agent": USER_AGENT,
    accept: ACCEPT_HEADER,
  };

  let currentUrl = originalUrl;
  let response: Response | null = null;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    options.audit.audit("GET", currentUrl);

    const headers: Record<string, string> = { ...baseHeaders };
    // Conditional headers are attached only to the original request.
    if (hop === 0) {
      if (options.etag) headers["if-none-match"] = options.etag;
      if (options.lastModified) {
        headers["if-modified-since"] = options.lastModified;
      }
    }

    let raw: Response;
    try {
      raw = await fetchImpl(currentUrl, {
        method: "GET",
        redirect: "manual",
        headers,
      });
    } catch (e) {
      return {
        kind: "failed",
        originalUrl,
        finalUrl: currentUrl,
        reason: `network: ${(e as Error).message}`,
      };
    }

    if (REDIRECT_STATUSES.has(raw.status)) {
      const loc = raw.headers.get("location");
      if (!loc) {
        return {
          kind: "failed",
          originalUrl,
          finalUrl: currentUrl,
          reason: `redirect-missing-location: HTTP ${raw.status} from ${currentUrl} had no Location header`,
        };
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(loc, currentUrl).toString();
      } catch (e) {
        return {
          kind: "failed",
          originalUrl,
          finalUrl: currentUrl,
          reason: `redirect-invalid-location: '${loc}' from ${currentUrl}: ${(e as Error).message}`,
        };
      }
      const httpsCheck = requireHttps(nextUrl);
      if (!httpsCheck.ok) {
        return {
          kind: "failed",
          originalUrl,
          finalUrl: currentUrl,
          reason: `redirect-https-required: ${httpsCheck.error}`,
        };
      }
      if (hop >= MAX_REDIRECTS) {
        return {
          kind: "failed",
          originalUrl,
          finalUrl: currentUrl,
          reason: `redirect-cap-exceeded: more than ${MAX_REDIRECTS} hops from ${originalUrl}`,
        };
      }
      currentUrl = nextUrl;
      continue;
    }

    response = raw;
    break;
  }

  if (!response) {
    return {
      kind: "failed",
      originalUrl,
      finalUrl: currentUrl,
      reason: `redirect-cap-exceeded: no terminal response after ${MAX_REDIRECTS} redirects from ${originalUrl}`,
    };
  }

  const etag = response.headers.get("etag");
  const lastModified = response.headers.get("last-modified");

  if (response.status === 304) {
    return {
      kind: "unchanged",
      originalUrl,
      finalUrl: currentUrl,
      etag,
      lastModified,
    };
  }

  if (response.status >= 200 && response.status < 300) {
    const targetDir = options.cacheDir ?? join(tmpdir(), "nero-fetch");
    try {
      const cachedPath = await writeResponseToCache(
        response,
        targetDir,
        options.cacheFileName,
      );
      const sizeBytes = await fileSize(cachedPath);
      return {
        kind: "updated",
        originalUrl,
        finalUrl: currentUrl,
        etag,
        lastModified,
        bytesReceived: sizeBytes,
        cachedPath,
      };
    } catch (e) {
      return {
        kind: "failed",
        originalUrl,
        finalUrl: currentUrl,
        reason: `cache-write-failed: ${(e as Error).message}`,
      };
    }
  }

  return {
    kind: "failed",
    originalUrl,
    finalUrl: currentUrl,
    reason: `http-${response.status}: ${response.statusText || ""}`.trim(),
  };
}

async function writeResponseToCache(
  response: Response,
  cacheDir: string,
  cacheFileName?: string,
): Promise<string> {
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const finalName = cacheFileName ?? `dat-${crypto.randomUUID()}.dat`;
  const finalPath = join(cacheDir, finalName);
  const tempPath = join(
    cacheDir,
    `.tmp-${crypto.randomUUID()}-${finalName}`,
  );
  await mkdir(dirname(tempPath), { recursive: true, mode: 0o700 });

  // Bun.write accepts a Response directly and streams the body.
  const written = await Bun.write(tempPath, response);
  if (typeof written === "number" && written < 0) {
    throw new Error(`unexpected Bun.write result: ${written}`);
  }

  // Atomic rename onto the final path. Bun.file.exists has no rename API,
  // so we use node:fs/promises.rename via Bun.$ … actually we can use the
  // node fs/promises rename which is available cross-platform.
  const { rename } = await import("node:fs/promises");
  await rename(tempPath, finalPath);
  return finalPath;
}

async function fileSize(path: string): Promise<number> {
  try {
    const s = await fsStat(path);
    return s.size;
  } catch {
    return 0;
  }
}
