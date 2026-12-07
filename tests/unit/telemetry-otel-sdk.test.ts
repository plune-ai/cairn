import { describe, it, expect } from "vitest";
import { trace } from "@opentelemetry/api";
import { NodeSDK, tracing } from "@opentelemetry/sdk-node";

// The other telemetry tests mock `@opentelemetry/sdk-node`. This one loads the installed package (the optional
// peer range in package.json) and drives it the way `initTelemetry` does: `new NodeSDK({ spanProcessors })`,
// `start()`, the processor's `forceFlush()`, `shutdown()`. The exporter is in memory, so nothing goes to the network.
describe("telemetry · @opentelemetry/sdk-node as installed", () => {
  it("starts with a span processor, exports a span through it and shuts down", async () => {
    const exporter = new tracing.InMemorySpanExporter();
    const processor = new tracing.SimpleSpanProcessor(exporter);
    const sdk = new NodeSDK({ spanProcessors: [processor] });
    sdk.start();
    try {
      trace.getTracer("cairn-test").startSpan("probe").end();
      await processor.forceFlush(); // the export waits for the SDK's async resource; shutdown() empties the exporter
      expect(exporter.getFinishedSpans().map((s) => s.name)).toEqual(["probe"]);
    } finally {
      await sdk.shutdown();
    }
  });
});
