import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { openWorkflowClaudeProxy, workflowClaudeRoute } from "./WorkflowClaudeProxy.ts";
import { listenWorkflowProvider } from "./WorkflowProviderProxy.ts";

interface SendOptions {
  readonly path?: string;
  readonly model?: string;
  readonly bearer?: string;
}

const sendToListener = (port: number, permit: string, options: SendOptions = {}) =>
  Effect.promise(() =>
    // @effect-diagnostics-next-line globalFetchInEffect:off - Exercise the native loopback listener directly.
    fetch(`http://127.0.0.1:${port}${options.path ?? "/v1/messages?beta=true"}`, {
      method: "POST",
      headers: {
        "x-api-key": permit,
        ...(options.bearer ? { authorization: `Bearer ${options.bearer}` } : {}),
        "anthropic-version": "2023-06-01",
        "x-claude-code-session-id": "session",
        cookie: "guest-cookie",
      },
      body: `{"model":"${options.model ?? "claude-opus-5-5"}"}`,
    }),
  );

it.live("routes each workflow Claude permit to its own session through the relay pass", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const forwarded: Array<{ url: string; headers: Headers }> = [];
      const listener = yield* Effect.acquireRelease(
        Effect.promise(() =>
          listenWorkflowProvider(workflowClaudeRoute, 0, async (url, init) => {
            forwarded.push({ url: String(url), headers: new Headers(init?.headers) });
            return new Response('{"type":"message"}', {
              headers: {
                "content-type": "application/json",
                "request-id": "req",
                "set-cookie": "x",
              },
            });
          }),
        ),
        (opened) => Effect.sync(opened.close),
      );
      let firstAuthorized = true;
      const open = (pass: () => string | undefined) =>
        openWorkflowClaudeProxy(
          async () => pass(),
          "https://relay.example",
          () => Promise.resolve(listener),
        );
      const first = yield* open(() => (firstAuthorized ? "first-pass" : undefined));
      const second = yield* open(() => "second-pass");
      for (const session of [first, second]) {
        session.bindPeer(async () => true);
        session.activate();
      }
      const send = (permit: string, options?: SendOptions) =>
        sendToListener(listener.port, permit, options);

      const response = yield* send(second.permit);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("request-id"), "req");
      assert.isNull(response.headers.get("set-cookie"));
      assert.deepEqual(
        forwarded.map(({ url, headers }) => [
          url,
          headers.get("x-api-key"),
          headers.get("anthropic-version"),
          headers.get("x-claude-code-session-id"),
          headers.get("cookie"),
        ]),
        [
          [
            "https://relay.example/v1/vm-inference/claude/v1/messages?beta=true",
            "second-pass",
            "2023-06-01",
            "session",
            null,
          ],
        ],
      );
      assert.equal((yield* send(first.permit, { path: "/v1/messages/count_tokens" })).status, 200);
      assert.equal(forwarded[1]?.headers.get("x-api-key"), "first-pass");
      assert.equal((yield* send(first.permit, { model: "claude-haiku-5-5" })).status, 200);
      assert.equal((yield* send(first.permit, { path: "/v1/models" })).status, 404);
      assert.equal((yield* send(first.permit, { model: "gpt-6-astra" })).status, 400);
      assert.equal((yield* send(first.permit, { bearer: second.permit })).status, 401);
      assert.equal((yield* send("copied-permit")).status, 401);
      firstAuthorized = false;
      assert.equal((yield* send(first.permit)).status, 401);
      firstAuthorized = true;
      first.revoke();
      assert.equal((yield* send(first.permit)).status, 401);
      assert.equal((yield* send(second.permit)).status, 200);
      assert.equal(forwarded.length, 4);
    }),
  ),
);
