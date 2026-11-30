import type { DocumentStage } from "./api";

/** What a processing document is doing, in plain words (GET /documents' stage). */
export const STAGE_LABELS: Record<DocumentStage, string> = {
  extracting: "Reading pages",
  finding_sections: "Finding sections",
  embedding: "Preparing for questions",
};

export function stageLabel(stage: DocumentStage | null): string {
  return (stage && STAGE_LABELS[stage]) || "Processing";
}
