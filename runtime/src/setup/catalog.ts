/**
 * R6: built-in tool groups an agent may ask for (`agent_request_tools`). Mirror of the app's
 * `BuiltInTools.SPECS` and the CLI's `BUILTIN_TOOLS`; a runtime test fails when they drift.
 * Self-setup itself is not requestable: only the owner turns it on.
 */
export interface BuiltinGroup {
  /** Bundled server name. */
  server: string;
  label: string;
  /** One line for the owner's ask. */
  detail: string;
  tools: string[];
}

export const REQUESTABLE_GROUPS: readonly BuiltinGroup[] = [
  { server: 'web-search', label: 'Web search', detail: 'Searches the web for current information', tools: ['web_search'] },
  {
    server: 'browser', label: 'Browser', detail: 'Reads and acts on pages; asks before each task',
    tools: ['browser_open', 'browser_snapshot', 'browser_find', 'browser_act', 'browser_navigate', 'browser_wait', 'browser_screenshot', 'browser_request_takeover', 'browser_close', 'browser_tab'],
  },
  {
    server: 'git', label: 'Git', detail: 'Edits, commits and branches in the project; asks before push, merge and PRs',
    tools: [
      'git_status', 'git_log', 'git_diff', 'git_show', 'git_branch_list', 'git_read_file', 'git_list_files',
      'git_write_file', 'git_add', 'git_commit', 'git_branch_create', 'git_checkout',
      'git_fetch', 'git_pull', 'git_push', 'git_merge_session',
      'github_pr_create', 'github_pr_list', 'github_pr_status',
      'git_remote_list', 'git_remote_set', 'github_repo_list',
    ],
  },
  { server: 'memory', label: 'Memory', detail: 'Saves and searches notes in this project', tools: ['memory_save', 'memory_search'] },
  { server: 'calendar', label: 'Calendar', detail: 'Reads phone calendar events; asks before changes', tools: ['calendar_events', 'calendar_create_event', 'calendar_update_event', 'calendar_delete_event'] },
  { server: 'mail', label: 'Mail', detail: 'Searches and reads mail; asks before sending', tools: ['mail_search', 'mail_read', 'mail_send'] },
];

/** The self-setup group (granted by the owner only). */
export const SETUP_TOOLS = ['skill_create', 'skill_update', 'mcp_add', 'agent_request_tools', 'job_create', 'job_list', 'job_stop'] as const;
