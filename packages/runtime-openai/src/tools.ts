import type { BuiltinTool } from "@opscrew/contracts";
import { builtinToolSchemas } from "@opscrew/core";
import type { FunctionTool } from "openai/resources/responses/responses";

/**
 * Returns OpenAI function tool definitions (`strict: false`) for the enabled built-in tools,
 * mapped from `@opscrew/core`'s neutral schemas. The tools themselves run through core's
 * `executeBuiltinTool`.
 */
export function toolDefinitionsFor(builtins: readonly BuiltinTool[]): FunctionTool[] {
  return builtinToolSchemas(builtins).map(
    (schema): FunctionTool => ({
      type: "function",
      name: schema.name,
      description: schema.description,
      strict: false,
      parameters: schema.parameters,
    }),
  );
}
