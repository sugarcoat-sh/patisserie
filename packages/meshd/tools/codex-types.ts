#!/usr/bin/env -S npx tsx
/*
 * Regenerate the Codex app-server protocol types meshd uses: `npm run codex-types`
 *
 * `codex app-server generate-ts` emits the whole protocol (hundreds of files). This keeps only what
 * the entry types below reach through their imports, so the checked-in copy stays small.
 * Needs `codex` on the PATH; regenerate after upgrading it.
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, normalize } from 'node:path'

const ENTRIES = [
  'InitializeParams', 'InitializeResponse',
  'v2/ThreadStartParams', 'v2/ThreadStartResponse', 'v2/ThreadResumeParams', 'v2/ThreadResumeResponse',
  'v2/TurnStartParams', 'v2/TurnStartResponse', 'v2/TurnSteerParams', 'v2/TurnInterruptParams',
  'v2/ModelListParams', 'v2/ModelListResponse', 'v2/GetAccountResponse', 'v2/GetAccountRateLimitsResponse', 'v2/AccountRateLimitsUpdatedNotification',
  'v2/TurnStartedNotification', 'v2/TurnCompletedNotification', 'v2/TurnPlanUpdatedNotification',
  'v2/ItemStartedNotification', 'v2/ItemCompletedNotification', 'v2/ThreadTokenUsageUpdatedNotification', 'v2/ThreadNameUpdatedNotification',
  'v2/AgentMessageDeltaNotification', 'v2/ReasoningTextDeltaNotification', 'v2/ReasoningSummaryTextDeltaNotification',
  'v2/CommandExecutionOutputDeltaNotification',
  'v2/CommandExecutionRequestApprovalParams', 'v2/CommandExecutionRequestApprovalResponse',
  'v2/FileChangeRequestApprovalParams', 'v2/FileChangeRequestApprovalResponse',
  'v2/ToolRequestUserInputParams', 'v2/ToolRequestUserInputResponse',
  'v2/ThreadCompactStartParams', 'v2/ThreadCompactStartResponse',
  'v2/McpServerElicitationRequestParams', 'v2/McpServerElicitationRequestResponse', 'v2/McpServerStatusUpdatedNotification',
  'v2/SkillsExtraRootsSetParams', 'v2/SkillsExtraRootsSetResponse',
]

const out = join(import.meta.dirname, '..', 'src', 'harness', 'codex', 'protocol')
const generated = mkdtempSync(join(tmpdir(), 'codex-ts-'))
const result = spawnSync('codex', ['app-server', 'generate-ts', '--out', generated], { stdio: 'inherit' })
if (result.status !== 0) process.exit(result.status ?? 1)

rmSync(out, { recursive: true, force: true })
const seen = new Set<string>()
const visit = (file: string) => {
  if (seen.has(file)) return
  seen.add(file)
  const source = readFileSync(join(generated, `${file}.ts`), 'utf8')
  mkdirSync(dirname(join(out, file)), { recursive: true })
  copyFileSync(join(generated, `${file}.ts`), join(out, `${file}.ts`))
  for (const [, path] of source.matchAll(/from "(\.{1,2}\/[^"]+)"/g)) {
    const target = normalize(join(dirname(file), path!))
    if (existsSync(join(generated, `${target}.ts`))) visit(target)
  }
}
ENTRIES.forEach(visit)
rmSync(generated, { recursive: true, force: true })
console.log(`Kept ${seen.size} files in ${out}`)
