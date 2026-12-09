# Observability

What the server records about the wait between a user sending a prompt and seeing the first token. Every phase of
that wait has one boundary here, so a slow turn can be attributed to a phase instead of a suspect.

## Turn timing boundaries

All server phases share the session's monotonic clock and its trace: the drain annotates `session.id` on every span
in the turn, so phases line up by trace ID instead of by subtracting a browser clock from a server clock.

| Boundary | Span | What it answers |
| --- | --- | --- |
| Location build | `Location.build` | The layer build of a Location, and whether this request was the cold one. A retained Location never rebuilds, so the span exists only on a cache miss; `location.directory` and `location.workspace_id` name the target. |
| Plugin readiness | `SessionPrompt.awaitPluginActivation` | How long a request waited before plugin-provided hooks, skills, tools and the model catalog could be read. This is the wait a cold Location introduces and the one that cannot be skipped: an early request would see an empty registry. |
| Prompt preparation | `SessionPrompt.prepare` with `PluginHooks`, `SessionPrompt.materializeAttachment`, skill preparation, `SessionInbox.admit` | Cost after readiness: prompt hooks, attachment materialization, skill injection and admission. |
| Local runner | `SessionRunner.drain`, `SessionRunner.prepareContext`, `SessionModelRequest.prepare`, `SessionStep.attempt` | Queueing and request assembly, i.e. admission → request ready. |
| Transport | `AI.http.execute` | Request send → first response from the provider, with `http.response.status_code`. The executor resolves once response headers exist, so body streaming is not part of this span. |
| First output | `SessionStep.attempt` attributes | `opencode.llm.first_output_ms` (first output of any kind, kept for compatibility), plus `opencode.llm.first_text_ms`, `opencode.llm.first_reasoning_ms` and `opencode.llm.first_tool_call_ms`. A kind's attribute is absent when the step never produced that kind. |
| Tool execution | `Tool.execute` | `gen_ai.tool.name` and `gen_ai.tool.call.id`: one span per tool run, so a step's tool time separates from its model time. Durable tool parts additionally carry `time.ran` / `time.completed`. |

Spans are exported through the OTLP exporter in `packages/util/src/observability/otlp.ts` when a collector endpoint is
configured. `script/session-efficiency.ts` reads only durable session parts, so it reports wall, stream, settle, gaps,
tokens and tool durations; the boundaries above are what explain the parts it cannot see.

Deliberately not measured on the server: the composer's catalog hold and first-text paint happen in the app before or
after the request, and prompt or attachment content is never recorded on a span.

## Decisions

- **A compatible metric instead of a renamed one.** `opencode.llm.first_output_ms` keeps its meaning — the first event
  classified as output, whether text, reasoning or a tool call — and the per-kind attributes are additive. Renaming it
  would silently change every existing dashboard at once.
- **Span boundaries, not durable timestamps.** Durable events record only irreducible facts, so a diagnostic timestamp
  per phase would ride along in replay, compaction and the wire contract forever. Timing stays in spans, which exist
  only when tracing is enabled.
- **The HTTP span stops at response headers.** Body arrival is already visible as the step's first LLM event, so a span
  covering the whole stream would duplicate the step's timing and blur connection reuse. Headers-first keeps "provider
  wait" separate from "generation".
- **`Location.build` presence is the cold signal.** No extra cold/warm flag: `LayerMap` retains built entries, so a
  warm request simply has no build span to attribute. Adding a flag would need a second source of truth for the same
  fact.
- **Readiness is measured, never shortened.** `SessionPrompt.awaitPluginActivation` times the wait; it does not give
  anyone a reason to skip it. The service comment on `Plugin.awaitActivation` is the contract: a cold Location that
  admits early work loses plugin-shaped admission, context, model and tool behaviour.
