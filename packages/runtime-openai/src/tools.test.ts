import type { BuiltinTool } from "@opscrew/contracts";
import { builtinToolSchemas } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { toolDefinitionsFor } from "./tools";

// The executors, the Bash resolution and the Bash environment live in `@opscrew/core` and are
// tested there (packages/core/src/agent-tools.test.ts); this file covers the OpenAI mapping only.

describe("toolDefinitionsFor", () => {
  it("builds function tool schemas with DefaultToolPolicy parameter names", () => {
    const defs = toolDefinitionsFor(["Read", "Glob", "Grep", "Edit", "Write", "Bash"]);
    expect(defs.map((d) => d.name)).toEqual(["Read", "Glob", "Grep", "Edit", "Write", "Bash"]);
    for (const def of defs) {
      expect(def.type).toBe("function");
      expect(def.strict).toBe(false);
    }
    const byName = Object.fromEntries(defs.map((d) => [d.name, d.parameters]));
    expect(byName.Read?.required).toEqual(["file_path"]);
    expect(byName.Write?.required).toEqual(["file_path", "content"]);
    expect(byName.Edit?.required).toEqual(["file_path", "old_string", "new_string"]);
    expect(byName.Glob?.required).toEqual(["pattern"]);
    expect(byName.Grep?.required).toEqual(["pattern"]);
    expect(byName.Bash?.required).toEqual(["command"]);
  });

  it("maps core's neutral schemas to function tools without keeping a copy", () => {
    const builtins: BuiltinTool[] = ["Read", "Glob", "Grep"];
    expect(toolDefinitionsFor(builtins)).toEqual(
      builtinToolSchemas(builtins).map((schema) => ({
        type: "function",
        strict: false,
        ...schema,
      })),
    );
  });
});
