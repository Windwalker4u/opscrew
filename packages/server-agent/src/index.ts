/**
 * `@opscrew/server-agent`: OpsCrew's read-only agent on the server, which streams logs and status
 * to the dashboard (ADR 0036).
 */
export { AGENT_SCRIPT, AGENT_VERSION } from "./generated/bundle";
export {
  type AgentMessage,
  AgentMessageSchema,
  type DashboardMessage,
  DashboardMessageSchema,
  ERROR_CODES,
  type ErrorCode,
  type ErrorMessage,
  LIMITS,
  type ParsedDashboardMessage,
  PROTOCOL_VERSION,
  parseDashboardMessage,
  protocolJsonSchema,
} from "./protocol";
