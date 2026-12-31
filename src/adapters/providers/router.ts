import type { AttemptExecutor, AttemptInput, AttemptOutput, PdfUnsentReason } from "../../contracts/execution.js";
import { RECEIVED_FILE_TOOL_NAME } from "../../contracts/sessions/received-file-view.js";
import type { TurnPdf } from "../../contracts/sessions/turn-pdf.js";
import { toolNamingFor } from "../../core/mcp/tool-name.js";
import { modelIdForProvider } from "../../core/models/model-ref.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import { resolveTools } from "./_common/api-executor.js";
import { withoutTurnPdf, withPdfLeftToTool } from "./_common/turn-pdf.js";
import { withoutTurnPictures } from "./_common/turn-pictures.js";

export type ProviderRoute = {
  provider: string;
  executor: AttemptExecutor;
  /** See `takesTurnPictures` of the provider descriptor. Absent: this route never gets the user's pictures. */
  takesTurnPictures?: true;
  /** See `turnPdf` of the provider descriptor. Absent: this route never gets the user's PDF. */
  turnPdf?: { readonly maxBytes: number };
};

export class ProviderRouter {
  constructor(
    private readonly routes: ProviderRoute[],
    private readonly logger?: StructuredLogger,
  ) {}

  /** Number of registered providers. If 0, no run can find an executor. */
  get providerCount(): number {
    return this.routes.length;
  }

  readonly execute: AttemptExecutor = async (input: AttemptInput): Promise<AttemptOutput> => {
    const route =
      this.routes.find((r) => r.provider === input.provider) ??
      (input.provider === "default" ? this.routes[0] : undefined);
    if (!route) {
      throw new Error(`No executor registered for provider: ${input.provider}`);
    }
    // The candidate string may carry `<provider>:` (a gateway profile id, an alias); the API wants the bare id.
    // The runtime keeps the original string for its trace and profile store.
    const routed = { ...input, model: modelIdForProvider(input.model, route.provider) };
    // Taken out here and not in each executor, so a provider added without picture support cannot drop them silently.
    const sighted = route.takesTurnPictures ? routed : withoutTurnPictures(routed);
    return route.executor(sighted.pdf === undefined ? sighted : await this.withinPdfLimit(route, sighted, sighted.pdf));
  };

  /** The attempt with its PDF only where this route reads one of that size: a provider may drop a larger one silently. */
  private async withinPdfLimit(route: ProviderRoute, input: AttemptInput, { size }: TurnPdf): Promise<AttemptInput> {
    if (route.turnPdf !== undefined && size <= route.turnPdf.maxBytes) return input;
    const fileId = route.turnPdf === undefined ? await fileIdToOpen(input) : undefined;
    const unseen = route.turnPdf === undefined ? "model-takes-none" : "refused-this-time";
    const reason: PdfUnsentReason = fileId === undefined ? unseen : "left-to-tool";
    this.logger?.info("provider.pdf_left_out", {
      provider: route.provider,
      model: input.model,
      sessionKey: input.sessionKey,
      reason,
      size,
    });
    return fileId === undefined ? withoutTurnPdf(input, unseen) : withPdfLeftToTool(input, fileId, toolNamingFor(route.provider));
  }
}

/**
 * The id this attempt's model can open the PDF by (T-2415), `undefined` when it cannot. Asked of the list the model is
 * offered, so a session that may not read the owner's files, or a run without tools, is never told of the tool.
 */
async function fileIdToOpen(input: AttemptInput): Promise<string | undefined> {
  if (input.pdfFileId === undefined) return undefined;
  const tools = (await resolveTools(input, {})?.listTools()) ?? [];
  return tools.some((tool) => tool.name === RECEIVED_FILE_TOOL_NAME) ? input.pdfFileId : undefined;
}
