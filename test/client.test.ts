// Unit tests for @pramen/client, with no server boot. Uses injected fetchImpl/WebSocketImpl
// so it runs standalone (`bun test test/client.test.ts`). Covers the correctness fixes:
//   C1: call() must NOT silently resolve undefined on a 2xx non-envelope response,
//        and the base url is normalized so a trailing slash can't produce `//rpc`.
//   C2: the D1 read-your-writes bookmark keeps the MAXIMUM, not last-response-wins.
//   C4: live connection failures surface via onConnectionError instead of hanging.

import { describe, expect, test } from "bun:test";
import { createClient, PramenError, type FetchLike } from "@pramen/client";
import type { JsonValue } from "@pramen/server";

/** The event payload these WebSocket fakes hand to listeners. */
type WsEventLike = { data?: string; code?: number; reason?: string };

function jsonResponse(body: JsonValue, init?: { status?: number; headers?: Record<string, string> }): Response {
  return new Response(JSON.stringify(body), {
    status: init?.status ?? 200,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
}

describe("call() success envelope (C1)", () => {
  test("a 2xx non-envelope response throws, never resolves undefined", async () => {
    // Simulate the Worker help page: 200 OK, plain text (JSON.parse fails → {}).
    const fetchImpl: FetchLike = async () => new Response("pramen help page", { status: 200 });
    const client = createClient({ url: "https://x.example", fetchImpl });
    await expect(client.call("anything" as never)).rejects.toBeInstanceOf(PramenError);
  });

  test("ok:false envelope throws with its error/code/status", async () => {
    const fetchImpl: FetchLike = async () =>
      jsonResponse({ ok: false, error: "nope", code: "denied" }, { status: 403 });
    const client = createClient({ url: "https://x.example", fetchImpl });
    await expect(client.call("x" as never)).rejects.toMatchObject({ code: "denied", status: 403 });
  });

  test("ok:true envelope resolves the result", async () => {
    const fetchImpl: FetchLike = async () => jsonResponse({ ok: true, result: { hi: 1 } });
    const client = createClient({ url: "https://x.example", fetchImpl });
    expect(await client.call("x" as never)).toEqual({ hi: 1 });
  });

  test("trailing slash in the base url is normalized (no //rpc)", async () => {
    let seen = "";
    const fetchImpl: FetchLike = async (url) => {
      seen = String(url);
      return jsonResponse({ ok: true, result: 1 });
    };
    const client = createClient({ url: "https://x.example/", fetchImpl });
    await client.call("ping" as never);
    expect(seen).toBe("https://x.example/rpc/ping");
  });
});

describe("D1 bookmark replay keeps the max (C2)", () => {
  test("an older bookmark arriving later does not clobber a newer one", async () => {
    const sent: (string | null)[] = [];
    const responses = ["0000000005-abc", "0000000002-abc"]; // 2nd is lexicographically smaller
    let i = 0;
    const fetchImpl: FetchLike = async (_url, init) => {
      sent.push(new Headers(init?.headers).get("x-pramen-d1-bookmark"));
      const bm = responses[i++];
      return jsonResponse({ ok: true, result: 1 }, bm ? { headers: { "x-pramen-d1-bookmark": bm } } : undefined);
    };
    const client = createClient({ url: "https://x.example", fetchImpl });
    await client.call("a" as never); // stores ...5
    await client.call("b" as never); // response ...2 must NOT clobber ...5
    await client.call("c" as never); // should echo ...5
    expect(sent[0]).toBeNull();
    expect(sent[1]).toBe("0000000005-abc");
    expect(sent[2]).toBe("0000000005-abc");
  });
});

describe("live connection error surfaces (C4)", () => {
  test("no WebSocket implementation fires onConnectionError instead of hanging", () => {
    const fetchImpl: FetchLike = async () => jsonResponse({ ok: true, result: 1 });
    // Force the no-WS branch: no WebSocketImpl and no global WebSocket.
    const orig = (globalThis as { WebSocket?: unknown }).WebSocket;
    delete (globalThis as { WebSocket?: unknown }).WebSocket;
    try {
      const client = createClient({ url: "https://x.example", fetchImpl });
      let err: { error: string; code: string } | null = null;
      client.subscribe("listNotes" as never, undefined, {
        onData: () => {},
        onConnectionError: (e) => {
          err = e;
        },
      });
      expect(err).not.toBeNull();
      expect(err!.code).toBe("no_websocket");
      client.close();
    } finally {
      if (orig !== undefined) (globalThis as { WebSocket?: unknown }).WebSocket = orig;
    }
  });

  test("a socket that keeps closing exhausts reconnects and reports a connection error", async () => {
    const fetchImpl: FetchLike = async () => jsonResponse({ ok: true, result: 1 });

    // A WS that never opens: it emits `close` right after construction (a rejected
    // upgrade, e.g. auth 403). Each reconnect gets the same treatment.
    class ClosingWS {
      static OPEN = 1;
      readyState = 0;
      private handlers: Record<string, ((e: WsEventLike) => void)[]> = {};
      constructor() {
        queueMicrotask(() => this.emit("close", {}));
      }
      addEventListener(type: string, fn: (e: WsEventLike) => void) {
        (this.handlers[type] ??= []).push(fn);
      }
      private emit(type: string, e: WsEventLike) {
        for (const fn of this.handlers[type] ?? []) fn(e);
      }
      send() {}
      close() {}
    }

    const client = createClient({
      url: "https://x.example",
      fetchImpl,
      WebSocketImpl: ClosingWS as unknown as typeof WebSocket,
      maxReconnectAttempts: 2,
    });
    const err = await new Promise<{ error: string; code: string }>((resolve) => {
      client.subscribe("listNotes" as never, undefined, {
        onData: () => {},
        onConnectionError: resolve,
      });
    });
    expect(err.code).toBe("connection_failed");
    client.close();
  }, 10_000);
});

describe("a refused token (#76)", () => {
  test("a 401 drops the token, so the next call (a sign-in) goes out anonymous, and calls onUnauthorized", async () => {
    const auth: (string | null)[] = [];
    let first = true;
    const fetchImpl: FetchLike = async (_url, init) => {
      auth.push(new Headers(init?.headers).get("authorization"));
      if (first) {
        first = false;
        return jsonResponse({ ok: false, error: "invalid or expired token", code: "unauthorized" }, { status: 401 });
      }
      return jsonResponse({ ok: true, result: 1 });
    };
    let refused = 0;
    const client = createClient({ url: "https://x.example", token: "stale", fetchImpl, onUnauthorized: () => refused++ });
    await expect(client.call("me" as never)).rejects.toMatchObject({ status: 401, code: "unauthorized" });
    expect(refused).toBe(1);
    await client.call("login" as never);
    expect(auth).toEqual(["Bearer stale", null]);
  });

  test("a 403 is not a refused token", async () => {
    const fetchImpl: FetchLike = async () => jsonResponse({ ok: false, error: "access denied", code: "forbidden" }, { status: 403 });
    let refused = 0;
    const client = createClient({ url: "https://x.example", token: "good", fetchImpl, onUnauthorized: () => refused++ });
    await expect(client.call("x" as never)).rejects.toMatchObject({ status: 403 });
    expect(refused).toBe(0);
  });

  test("cookie session: no token, credentials pinned to same-origin, a 401 still calls onUnauthorized", async () => {
    const inits: RequestInit[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      inits.push(init ?? {});
      return jsonResponse({ ok: false, error: "session revoked", code: "unauthorized" }, { status: 401 });
    };
    let refused = 0;
    const client = createClient({ url: "https://x.example", fetchImpl, cookieSession: true, onUnauthorized: () => refused++ });
    await expect(client.call("me" as never)).rejects.toMatchObject({ status: 401 });
    expect(refused).toBe(1);
    expect(inits[0]!.credentials).toBe("same-origin");
    expect(new Headers(inits[0]!.headers).get("authorization")).toBeNull();
  });

  test("without cookieSession, a token-less 401 (a wrong password on login) is not a refused session", async () => {
    const fetchImpl: FetchLike = async () => jsonResponse({ ok: false, error: "invalid username or password", code: "unauthorized" }, { status: 401 });
    let refused = 0;
    const client = createClient({ url: "https://x.example", fetchImpl, onUnauthorized: () => refused++ });
    await expect(client.call("login" as never)).rejects.toMatchObject({ status: 401 });
    expect(refused).toBe(0);
  });

  test("cookie session: the live url carries no token", () => {
    const urls: string[] = [];
    class RecordingWS {
      constructor(url: string) {
        urls.push(url);
      }
      addEventListener() {}
      send() {}
      close() {}
    }
    const client = createClient({ url: "https://x.example", tenant: "acme", fetchImpl: async () => jsonResponse({ ok: true, result: 1 }), WebSocketImpl: RecordingWS as unknown as typeof WebSocket });
    client.subscribe("listNotes" as never, undefined, { onData: () => {} });
    expect(urls).toEqual(["wss://x.example/live?tenant=acme"]);
    client.close();
  });

  test("a live socket closed 4401 stays down, reports unauthorized and calls onUnauthorized", async () => {
    let opened = 0;
    class RefusedWS {
      static OPEN = 1;
      readyState = 0;
      private handlers: Record<string, ((e: WsEventLike) => void)[]> = {};
      constructor() {
        opened++;
        queueMicrotask(() => this.emit("close", { code: 4401, reason: "invalid or expired token" }));
      }
      addEventListener(type: string, fn: (e: WsEventLike) => void) {
        (this.handlers[type] ??= []).push(fn);
      }
      private emit(type: string, e: WsEventLike) {
        for (const fn of this.handlers[type] ?? []) fn(e);
      }
      send() {}
      close() {}
    }
    let refused = 0;
    const client = createClient({
      url: "https://x.example",
      token: "stale",
      fetchImpl: async () => jsonResponse({ ok: true, result: 1 }),
      WebSocketImpl: RefusedWS as unknown as typeof WebSocket,
      onUnauthorized: () => refused++,
    });
    const err = await new Promise<{ error: string; code: string }>((resolve) => {
      client.subscribe("listNotes" as never, undefined, { onData: () => {}, onConnectionError: resolve });
    });
    expect(err.code).toBe("unauthorized");
    expect(refused).toBe(1);
    await new Promise((r) => setTimeout(r, 700)); // past the first reconnect backoff
    expect(opened).toBe(1);
    client.close();
  });

  describe("a token-less socket closed 4401 (the session cookie was refused)", () => {
    // Each socket plays the next scripted close reason (4401), or stays open on `null`.
    const scripted = (closes: (string | null)[]) => {
      const state = { opened: 0 };
      class ScriptedWS {
        static OPEN = 1;
        readyState = 0;
        private handlers: Record<string, ((e: WsEventLike) => void)[]> = {};
        constructor() {
          const reason = closes[state.opened++] ?? null;
          queueMicrotask(() => {
            this.readyState = 1;
            this.emit("open", {} as WsEventLike);
            if (reason !== null) this.emit("close", { code: 4401, reason });
          });
        }
        addEventListener(type: string, fn: (e: WsEventLike) => void) {
          (this.handlers[type] ??= []).push(fn);
        }
        private emit(type: string, e: WsEventLike) {
          for (const fn of this.handlers[type] ?? []) fn(e);
        }
        send() {}
        close() {}
      }
      return { state, WS: ScriptedWS as unknown as typeof WebSocket };
    };
    const run = async (closes: (string | null)[], cookieSession: boolean) => {
      const { state, WS } = scripted(closes);
      const counts = { refused: 0, errors: [] as { error: string; code: string }[] };
      const client = createClient({
        url: "https://x.example",
        fetchImpl: async () => jsonResponse({ ok: true, result: 1 }),
        WebSocketImpl: WS,
        cookieSession,
        onUnauthorized: () => counts.refused++,
      });
      client.subscribe("listNotes" as never, undefined, { onData: () => {}, onConnectionError: (e) => counts.errors.push(e) });
      await new Promise((r) => setTimeout(r, 900)); // past the first reconnect backoff
      return { client, state, counts };
    };

    test("without cookieSession, the Worker cleared a stale cookie: reconnect anonymously, nothing reported", async () => {
      const { client, state, counts } = await run(["invalid or expired token (cookie cleared)", null], false);
      expect(state.opened).toBe(2);
      expect(counts.refused).toBe(0);
      expect(counts.errors).toEqual([]);
      client.close();
    });

    test("with cookieSession, the Worker cleared it: the session is over, stay down, onUnauthorized", async () => {
      const { client, state, counts } = await run(["session revoked (cookie cleared)"], true);
      expect(state.opened).toBe(1);
      expect(counts.refused).toBe(1);
      expect(counts.errors).toEqual([{ error: "session revoked", code: "unauthorized" }]);
      // The app's sign-in route set a new cookie: setToken(undefined) brings the socket back.
      client.setToken(undefined);
      await new Promise((r) => setTimeout(r, 10));
      expect(state.opened).toBe(2);
      client.close();
    });

    test("with cookieSession, the DO closed an open socket and nothing rotated: final, never a silent anonymous socket", async () => {
      // The cookie expired with its token, or another tab signed out: a reconnect would carry no
      // cookie and come back ANONYMOUS, which the server cannot tell from a choice.
      const { client, state, counts } = await run(["session expired", null], true);
      expect(state.opened).toBe(1);
      expect(counts.refused).toBe(1);
      expect(counts.errors).toEqual([{ error: "session expired", code: "unauthorized" }]);
      client.close();
    });

    test("with cookieSession, a rotating answer moves the socket; a 4401 racing it waits for the call", async () => {
      // The DO closes the old socket while changePassword's answer is still on its way.
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const fetchImpl: FetchLike = async () => {
        await gate;
        return jsonResponse({ ok: true, result: { token: "t" } }, { headers: { "x-pramen-session-rotated": "1" } });
      };
      const { state, WS } = scripted(["session revoked", null]);
      let refused = 0;
      const client = createClient({ url: "https://x.example", fetchImpl, WebSocketImpl: WS, cookieSession: true, onUnauthorized: () => refused++ });
      client.subscribe("listNotes" as never, undefined, { onData: () => {} });
      const pending = client.call("changePassword" as never);
      await new Promise((r) => setTimeout(r, 20)); // the socket opened and was closed 4401
      expect(state.opened).toBe(1);
      release();
      await pending;
      await new Promise((r) => setTimeout(r, 900));
      expect(state.opened).toBe(2); // reconnected under the rotated cookie
      expect(refused).toBe(0);
      client.close();
    });

    test("with cookieSession, a rotating answer resets an open socket proactively", async () => {
      const fetchImpl: FetchLike = async () => jsonResponse({ ok: true, result: {} }, { headers: { "x-pramen-session-rotated": "1" } });
      const { state, WS } = scripted([null, null]);
      const client = createClient({ url: "https://x.example", fetchImpl, WebSocketImpl: WS, cookieSession: true });
      client.subscribe("listNotes" as never, undefined, { onData: () => {} });
      await new Promise((r) => setTimeout(r, 10));
      await client.call("refreshSession" as never);
      expect(state.opened).toBe(2);
      client.close();
    });
  });
});
