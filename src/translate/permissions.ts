/**
 * Translate ACP `session/request_permission` payloads into OpenCode v2 `Permission.Request`.
 *
 * OpenCode v2 (`packages/tui/src/util/permission.ts` and `routes/session/permission.tsx`)
 * picks the approval card presentation from `action`, renders diffs from `metadata.files`
 * or `metadata.diff`, formats `$ <command>` / target lines from `source` + `resources`,
 * and exposes `Always allow` only when `save` is non-empty.
 */
import type { RequestPermissionRequest, SessionUpdate } from '../acp/types.js';
import type { PermissionRequestInfo, PermissionSource } from '../contract.js';
import { buildPatchEntry, PATH_KEYS, valueByKeyName } from './diffs.js';
import {
  COMMAND_KEYS,
  inferToolName,
  isSubagentToolName,
  mergeToolInput,
  PATTERN_KEYS,
  QUERY_KEYS,
  resolveToolPresentation,
  URL_KEYS,
  type ActiveToolContext,
} from './events.js';

export interface BuildPermissionRequestParams {
  requestId: string;
  sessionId: string;
  request: RequestPermissionRequest;
  activeTool?: ActiveToolContext;
  directory?: string;
}

/**
 * Map translator tool names onto the canonical `action` names OpenCode v2's
 * `permissionPresentation` and `<PermissionPrompt>` expect (`edit` is required for
 * `<EditBody>` / `<PatchDiff>`, as `write` and `patch` fall through to generic `Call tool`).
 */
const PERMISSION_ACTION_MAP: Record<string, string> = {
  bash: 'shell',
  task: 'subagent',
  write: 'edit',
  patch: 'edit',
  apply_patch: 'edit',
  delete: 'edit',
  move: 'edit',
};

interface ResourceContext {
  input: Record<string, unknown> | undefined;
  metadata: Record<string, unknown>;
  locationPaths: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stringField(record: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (!record) return undefined;
  const value = valueByKeyName(record, keys);
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function uniqueNonEmpty(values: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string' || value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

const RESOURCE_EXTRACTORS: Record<string, (ctx: ResourceContext) => string[]> = {
  edit: (ctx) => {
    const filePaths = Array.isArray(ctx.metadata['files'])
      ? ctx.metadata['files'].map((entry) =>
          isRecord(entry) && typeof entry['filePath'] === 'string' ? entry['filePath'] : undefined,
        )
      : [];
    return uniqueNonEmpty([...filePaths, stringField(ctx.input, PATH_KEYS), ...ctx.locationPaths]);
  },
  shell: (ctx) => {
    const command = stringField(ctx.input, COMMAND_KEYS);
    return uniqueNonEmpty(command ? [command] : ctx.locationPaths);
  },
  read: (ctx) => uniqueNonEmpty([stringField(ctx.input, PATH_KEYS), ...ctx.locationPaths]),
  list: (ctx) => uniqueNonEmpty([stringField(ctx.input, PATH_KEYS), ...ctx.locationPaths]),
  glob: (ctx) => uniqueNonEmpty([stringField(ctx.input, PATTERN_KEYS), ...ctx.locationPaths]),
  grep: (ctx) => uniqueNonEmpty([stringField(ctx.input, PATTERN_KEYS), ...ctx.locationPaths]),
  webfetch: (ctx) =>
    uniqueNonEmpty([
      typeof ctx.metadata['url'] === 'string' ? ctx.metadata['url'] : stringField(ctx.input, URL_KEYS),
    ]),
  websearch: (ctx) =>
    uniqueNonEmpty([
      typeof ctx.metadata['query'] === 'string' ? ctx.metadata['query'] : stringField(ctx.input, QUERY_KEYS),
    ]),
};

function fallbackResources(ctx: ResourceContext): string[] {
  return uniqueNonEmpty([
    ...ctx.locationPaths,
    stringField(ctx.input, PATH_KEYS),
    stringField(ctx.input, COMMAND_KEYS),
    stringField(ctx.input, URL_KEYS),
    stringField(ctx.input, QUERY_KEYS),
    stringField(ctx.input, PATTERN_KEYS),
  ]);
}

function enrichEditMetadata(
  metadata: Record<string, unknown>,
  input: Record<string, unknown> | undefined,
  directory: string | undefined,
): Record<string, unknown> {
  const files = Array.isArray(metadata['files']) ? metadata['files'] : undefined;
  if ((!files || files.length === 0) && input) {
    const path = stringField(input, PATH_KEYS);
    const content = typeof input['content'] === 'string' ? input['content'] : undefined;
    if (path && content !== undefined) {
      const entry = buildPatchEntry('add', path, null, content, directory);
      if (entry) return { ...metadata, files: [entry] };
    }
  }
  return metadata;
}

/** Build an OpenCode v2 `Permission.Request` from an ACP `session/request_permission` payload. */
export function buildPermissionRequestInfo(params: BuildPermissionRequestParams): PermissionRequestInfo {
  const { requestId, sessionId, request, activeTool, directory } = params;
  const toolCall = request.toolCall;
  const mergedRawInput = mergeToolInput(activeTool?.rawInput ?? activeTool?.input, toolCall?.rawInput);

  const reported =
    activeTool?.toolName ??
    (typeof toolCall?.name === 'string' && toolCall.name.length > 0 ? toolCall.name : undefined);
  const reportedName =
    reported ??
    (typeof toolCall?.title === 'string' && toolCall.title.length > 0
      ? toolCall.title
      : typeof toolCall?.kind === 'string' && toolCall.kind.length > 0
        ? toolCall.kind
        : 'tool');
  const inferredName = isSubagentToolName(reportedName)
    ? 'task'
    : inferToolName(reportedName, toolCall?.kind, mergedRawInput, toolCall?.content);

  const syntheticUpdate: SessionUpdate = {
    sessionUpdate: 'tool_call_update',
    toolCallId: toolCall?.toolCallId ?? requestId,
    ...(typeof toolCall?.title === 'string' ? { title: toolCall.title } : {}),
    ...(typeof toolCall?.kind === 'string' ? { kind: toolCall.kind } : {}),
    ...(mergedRawInput !== undefined ? { rawInput: mergedRawInput } : {}),
    ...(toolCall?.rawOutput !== undefined ? { rawOutput: toolCall.rawOutput } : {}),
    ...(toolCall?.content !== undefined ? { content: toolCall.content } : {}),
  };

  const prevMetadata = activeTool?.metadata ?? {};
  const hasPrevFiles = Array.isArray(prevMetadata['files']) && prevMetadata['files'].length > 0;
  const presentation = resolveToolPresentation({
    name: inferredName,
    rawInput: mergedRawInput,
    kind: toolCall?.kind,
    title: toolCall?.title,
    update: syntheticUpdate,
    prevMetadata,
    prevFileSource: activeTool?.fileSource ?? (hasPrevFiles ? 2 : 0),
    directory,
  });

  const action = PERMISSION_ACTION_MAP[presentation.name.toLowerCase()] ?? presentation.name;
  const inputRecord = isRecord(presentation.normalizedInput) ? presentation.normalizedInput : undefined;
  let metadata: Record<string, unknown> = { ...presentation.metadata };

  if (action === 'edit') {
    metadata = enrichEditMetadata(metadata, inputRecord, directory);
  } else if (action === 'webfetch' && typeof metadata['url'] !== 'string') {
    const url = stringField(inputRecord, URL_KEYS);
    if (url) metadata['url'] = url;
  } else if (action === 'websearch' && typeof metadata['query'] !== 'string') {
    const query = stringField(inputRecord, QUERY_KEYS);
    if (query) metadata['query'] = query;
  }

  const locationPaths = Array.isArray(toolCall?.locations)
    ? uniqueNonEmpty(toolCall.locations.map((loc) => (isRecord(loc) && typeof loc.path === 'string' ? loc.path : undefined)))
    : [];

  const extractResources = RESOURCE_EXTRACTORS[action] ?? fallbackResources;
  const resources = extractResources({ input: inputRecord, metadata, locationPaths });

  const save = request.options?.some((option) => option.kind === 'allow_always') ? ['*'] : undefined;
  const source: PermissionSource | undefined =
    activeTool?.partId && activeTool?.messageId
      ? { type: 'tool', id: activeTool.partId, messageID: activeTool.messageId }
      : undefined;
  const message = typeof toolCall?.title === 'string' && toolCall.title.length > 0 ? toolCall.title : undefined;

  return {
    id: requestId,
    sessionID: sessionId,
    action,
    resources,
    ...(save ? { save } : {}),
    metadata,
    ...(source ? { source } : {}),
    ...(message ? { message } : {}),
  };
}
