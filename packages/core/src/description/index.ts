export { PRDescriptionOutputSchema, DiagramSchema } from "./schema.js";
export type { PRDescriptionOutput, DescriptionDiagram } from "./schema.js";
export {
  generatePRDescription,
  shouldGenerateDescription,
  formatDescription,
  renderDescription,
  DescriptionTooLongError,
  markDiffIncomplete,
  isDiffIncomplete,
} from "./generate.js";
export type { GenerateDescriptionResult, RenderedDescription } from "./generate.js";
export { renderBriefingBlocks, validateBriefing, fitBriefingBlocks } from "./briefing.js";
export type { BriefingBlock, BriefingSection } from "./briefing.js";
export type { DiagramFormat } from "./diagram.js";
export { classifyDescription, authorIntentText } from "./ownership.js";
export type { DescriptionOwnership, DescriptionStamp } from "./ownership.js";
