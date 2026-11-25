/**
 * Re-exports Cortex Profile capability boundary schema & runtime evaluators
 * from the self-contained `cortex-profile-settings.js` extension so both Core
 * routes and isolated tests share one single source of truth.
 */
export {
  PROFILE_BOUNDARY_TOOL_MODES,
  PROFILE_SPECIALTY_MAX_CHARS,
  READ_ONLY_ALLOWED_TOOLS,
  SHELL_TOOL_NAMES,
  defaultProfileBoundary,
  evaluateToolCallAgainstBoundary,
  extractCommandTokens,
  getDutyPolicyStatus,
  isDefaultProfileBoundary,
  normalizeProfileBoundary,
  renderBoundaryPromptSection,
} from './extensions/cortex-profile-settings.js';
