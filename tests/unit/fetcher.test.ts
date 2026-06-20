import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import {
  requireHttps,
  fetchWithAudit,
  type AuditEmitter,
} from "../../src/net/fetcher.ts";

interface MockResponseSpec {
  readonly status: number;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}

interface FetchCall {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

function makeFetchMock(
  responses: ReadonlyMap<string, MockResponseSpec | MockResponseSpec[]>,
): {
  fetch: typeof fetch;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const cursor = new Map<string, number>();
  const fn = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as URL).toString();
    calls.push({ url, init: init ?? undefined });

    const spec = responses.get(url);
    if (!spec) {
      throw new Error(`unexpected URL in fetch mock: ${url}`);
    }
    let chosen: MockResponseSpec;
    if (Array.isArray(spec)) {
      const idx = cursor.get(url) ?? 0;
      chosen = spec[Math.min(idx, spec.length - 1)]!;
      cursor.set(url, idx + 1);
    } else {
      chosen = spec;
    }
    const headers = new Headers(chosen.headers ?? {});
    const body = chosen.body ?? null;
    return Promise.resolve(new Response(body, {
      status: chosen.status,
      headers,
    }));
  };
  return { fetch: fn as unknown as typeof fetch, calls };
}

class CapturingEmitter implements AuditEmitter {
  readonly lines: string[] = [];
  audit(method: string, url: string): void {
    this.lines.push(`${method} ${url}`);
  }
}

describe("requireHttps (FR-024)", () => {
  test("accepts well-formed https://", () => {
    const r = requireHttps("https://example.test/foo.dat");
    expect(r.ok).toBe(true);
  });

  test("rejects http://", () => {
    const r = requireHttps("http://example.test/foo.dat");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain("http://example.test/foo.dat");
      expect(r.error).toContain("http:");
    }
  });

  test("rejects file:///...", () => {
    const r = requireHttps("file:///etc/passwd");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("file:");
  });

  test("rejects malformed URL", () => {
    const r = requireHttps("not a url");
    expect(r.ok).toBe(false);
  });
});

describe("fetchWithAudit", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("rejects a non-https original URL without dispatching fetch", async () => {
    let called = false;
    globalThis.fetch = ((() => {
      called = true;
      throw new Error("must not dispatch");
    }) as unknown) as typeof fetch;
    const audit = new CapturingEmitter();
    const out = await fetchWithAudit("http://example.test/foo.dat", {
      audit,
    });
    expect(out.kind).toBe("failed");
    if (out.kind === "failed") {
      expect(out.reason).toContain("http:");
    }
    expect(called).toBe(false);
    // No audit line should have been emitted because validation happened first.
    expect(audit.lines.length).toBe(0);
  });

  test("emits 'GET <url>' BEFORE dispatching fetch (audit guarantee, FR-008)", async () => {
    const url = "https://example.test/foo.dat";
    const order: string[] = [];
    globalThis.fetch = ((input: string | URL | Request) => {
      order.push(`fetch:${input.toString()}`);
      return Promise.resolve(
        new Response("ok", { status: 200, headers: { ETag: '"abc"' } }),
      );
    }) as unknown as typeof fetch;
    const audit: AuditEmitter = {
      audit(method, u) {
        order.push(`audit:${method} ${u}`);
      },
    };
    await fetchWithAudit(url, { audit });
    expect(order[0]).toBe(`audit:GET ${url}`);
    expect(order[1]).toBe(`fetch:${url}`);
  });

  test("follows up to 5 redirects, auditing each hop", async () => {
    const u0 = "https://example.test/a";
    const u1 = "https://example.test/b";
    const u2 = "https://example.test/c";
    const u3 = "https://example.test/d";
    const u4 = "https://example.test/e";
    const u5 = "https://example.test/f"; // final 200
    const responses = new Map<string, MockResponseSpec>([
      [u0, { status: 302, headers: { Location: u1 } }],
      [u1, { status: 302, headers: { Location: u2 } }],
      [u2, { status: 302, headers: { Location: u3 } }],
      [u3, { status: 302, headers: { Location: u4 } }],
      [u4, { status: 302, headers: { Location: u5 } }],
      [u5, { status: 200, body: "ok", headers: { ETag: '"final"' } }],
    ]);
    const { fetch: f, calls } = makeFetchMock(responses);
    globalThis.fetch = f;
    const audit = new CapturingEmitter();

    const out = await fetchWithAudit(u0, { audit });

    expect(out.kind).toBe("updated");
    if (out.kind === "updated") {
      expect(out.finalUrl).toBe(u5);
      expect(out.etag).toBe('"final"');
    }
    expect(calls.map((c) => c.url)).toEqual([u0, u1, u2, u3, u4, u5]);
    expect(audit.lines).toEqual([
      `GET ${u0}`,
      `GET ${u1}`,
      `GET ${u2}`,
      `GET ${u3}`,
      `GET ${u4}`,
      `GET ${u5}`,
    ]);
  });

  test("aborts with redirect-cap-exceeded on the 6th hop (FR-025)", async () => {
    const urls = [
      "https://example.test/0",
      "https://example.test/1",
      "https://example.test/2",
      "https://example.test/3",
      "https://example.test/4",
      "https://example.test/5",
      "https://example.test/6",
    ];
    const responses = new Map<string, MockResponseSpec>();
    for (let i = 0; i < urls.length - 1; i++) {
      responses.set(urls[i]!, {
        status: 302,
        headers: { Location: urls[i + 1]! },
      });
    }
    responses.set(urls.at(-1)!, { status: 200, body: "ok" });
    const { fetch: f, calls } = makeFetchMock(responses);
    globalThis.fetch = f;
    const audit = new CapturingEmitter();

    const out = await fetchWithAudit(urls[0]!, { audit });

    expect(out.kind).toBe("failed");
    if (out.kind === "failed") {
      expect(out.reason).toContain("redirect-cap-exceeded");
    }
    // We hit at most 6 fetches (original + 5 hops). The 6th redirect target
    // is never dispatched.
    expect(calls.length).toBeLessThanOrEqual(6);
  });

  test("aborts with redirect-https-required when Location is non-https (FR-025)", async () => {
    const u0 = "https://example.test/start";
    const downgrade = "http://example.test/downgrade";
    const responses = new Map<string, MockResponseSpec>([
      [u0, { status: 302, headers: { Location: downgrade } }],
      [downgrade, { status: 200, body: "should-not-be-fetched" }],
    ]);
    const { fetch: f, calls } = makeFetchMock(responses);
    globalThis.fetch = f;
    const audit = new CapturingEmitter();

    const out = await fetchWithAudit(u0, { audit });

    expect(out.kind).toBe("failed");
    if (out.kind === "failed") {
      expect(out.reason).toContain("redirect-https-required");
    }
    // The downgraded URL must NOT have been dispatched.
    expect(calls.map((c) => c.url)).toEqual([u0]);
  });

  test("conditional headers are attached only on the original request, never on redirects", async () => {
    const u0 = "https://example.test/cond/a";
    const u1 = "https://example.test/cond/b";
    const responses = new Map<string, MockResponseSpec>([
      [u0, { status: 302, headers: { Location: u1 } }],
      [u1, { status: 200, body: "fresh" }],
    ]);
    const { fetch: f, calls } = makeFetchMock(responses);
    globalThis.fetch = f;
    const audit = new CapturingEmitter();

    await fetchWithAudit(u0, {
      audit,
      etag: '"abc"',
      lastModified: "Wed, 21 Oct 2025 07:28:00 GMT",
    });

    const headers0 = new Headers(calls[0]?.init?.headers);
    expect(headers0.get("if-none-match")).toBe('"abc"');
    expect(headers0.get("if-modified-since")).toBe(
      "Wed, 21 Oct 2025 07:28:00 GMT",
    );
    const headers1 = new Headers(calls[1]?.init?.headers);
    expect(headers1.get("if-none-match")).toBeNull();
    expect(headers1.get("if-modified-since")).toBeNull();
  });

  test("304 response yields outcome 'unchanged' with no body read", async () => {
    const url = "https://example.test/cached.dat";
    const responses = new Map<string, MockResponseSpec>([
      [url, { status: 304 }],
    ]);
    const { fetch: f } = makeFetchMock(responses);
    globalThis.fetch = f;
    const audit = new CapturingEmitter();

    const out = await fetchWithAudit(url, {
      audit,
      etag: '"cached"',
    });

    expect(out.kind).toBe("unchanged");
  });

  test("weak-ETag values are sent verbatim (W/\"abc\")", async () => {
    const url = "https://example.test/weak.dat";
    const responses = new Map<string, MockResponseSpec>([
      [url, { status: 304 }],
    ]);
    const { fetch: f, calls } = makeFetchMock(responses);
    globalThis.fetch = f;
    const audit = new CapturingEmitter();

    await fetchWithAudit(url, {
      audit,
      etag: 'W/"weak-etag-value"',
    });

    const headers = new Headers(calls[0]?.init?.headers);
    expect(headers.get("if-none-match")).toBe('W/"weak-etag-value"');
  });

  test("attaches a User-Agent header that identifies nero", async () => {
    const url = "https://example.test/ua.dat";
    const responses = new Map<string, MockResponseSpec>([
      [url, { status: 200, body: "ok" }],
    ]);
    const { fetch: f, calls } = makeFetchMock(responses);
    globalThis.fetch = f;
    const audit = new CapturingEmitter();

    await fetchWithAudit(url, { audit });

    const headers = new Headers(calls[0]?.init?.headers);
    const ua = headers.get("user-agent") ?? "";
    expect(ua).toContain("nero/");
    expect(ua).toContain("github.com/lmmendes/nero");
  });
});
