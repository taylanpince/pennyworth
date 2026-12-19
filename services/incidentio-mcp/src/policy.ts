import type { Tool } from "@modelcontextprotocol/sdk/types.js";

/**
 * incident.io's hosted MCP server (mcp.incident.io/mcp) has no OAuth scopes to ask for (its metadata lists none,
 * 2026-12-18). What a connection may do is chosen on incident.io's consent screen: "Read only" or "Read and write".
 * So the boundary is three locks, all kept:
 * - the connection itself: `identity_show` must say `access_level: read_only`, checked after the sign-in (one that
 *   isn't is refused and its token thrown away) and on every reconnect (`readOnlyAccess`);
 * - the tool list below, with NEVER behind it;
 * - the generic API read (`api_operation_read`) only for the operations in READ_OPERATIONS.
 * Paging someone, escalating, opening or changing an incident, schedules and overrides stay the user's (D-109).
 */

/** The `access_level` in identity_show's answer, or undefined when it can't be read. */
export function accessLevel(text: string): string | undefined {
  try {
    const v = (JSON.parse(text) as { access_level?: unknown }).access_level;
    return typeof v === "string" ? v : undefined;
  } catch {
    return /"access_level"\s*:\s*"([a-z_]+)"/.exec(text)?.[1];
  }
}

/** Whether identity_show's answer is a read-only connection: the one kind Pennyworth keeps. */
export const readOnlyAccess = (text: string) => accessLevel(text) === "read_only";

/** Who the connection is, for Settings: the user's email (never a token). */
export function accountOf(text: string): string | undefined {
  return /"email"\s*:\s*"([^"]{3,200})"/.exec(text)?.[1] ?? /"name"\s*:\s*"([^"]{1,200})"/.exec(text)?.[1];
}

/**
 * incident.io's read tools (the server's list on 2026-12-18): incidents and their timelines, alerts and their
 * sources, on-call (schedules, escalations and paths, cover requests), follow-ups and post-mortems, the catalog,
 * workflows as configured, insights, and the telemetry incident.io is connected to. Left out on purpose: `ask` and
 * the investigation and analysis tools (they start work in incident.io and write its threads), `chat_thread_*` (the
 * user's own conversations with incident.io's agent), `audit_log_list`, the extension tools and every write.
 * `alert_source_show` never returns a source's secret token, and `workflow_show` shows a step's secrets as
 * <redacted>: incident.io's own descriptions, checked before listing them.
 */
export const READ_TOOLS = [
  "identity_show",
  "incident_list",
  "incident_show",
  "incident_activity_log_list",
  "incident_timeline_list",
  "incident_update_list",
  "incident_stats",
  "alert_list",
  "alert_show",
  "alert_note_list",
  "alert_source_list",
  "alert_source_show",
  "alert_stats",
  "alert_tag_list",
  "action_list",
  "follow_up_list",
  "follow_up_stats",
  "post_incident_task_list",
  "postmortem_list",
  "postmortem_show",
  "postmortem_template_list",
  "catalog_type_list",
  "catalog_entry_list",
  "catalog_entry_show",
  "change_event_list",
  "change_event_show",
  "custom_field_values",
  "team_list",
  "team_show",
  "user_list",
  "schedule_list",
  "schedule_show",
  "cover_request_list",
  "escalation_list",
  "escalation_show",
  "escalation_stats",
  "escalation_path_list",
  "escalation_path_show",
  "notification_rule_list",
  "notification_pause_list",
  "maintenance_window_list",
  "maintenance_window_alerts",
  "duration_metrics_stats",
  "time_spent_stats",
  "document_search",
  "document_show",
  "glossary_list",
  "help_query",
  "external_service_list",
  "external_service_status",
  "status_page_draft_show",
  "suggestion_list",
  "resource_list",
  "resource_show",
  "skill_list",
  "skill_show",
  "workflow_list",
  "workflow_show",
  "workflow_run_list",
  "workflow_step_list",
  "workflow_step_show",
  "workflow_trigger_list",
  "workflow_trigger_show",
  "dependent_resource_list",
  "engine_reference_list",
  "telemetry_guidance_show",
  "telemetry_inspect",
  "memory_recall",
  "log_query",
  "log_filter",
  "metric_query",
  "span_query",
  "span_view",
  "trace_get",
  "dashboard_search",
  "dashboard_describe",
  "dashboard_query",
  "insights_dashboard_list",
  "insights_dashboard_show",
  "insights_chart_options",
  "insights_chart_data_show",
  "api_operation_list",
  "api_operation_show",
  "api_operation_read",
];

/**
 * The public API operations `api_operation_read` may call: configuration that has no tool of its own. Not the
 * whole read side of the API: it also lists API keys and the IP allowlist, and nothing checked what each
 * operation returns. Check an operation's answer before adding it here.
 */
export const READ_OPERATIONS = [
  "Alert Routes V2#List",
  "Alert Routes V2#Show",
  "Severities V1#List",
  "Incident Roles V1#List",
  "Incident Types V1#List",
  "Incident Statuses V1#List",
  "Custom Fields V1#List",
];

/** Tools exposed by default. Anything not listed is hidden and refused. */
export const DEFAULT_ALLOWLIST = [...READ_TOOLS];

// Defense in depth: even if an operator adds one of these to the allowlist, it is never exposed. incident.io names
// its tools <thing>_<verb>, so a write ends in its verb; `_create_`, `_update_`, `_add_` and `_remove_` catch the
// rest (alert_create_incident, insights_dashboard_update_chart, insights_dashboard_add_chart; incident_update_list is a read).
const NEVER =
  /((^|_)(create|delete|update|cancel|respond|reassign|snooze|resolve|attach|detach|manage|apply|merge|unmerge|publish|edit|run|start|steer|sync|convert|send|end|set|duplicate|verify|write|message|schedule|feedback|resume)$|_create_|_update_(?!list$)|_add_|_remove_|upload|^ask$)/i;

export function isAllowed(name: string, allowlist: Set<string>): boolean {
  return allowlist.has(name) && !NEVER.test(name);
}

/** Why a call is refused, or undefined: an allowlisted tool, and the API read only for READ_OPERATIONS. */
export function refusal(name: string, args: Record<string, unknown>, allowlist: Set<string>): string | undefined {
  if (!isAllowed(name, allowlist)) return `Tool ${name} is not available through Pennyworth (reads only).`;
  if (name === "api_operation_read" && !READ_OPERATIONS.includes(String(args.operation_id ?? "")))
    return `Pennyworth allows api_operation_read only for: ${READ_OPERATIONS.join(", ")}. Use the dedicated tools for the rest.`;
  return undefined;
}

/**
 * Allowlisted upstream tools, annotated read-only and closed-world so Codex runs them unattended. Answers go back as
 * text only (truncateResult), so no output schema: a client would refuse an answer without its structured copy.
 */
export function allowedTools(upstream: Tool[], allowlist: Set<string>): Tool[] {
  return upstream
    .filter((t) => isAllowed(t.name, allowlist))
    .map(({ outputSchema: _text, ...t }) => ({ ...t, annotations: { ...(t.annotations ?? {}), readOnlyHint: true, destructiveHint: false, openWorldHint: false } }));
}

/** How much of a tool's answer goes back; the rest is cut with a note to narrow it. */
export const MAX_RESULT_CHARS = 200_000;

// Base64 (dashboard_query's screenshots, an image inlined in text) stalls Paperclip's output redaction (D-96) and
// fills a job's context: inline files and every non-text block are left out, with a note.
const EMBEDDED = /data:[\w.+-]+\/[\w.+-]+;base64,[A-Za-z0-9+/=\s]{200,}/g;

type Block = { type?: string; text?: unknown };

/**
 * The answer as text only, capped and cleaned. The structured copy always goes (it would carry the same rows and
 * files past the cap); an answer that came only as structured content is turned into text first.
 */
export function truncateResult<T extends Record<string, unknown>>(result: T, max = MAX_RESULT_CHARS): T {
  if (!Array.isArray(result.content)) return result;
  const { structuredContent, ...rest } = result;
  let blocks = result.content as Block[];
  if (!blocks.some((c) => c?.type === "text") && structuredContent !== undefined)
    blocks = [{ type: "text", text: JSON.stringify(structuredContent) }];
  let left = max;
  let cut = false;
  const content = blocks.map((c) => {
    if (c?.type !== "text" || typeof c.text !== "string")
      return { type: "text", text: `[a ${String(c?.type ?? "non-text")} block, left out by Pennyworth]` };
    let text = c.text.replace(EMBEDDED, "[an embedded file, left out by Pennyworth]");
    if (text.length > left) {
      cut = true;
      text = text.slice(0, left);
    }
    left -= text.length;
    return text === c.text ? c : { ...c, text };
  });
  const kept = content.filter((c) => c.text !== "");
  return { ...rest, content: cut ? [...kept, { type: "text", text: `[Pennyworth cut this answer at ${max} characters. Filter or page for fewer results.]` }] : kept } as unknown as T;
}
