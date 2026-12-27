/**
 * Built-in tool servers and the full grant the app attaches (mirror of
 * android/app/src/main/java/com/pocketagents/ui/BuiltInTools.kt SPECS; a CLI test fails
 * if the two drift). Write tools in the grant still ask per call/task.
 */
export const BUILTIN_TOOLS: Record<string, { label: string; tools: string[] }> = {
  'web-search': { label: 'Web search', tools: ['web_search'] },
  browser: {
    label: 'Browser',
    tools: ['browser_open', 'browser_snapshot', 'browser_find', 'browser_act', 'browser_navigate', 'browser_wait', 'browser_screenshot', 'browser_request_takeover', 'browser_close', 'browser_tab'],
  },
  git: {
    label: 'Git',
    tools: [
      'git_status', 'git_log', 'git_diff', 'git_show', 'git_branch_list', 'git_read_file', 'git_list_files',
      'git_write_file', 'git_add', 'git_commit', 'git_branch_create', 'git_checkout',
      'git_fetch', 'git_pull', 'git_push', 'git_merge_session',
      'github_pr_create', 'github_pr_list', 'github_pr_status',
      'git_remote_list', 'git_remote_set', 'github_repo_list',
    ],
  },
  memory: { label: 'Memory', tools: ['memory_save', 'memory_search'] },
  calendar: { label: 'Calendar', tools: ['calendar_events', 'calendar_create_event', 'calendar_update_event', 'calendar_delete_event'] },
  mail: { label: 'Mail', tools: ['mail_search', 'mail_read', 'mail_send'] },
  setup: { label: 'Self-setup', tools: ['skill_create', 'skill_update', 'mcp_add', 'agent_request_tools', 'job_create', 'job_list', 'job_stop'] },
};

/** Accepts `web_search` / `websearch` as aliases for the `web-search` server (and `notes` for `memory`). */
export function builtinName(ref: string): string {
  const key = ref.toLowerCase();
  if (key === 'web_search' || key === 'websearch' || key === 'search') return 'web-search';
  if (key === 'memory_save' || key === 'memory_search' || key === 'notes') return 'memory';
  return key;
}
