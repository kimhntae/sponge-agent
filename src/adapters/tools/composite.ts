import type { Tool, ToolCallHooks, ToolDefinition, ToolRegistry } from "../../contracts/tools/registry.js";
import { hookArgs } from "./hook-args.js";
import { PROBE_RESULT } from "./probe-result.js";

/**
 * What the composite assembles: `Tool` units (how sponge's own tools come, T-1516 — a tool never dispatches on
 * its own name) or whole registries (anything that lists and runs a tool set of its own).
 */
export type ToolSource = Tool | ToolRegistry;

type Catalog = {
  tools: ToolDefinition[];
  /** Tool name → what runs it. */
  owners: Map<string, ToolRegistry>;
};

/** One `Tool` seen as a registry, so the composite indexes both sources the same way. `executeProbe` is present only when the tool has one. */
export function registryOfTool(tool: Tool): ToolRegistry {
  const run = tool.executeProbe?.bind(tool);
  return {
    listTools: async () => [tool.definition],
    executeTool: (_name, input, signal, hooks) => tool.execute(input, signal, ...hookArgs(hooks)),
    ...(run ? { executeProbe: (_name: string, input: unknown, signal: AbortSignal, hooks?: ToolCallHooks) => run(input, signal, ...hookArgs(hooks)) } : {}),
  };
}

function isTool(source: ToolSource): source is Tool {
  return "definition" in source;
}

/**
 * Several tool sources behind one registry — the one place a tool name is mapped to what runs it. The catalog
 * (tool list and name → owner index) is built once, in `catalog()`: every source's tool list is fixed for its
 * instance, so there is nothing to rebuild, and `listTools()` only reads it. Two sources offering the same tool
 * name is an assembly error, not a choice: building the catalog throws, and every later call fails with the same
 * error, rather than one of the two tools disappearing without a word.
 */
export class CompositeToolRegistry implements ToolRegistry {
  private built: Promise<Catalog> | undefined;
  private readonly registries: readonly ToolRegistry[];

  constructor(sources: readonly ToolSource[]) {
    this.registries = sources.map((source) => (isTool(source) ? registryOfTool(source) : source));
  }

  async listTools(): Promise<ToolDefinition[]> {
    return [...(await this.catalog()).tools];
  }

  async executeTool(name: string, input: unknown, signal: AbortSignal, hooks?: ToolCallHooks): Promise<unknown> {
    const registry = await this.ownerOf(name);
    return registry.executeTool(name, input, signal, ...hookArgs(hooks));
  }

  /**
   * Probe execution: uses the owner's `executeProbe` if it implements one; otherwise **marks without
   * executing**. Not executing is the default, so a source that omits the implementation cannot leak into
   * execution.
   */
  async executeProbe(name: string, input: unknown, signal: AbortSignal, hooks?: ToolCallHooks): Promise<unknown> {
    const registry = await this.ownerOf(name);
    return registry.executeProbe ? registry.executeProbe(name, input, signal, ...hookArgs(hooks)) : PROBE_RESULT;
  }

  private async ownerOf(name: string): Promise<ToolRegistry> {
    const registry = (await this.catalog()).owners.get(name);
    if (!registry) {
      throw new Error(`CompositeToolRegistry: unknown tool "${name}" — no registry found for tool "${name}"`);
    }
    return registry;
  }

  /** The one place the catalog is built. Concurrent first calls share the same build. */
  private catalog(): Promise<Catalog> {
    this.built ??= this.buildCatalog();
    return this.built;
  }

  private async buildCatalog(): Promise<Catalog> {
    const tools: ToolDefinition[] = [];
    const owners = new Map<string, ToolRegistry>();
    for (const registry of this.registries) {
      for (const tool of await registry.listTools()) {
        if (owners.has(tool.name)) {
          throw new Error(`CompositeToolRegistry: tool "${tool.name}" is offered by two registries`);
        }
        owners.set(tool.name, registry);
        tools.push(tool);
      }
    }
    return { tools, owners };
  }
}
