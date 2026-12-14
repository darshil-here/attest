// The model boundary. Everything that talks to the Responses API does it here,
// so callers deal in "a turn with the search tool" and "a structured answer",
// not SDK shapes. The loop emits events as they happen; callers decide how to
// print them and what to trace, which keeps this module free of both.
import type OpenAI from "openai";
import type { SearchFn, SearchResult } from "./search.js";

export type Usage = { prompt: number; completion: number; total: number };

/** How a turn ended. "budget" means the step bound ran out without an answer. */
export type StopReason = "answered" | "budget";

export type LlmCall = {
  /** What the call was for: "answer", "claims", "extract". Shown in the trace. */
  label: string;
  /** Loop step, or null for a one-shot call outside the loop. */
  step: number | null;
  ms: number;
  usage: Usage;
};

export type ToolCall = {
  step: number;
  name: string;
  args: unknown;
  ms: number;
  results: SearchResult[];
  /** Set when the tool failed and the error was fed back to the model as an
   * observation instead (S5/D1); `results` is then empty. */
  error?: string;
};

export type TurnEvent =
  | { type: "step"; step: number; items: number }
  | { type: "llm"; call: LlmCall }
  | { type: "tool"; call: ToolCall };

export type PromptMessage = { role: "developer" | "user"; content: string };

export type StructuredRequest = {
  /** Schema name the API requires; also names the output shape in traces. */
  name: string;
  schema: Record<string, unknown>;
  instructions: string;
  input: string;
  /** The caller's abort signal (e.g. web Stop). Composed with the per-call
   * timeout by the adapter; aborting rejects promptly with its reason. */
  signal?: AbortSignal;
};

export type TurnRequest = {
  instructions: string;
  input: PromptMessage[];
  search: SearchFn;
  /** What the single web_search tool is for, phrased for this caller's turn. */
  toolDescription: string;
  maxSteps: number;
  /** False removes the tool entirely. Used when a re-check already found
   * everything unverified, so there is nothing left for another search. */
  useTools?: boolean;
  onEvent?: (event: TurnEvent) => void;
  /** The caller's abort signal, handed to every model call and to `search`.
   * Aborting rejects the turn promptly instead of waiting out the in-flight
   * round-trip; it is never converted into a tool error. */
  signal?: AbortSignal;
};

export type TurnResult = { text: string; stopReason: StopReason };

/**
 * The model boundary. Failure contract (S5/F4), identical for both methods:
 *
 * - Rejects when the model call fails, when the per-call timeout fires, or
 *   when the caller's signal aborts (the rejection carries the signal's
 *   reason: AbortError for a caller abort, TimeoutError for the bound).
 *   Nothing model-shaped is swallowed here; callers decide what a rejection
 *   means (the critic keeps its answer, the ledger traces an error, the
 *   Turn fails) — except that a caller abort must never be swallowed, and
 *   the Turn rethrows it so an aborted turn records nothing durable.
 * - `turn` additionally never rejects for a *search* failure: search errors
 *   are fed back to the model as a tool error observation and the loop
 *   continues within `maxSteps` (D1). A caller abort during search still
 *   rejects, promptly, rather than spending another step.
 */
export interface Llm {
  structured<T>(request: StructuredRequest): Promise<{ data: T; usage: Usage }>;
  turn(request: TurnRequest): Promise<TurnResult>;
}

export const DEFAULT_LLM_TIMEOUT_MS = 120_000;

/** Compose the caller's signal with this call's timeout at the adapter seam,
 * so one hung round-trip can neither outlive a Stop nor hang forever. */
function withTimeout(
  signal: AbortSignal | undefined,
  timeoutMs: number
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

type SdkUsage = {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
};

function toUsage(usage: SdkUsage | undefined): Usage {
  // A missing usage block is a real absence, not zero: the trace shows zeros so
  // an untracked call is visible instead of silently priced at nothing.
  return {
    prompt: usage?.input_tokens ?? 0,
    completion: usage?.output_tokens ?? 0,
    total: usage?.total_tokens ?? 0,
  };
}

function searchTool(description: string): OpenAI.Responses.FunctionTool {
  return {
    type: "function",
    name: "web_search",
    description,
    parameters: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
      additionalProperties: false,
    },
    strict: false,
  };
}

type CreateParams = OpenAI.Responses.ResponseCreateParamsNonStreaming;
type CreateResponse = OpenAI.Responses.Response;

function isReasoningError(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  const text = err instanceof Error ? err.message : String(err);
  return status === 400 && /reasoning/i.test(text);
}

/**
 * A non-reasoning model slug rejects `reasoning` with a 400. Retry once without
 * it rather than keeping a list of slugs that support it — the API tells us.
 */
async function createWithFallback(
  client: OpenAI,
  params: CreateParams,
  signal: AbortSignal,
  onFallback?: () => void
): Promise<CreateResponse> {
  try {
    return await client.responses.create(params, { signal });
  } catch (err) {
    if (!isReasoningError(err)) throw err;
    const { reasoning: _unused, ...withoutReasoning } = params;
    onFallback?.();
    return client.responses.create(withoutReasoning as CreateParams, { signal });
  }
}

class ModelLlm implements Llm {
  constructor(
    private readonly client: OpenAI,
    private readonly model: string,
    private readonly timeoutMs: number = DEFAULT_LLM_TIMEOUT_MS
  ) {}

  async structured<T>(
    request: StructuredRequest
  ): Promise<{ data: T; usage: Usage }> {
    const response = await createWithFallback(
      this.client,
      {
        model: this.model,
        instructions: request.instructions,
        input: request.input,
        text: {
          format: {
            type: "json_schema",
            name: request.name,
            schema: request.schema,
            strict: true,
          },
        },
      },
      withTimeout(request.signal, this.timeoutMs)
    );

    return {
      data: JSON.parse(response.output_text) as T,
      usage: toUsage(response.usage),
    };
  }

  async turn(request: TurnRequest): Promise<TurnResult> {
    const emit = request.onEvent ?? (() => {});
    const tools =
      request.useTools === false ? [] : [searchTool(request.toolDescription)];
    const input: OpenAI.Responses.ResponseInputItem[] = request.input.map(
      (message) => ({ role: message.role, content: message.content })
    );

    for (let step = 0; step < request.maxSteps; step++) {
      request.signal?.throwIfAborted();
      emit({ type: "step", step, items: input.length });

      const started = performance.now();
      // The reasoning fallback is still one logical model call: note it for
      // the label, but emit exactly one `llm` event below (S5/F4). Emitting
      // a synthetic event for the retry double-counted trace rows and
      // modelCalls.
      let usedFallback = false;
      const response = await createWithFallback(
        this.client,
        {
          model: this.model,
          instructions: request.instructions,
          input,
          tools,
          reasoning: { effort: "low" },
        },
        withTimeout(request.signal, this.timeoutMs),
        () => {
          usedFallback = true;
        }
      );
      const calls = response.output.filter(
        (item): item is OpenAI.Responses.ResponseFunctionToolCall =>
          item.type === "function_call"
      );

      emit({
        type: "llm",
        call: {
          label: usedFallback ? "answer (no reasoning)" : "answer",
          step,
          ms: performance.now() - started,
          usage: toUsage(response.usage),
        },
      });

      if (calls.length === 0) {
        return { text: response.output_text, stopReason: "answered" };
      }

      // Feed the model's own output back so it can see its reasoning and calls.
      input.push(...(response.output as OpenAI.Responses.ResponseInputItem[]));

      for (const call of calls) {
        const args = JSON.parse(call.arguments) as { query?: string };
        const toolStarted = performance.now();
        let results: SearchResult[] = [];
        let error: string | undefined;
        try {
          results = await request.search(args.query ?? "", request.signal);
          // A search that ignores the signal and returns anyway must not
          // let an aborted turn spend more steps.
          request.signal?.throwIfAborted();
        } catch (err) {
          // D1: an ordinary search failure is a tool error the model can
          // react to (retry, rephrase, or answer from what it has) within
          // the step budget — it must not kill the Turn. A caller abort is
          // not a tool result: propagate it so Stop settles promptly.
          if (request.signal?.aborted) throw err;
          error = err instanceof Error ? err.message : String(err);
        }
        const toolCall: ToolCall = {
          step,
          name: call.name,
          args,
          ms: performance.now() - toolStarted,
          results,
          ...(error === undefined ? {} : { error }),
        };

        emit({ type: "tool", call: toolCall });
        input.push({
          type: "function_call_output",
          call_id: call.call_id,
          output:
            error === undefined
              ? JSON.stringify(results)
              : JSON.stringify({ error: `${call.name} failed: ${error}` }),
        });
      }
    }

    return { text: "", stopReason: "budget" };
  }
}

export function createLlm(
  client: OpenAI,
  model: string,
  options: { timeoutMs?: number } = {}
): Llm {
  return new ModelLlm(
    client,
    model,
    options.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS
  );
}
