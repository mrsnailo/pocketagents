/**
 * Built-in schedule templates (R4). The runtime owns them so the app and the `pa` CLI offer the
 * same ones; a template only fills the new-schedule form, the owner can change every field.
 */
export interface ScheduleTemplate {
  id: string;
  title: string;
  description: string;
  prompt: string;
  /** 5-field cron expression, local time. */
  cronExpr: string;
  notify: boolean;
}

/**
 * Daily briefing: uses the calendar and mail tools when the agent has them (Settings ›
 * Connections), and still works with web search alone.
 */
export const DAILY_BRIEFING: ScheduleTemplate = {
  id: 'daily_briefing',
  title: 'Daily briefing',
  description: 'Each morning: today\'s calendar, important mail and the news you follow.',
  prompt: [
    'Write my daily briefing for today.',
    '1. If you have a calendar tool, list today\'s events with times; mention clashes and anything that needs preparation.',
    '2. If you have a mail tool, summarise unread mail from the last day that looks important or needs a reply. Do not send, delete or move anything.',
    '3. Search the web for the most important news of the last 24 hours on the topics in my memory notes (or general world and technology news if none are noted). Give 3 to 5 items, each one line with its source link.',
    'Skip any part you have no tool for, without apologising. Keep the whole briefing short enough to read in a minute.',
  ].join('\n'),
  cronExpr: '30 7 * * *',
  notify: true,
};

export const SCHEDULE_TEMPLATES: ScheduleTemplate[] = [DAILY_BRIEFING];
