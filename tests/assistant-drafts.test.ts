import { APICallError, UnsupportedFunctionalityError } from "ai";
import { describe, expect, it } from "vitest";
import { classifyError } from "@/lib/assistant/run-turn";

// A draft is saved by the propose_* tools (tests/assistant-draft-tools.test.ts);
// no request writes one any more. What stays here: a model that rejects
// structured output is told apart from a tool-schema error.

describe("structured output not supported", () => {
  const badRequest = (body: string) =>
    new APICallError({
      message: "Bad Request",
      url: "https://llm.example.invalid/v1",
      requestBodyValues: {},
      statusCode: 400,
      responseBody: body,
    });

  it.each([
    [
      "a response_format the endpoint rejects",
      badRequest(
        '{"error":{"message":"response_format type json_schema is not supported by this model"}}'
      ),
    ],
    [
      "a model without structured outputs",
      badRequest(
        '{"error":{"message":"This model does not support structured outputs"}}'
      ),
    ],
    [
      "an unsupported JSON mode",
      badRequest('{"error":{"message":"JSON mode is not supported"}}'),
    ],
    [
      "the SDK refusing the response format",
      new UnsupportedFunctionalityError({
        functionality: "responseFormat with a JSON schema",
      }),
    ],
  ])("%s is assistant.model_no_drafts", (_name, error) => {
    expect(classifyError(error, { phase: "draft" })).toBe(
      "assistant.model_no_drafts"
    );
    // A turn sends no response format: the same error there is no draft
    // problem.
    expect(classifyError(error)).toBe("assistant.failed");
    expect(classifyError(error, { phase: "turn" })).toBe("assistant.failed");
  });

  it("a tool-schema 400 stays assistant.failed", () => {
    expect(
      classifyError(
        badRequest(
          '{"error":{"message":"tools[0].input_schema: unsupported keyword"}}'
        )
      )
    ).toBe("assistant.failed");
  });
});
