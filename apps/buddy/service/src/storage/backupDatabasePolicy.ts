import type { SQLOutputValue } from 'node:sqlite'
import type { BackupScope } from '../../../shared/storage/backupScope'
import { PROVIDER_SPEECH_SETTINGS_KEY } from '../../../shared/providers/providerSpeechApi'

const domains: Partial<Record<BackupScope, readonly string[]>> = {
  buddies: ['buddies', 'buddy_catalog', 'buddy_avatar_images'],
  providers: ['provider_configs', 'builtin_provider_configs', 'provider_states', 'provider_model_states', 'default_model_setting'],
  connections: ['mcp_servers'],
  skills: ['skill_installations', 'skill_space_exclusions'],
  automations: ['automations'],
  tasks: ['conversation_archive_policy', 'conversation_deletion_jobs', 'product_content_references', 'product_content_reference_owners', 'approval_reviews', 'approval_decisions', 'composer_draft_slots', 'chat_queue', 'chat_queue_deliveries', 'managed_files', 'file_preparations', 'file_references', 'legacy_request_aliases', 'persistence_migrations', 'persistence_migration_entries', 'user_questions', 'conversation_branches', 'messages', 'run_events', 'turn_requests', 'run_inputs', 'command_requests', 'approvals', 'attachments', 'space_events', 'automation_occurrences', 'automation_mutation_requests', 'run_change_sets', 'change_snapshot_cleanup', 'space_directory_bindings', 'spaces', 'conversations', 'runs', 'conversation_directory_grants', 'artifacts', 'run_file_change_captures', 'composer_resources', 'conversation_pi_trees', 'run_tree_sources', 'task_marks', 'task_attention', 'composer_drafts', 'extension_invocations', 'usage_records', 'conversation_members', 'execution_threads', 'execution_thread_bindings', 'session_trees', 'session_entries', 'execution_state', 'execution_work_attempts', 'execution_mailbox_sources', 'execution_mailbox_receipts', 'run_change_invocations', 'conversation_public_heads', 'conversation_publications', 'run_public_snapshots', 'run_session_reference_scopes', 'session_reference_exclusions', 'actor_public_cursors'],
}
export const backupTableScopes = new Map(Object.entries(domains).flatMap(([scope, tables]) => tables.map(table => [table, scope as BackupScope] as const)))
export const persistenceIdentityTables = new Set(['product_query_revisions', 'buddy_schema_lineage', 'storage_profile', 'storage_actors', 'command_receipts', 'private_network_state', 'pairing_tickets', 'pairing_attempts', 'remote_devices', 'remote_credentials', 'remote_uploads', 'remote_upload_chunks', 'remote_exports'])
export const backupTables = [...backupTableScopes.keys(), 'workspace_settings', 'extension_capabilities']
export const backupCapabilityOwners = [['subagent', 'buddies'], ['mcp', 'mcp_servers']] as const

export function databaseRowScope(table: string, row: Record<string, SQLOutputValue>): BackupScope | null {
  if (table === 'workspace_settings')
    return row.key === PROVIDER_SPEECH_SETTINGS_KEY ? 'providers' : row.key === 'buddy.web' ? 'connections' : row.key === 'buddy.chat.workspace.v2' ? 'settings' : null
  if (table === 'extension_capabilities')
    return row.kind === 'subagent' ? 'buddies' : row.kind === 'mcp' ? 'connections' : null
  return backupTableScopes.get(table) ?? null
}

export function backupMergeColumns(table: string, columns: { name: string, pk: number }[]) {
  if (table === 'conversation_public_heads')
    return null
  if (table === 'run_change_invocations')
    return { keys: ['id'], names: columns.filter(column => column.name !== 'sequence').map(column => column.name), order: ['sequence'] }
  return {
    keys: columns.filter(column => column.pk).sort((a, b) => a.pk - b.pk).map(column => column.name),
    names: columns.map(column => column.name),
    order: [],
  }
}
