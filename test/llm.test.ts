// The model boundary is tested against a fake Responses API, so the loop's
// bookkeeping (what gets fed back, which events fire, when the budget runs out)
// is verified without a network call.
import test from "node:test";
import assert from "node:assert/strict";
import type OpenAI from "openai";
import { createLlm, type TurnEvent } from "../src/llm.js";

const USAGE = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };

function message(text: string, usage = USAGE) {
  return { output: [{ type: "message" }], output_text: text, usage };
}

function functionCall(name: string, callId: string, args: object, usage = USAGE) {
  return {
    output: [
      {
        type: "function_call",
        name,
        call_id: callId,
        arguments: JSON.stringify(args),
      },
    ],
    output_text: "",
    usage,
  };
}

/** A client that replays canned responses and keeps every request it saw. */
function fakeClient(responses: unknown[]) {
  const requests: Array<Record<string, unknown>> = [];
  const signals: Array<AbortSignal | undefined> = [];
  let next = 0;

  const client = {
    responses: {
      create: async (
        request: Record<string, unknown>,
        options?: { signal?: AbortSignal }
      ) => {
        requests.push(request);
        signals.push(options?.signal);
        const response = responses[next++];
        if (!response) throw new Error("the loop asked for one response too many");
        return response;
      },
    },
  } as unknown as OpenAI;

  return { client, requests, signals };
}

const isAbortError = (err: unknown): boolean =>
  err instanceof Error && err.name === "AbortError";

test("useTools false sends no tools to the model", async () => {
  const { client, requests } = fakeClient([message("a direct answer")]);

  const result = await createLlm(client, "test-model").turn({
    instructions: "sys",
    input: [{ role: "user", content: "hello" }],
    search: async () => [],
    toolDescription: "search",
    maxSteps: 1,
    useTools: false,
  });

  assert.equal(result.text, "a direct answer");
  assert.deepEqual(requests[0].tools, []);
});

test("a reasoning 400 is retried once without the reasoning option", async () => {
  const requests: Array<Record<string, unknown>> = [];
  let next = 0;
  const client = {
    responses: {
      create: async (request: Record<string, unknown>) => {
        requests.push(request);
        if (next++ === 0) {
          const err = new Error("Unsupported parameter: reasoning") as Error & {
            status?: number;
          };
          err.status = 400;
          throw err;
        }
        return message("answer");
      },
    },
  } as unknown as OpenAI;

  const events: TurnEvent[] = [];
  const result = await createLlm(client, "test-model").turn({
    instructions: "sys",
    input: [{ role: "user", content: "hello" }],
    search: async () => [],
    toolDescription: "search",
    maxSteps: 1,
    onEvent: (event) => events.push(event),
  });

  assert.equal(result.text, "answer");
  assert.equal(requests.length, 2);
  assert.ok("reasoning" in requests[0]);
  assert.ok(!("reasoning" in requests[1]));
  assert.ok(
    events.some(
      (e) => e.type === "llm" && e.call.label === "answer (no reasoning)"
    )
  );
  // S5/F4: the retry is one logical model call. The fallback must not emit a
  // synthetic llm event on top of the real one — that double-counted trace
  // rows and modelCalls.
  assert.equal(
    events.filter((e) => e.type === "llm").length,
    1,
    "one model call must emit exactly one llm event"
  );
});

test("a non-reasoning 400 is not retried", async () => {
  let calls = 0;
  const client = {
    responses: {
      create: async () => {
        calls++;
        const err = new Error("bad api key") as Error & { status?: number };
        err.status = 400;
        throw err;
      },
    },
  } as unknown as OpenAI;

  await assert.rejects(
    createLlm(client, "test-model").structured({
      name: "x",
      schema: { type: "object", properties: {}, required: [] },
      instructions: "sys",
      input: "in",
    }),
    /bad api key/
  );
  assert.equal(calls, 1);
});

test("a failing reasoning retry propagates", async () => {
  let calls = 0;
  const client = {
    responses: {
      create: async () => {
        calls++;
        const err = new Error("reasoning unsupported") as Error & {
          status?: number;
        };
        err.status = 400;
        throw err;
      },
    },
  } as unknown as OpenAI;

  await assert.rejects(
    createLlm(client, "test-model").structured({
      name: "x",
      schema: { type: "object", properties: {}, required: [] },
      instructions: "sys",
      input: "in",
    }),
    /reasoning unsupported/
  );
  assert.equal(calls, 2);
});

test("structured parses the JSON answer and reports usage", async () => {
  const { client, requests } = fakeClient([
    {
      output: [{ type: "message" }],
      output_text: JSON.stringify({ claims: [{ subject: "Neon" }] }),
      usage: USAGE,
    },
  ]);

  const result = await createLlm(client, "test-model").structured<{
    claims: Array<{ subject: string }>;
  }>({
    name: "claims",
    schema: { type: "object" },
    instructions: "Extract claims.",
    input: "Neon has a free tier.",
  });

  assert.equal(result.data.claims[0].subject, "Neon");
  assert.deepEqual(result.usage, { prompt: 10, completion: 5, total: 15 });

  const request = requests[0];
  assert.equal(request.model, "test-model");
  assert.deepEqual(request.text, {
    format: {
      type: "json_schema",
      name: "claims",
      schema: { type: "object" },
      strict: true,
    },
  });
});

test("turn returns the answer when the model calls no tools", async () => {
  const { client } = fakeClient([message("It is 42.")]);
  const events: TurnEvent[] = [];

  const result = await createLlm(client, "test-model").turn({
    instructions: "Be brief.",
    input: [{ role: "user", content: "What is the answer?" }],
    search: async () => [],
    toolDescription: "Search the web.",
    maxSteps: 3,
    onEvent: (event) => events.push(event),
  });

  assert.deepEqual(result, { text: "It is 42.", stopReason: "answered" });
  assert.deepEqual(events.map((event) => event.type), ["step", "llm"]);
});

test("turn runs a search and feeds the result back before answering", async () => {
  const { client, requests } = fakeClient([
    functionCall("web_search", "call_1", { query: "neon pricing" }),
    message("Neon's free tier is 512 MB."),
  ]);
  const queries: string[] = [];
  const events: TurnEvent[] = [];

  const result = await createLlm(client, "test-model").turn({
    instructions: "Be brief.",
    input: [{ role: "user", content: "Neon free tier?" }],
    search: async (query) => {
      queries.push(query);
      return [
        { title: "Neon", url: "https://neon.com/pricing", content: "512 MB" },
      ];
    },
    toolDescription: "Search the web.",
    maxSteps: 3,
    onEvent: (event) => events.push(event),
  });

  assert.deepEqual(result, { text: "Neon's free tier is 512 MB.", stopReason: "answered" });
  assert.deepEqual(queries, ["neon pricing"]);

  // The model's own call and the tool's output must both be in the next input,
  // or the second response has no idea what it searched for.
  const secondInput = requests[1].input as Array<Record<string, unknown>>;
  assert.equal(
    secondInput[0].role,
    "user",
    "the original prompt stays at the front"
  );
  assert.equal(secondInput[1].type, "function_call");
  const output = secondInput[2] as { type: string; call_id: string; output: string };
  assert.equal(output.type, "function_call_output");
  assert.equal(output.call_id, "call_1");
  assert.deepEqual(JSON.parse(output.output), [
    { title: "Neon", url: "https://neon.com/pricing", content: "512 MB" },
  ]);

  assert.deepEqual(events.map((event) => event.type), [
    "step",
    "llm",
    "tool",
    "step",
    "llm",
  ]);
});

test("turn reports budget when a tool call is still pending at the step bound", async () => {
  const { client } = fakeClient([
    functionCall("web_search", "call_1", { query: "anything" }),
  ]);

  const result = await createLlm(client, "test-model").turn({
    instructions: "Be brief.",
    input: [{ role: "user", content: "Search please." }],
    search: async () => [],
    toolDescription: "Search the web.",
    maxSteps: 1,
  });

  assert.deepEqual(result, { text: "", stopReason: "budget" });
});

test("a missing usage block is reported as zeros, not dropped", async () => {
  const { client, requests } = fakeClient([
    { output: [{ type: "message" }], output_text: "ok" },
  ]);
  const events: TurnEvent[] = [];

  await createLlm(client, "test-model").turn({
    instructions: "Be brief.",
    input: [{ role: "user", content: "Hi." }],
    search: async () => [],
    toolDescription: "Search the web.",
    maxSteps: 1,
    onEvent: (event) => events.push(event),
  });

  const call = events.find((event) => event.type === "llm");
  assert.ok(call && call.type === "llm");
  assert.deepEqual(call.call.usage, { prompt: 0, completion: 0, total: 0 });
  assert.equal(requests[0].reasoning && (requests[0].reasoning as { effort: string }).effort, "low");
});

// --- S5 / F4: abort + timeout threading ---------------------------------------

test("the caller signal reaches the SDK call and aborting it rejects promptly", async () => {
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  const client = {
    responses: {
      create: async (
        _request: Record<string, unknown>,
        options?: { signal?: AbortSignal }
      ) => {
        markStarted();
        const signal = options?.signal;
        assert.ok(signal, "the adapter must hand the SDK a signal");
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      },
    },
  } as unknown as OpenAI;

  const controller = new AbortController();
  const call = createLlm(client, "test-model").structured({
    name: "x",
    schema: { type: "object", properties: {}, required: [] },
    instructions: "sys",
    input: "in",
    signal: controller.signal,
  });
  await started;
  controller.abort();
  await assert.rejects(call, isAbortError);
});

test("the per-call timeout cuts off a hung model call without a caller abort", async () => {
  const client = {
    responses: {
      create: async (
        _request: Record<string, unknown>,
        options?: { signal?: AbortSignal }
      ) => {
        const signal = options?.signal;
        assert.ok(signal, "the adapter must hand the SDK a signal");
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      },
    },
  } as unknown as OpenAI;

  await assert.rejects(
    createLlm(client, "test-model", { timeoutMs: 20 }).structured({
      name: "x",
      schema: { type: "object", properties: {}, required: [] },
      instructions: "sys",
      input: "in",
    }),
    (err: unknown) => err instanceof Error && err.name === "TimeoutError"
  );
});

test("a throwing search is fed back as a tool error and the loop recovers (D1)", async () => {
  const { client, requests } = fakeClient([
    functionCall("web_search", "call_1", { query: "neon pricing" }),
    functionCall("web_search", "call_2", { query: "neon free tier" }),
    message("Recovered answer."),
  ]);
  let searches = 0;
  const events: TurnEvent[] = [];

  const result = await createLlm(client, "test-model").turn({
    instructions: "Be brief.",
    input: [{ role: "user", content: "Neon free tier?" }],
    search: async () => {
      searches++;
      if (searches === 1) throw new Error("tavily down");
      return [
        { title: "Neon", url: "https://neon.com/pricing", content: "512 MB" },
      ];
    },
    toolDescription: "Search the web.",
    maxSteps: 5,
    onEvent: (event) => events.push(event),
  });

  assert.deepEqual(result, { text: "Recovered answer.", stopReason: "answered" });
  assert.equal(searches, 2);

  // The model saw the failure as a tool observation, not a dead turn.
  const secondInput = requests[1].input as Array<Record<string, unknown>>;
  const toolOutput = secondInput.find(
    (item) => item.type === "function_call_output" && item.call_id === "call_1"
  ) as { output: string } | undefined;
  assert.ok(toolOutput, "no tool output was fed back for the failed search");
  assert.match(toolOutput.output, /error/i);
  assert.match(toolOutput.output, /tavily down/);

  const toolEvent = events.find((e) => e.type === "tool");
  assert.ok(toolEvent && toolEvent.type === "tool");
  assert.equal(toolEvent.call.results.length, 0);
  assert.match(toolEvent.call.error ?? "", /tavily down/);
});

test("a search that always throws exhausts the budget instead of throwing (D1)", async () => {
  const { client } = fakeClient([
    functionCall("web_search", "call_1", { query: "anything" }),
    functionCall("web_search", "call_2", { query: "anything again" }),
  ]);

  const result = await createLlm(client, "test-model").turn({
    instructions: "Be brief.",
    input: [{ role: "user", content: "Search please." }],
    search: async () => {
      throw new Error("tavily down");
    },
    toolDescription: "Search the web.",
    maxSteps: 2,
  });

  assert.deepEqual(result, { text: "", stopReason: "budget" });
});

test("aborting during a search rejects the turn instead of becoming a tool error", async () => {
  const { client } = fakeClient([
    functionCall("web_search", "call_1", { query: "neon pricing" }),
  ]);
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  const controller = new AbortController();

  const call = createLlm(client, "test-model").turn({
    instructions: "Be brief.",
    input: [{ role: "user", content: "Neon free tier?" }],
    search: async (_query, signal) => {
      markStarted();
      assert.ok(signal, "the loop must hand its signal to search");
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
    },
    toolDescription: "Search the web.",
    maxSteps: 3,
    signal: controller.signal,
  });
  await started;
  controller.abort();
  await assert.rejects(call, isAbortError);
});
