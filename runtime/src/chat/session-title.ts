/**
 * Chat names. A new chat is named at once from the owner's first message
 * (`provisionalTitle`), then once more by the model after the first exchange
 * (`titleRequest` + `cleanModelTitle`). A name the owner typed is never replaced.
 */
import type { ChatMessage } from '../router/client.ts';

export type TitleSource = 'auto' | 'model' | 'manual';

export const PROVISIONAL_TITLE_CHARS = 48;
export const MODEL_TITLE_CHARS = 60;
const TITLE_INPUT_USER_CHARS = 1500;
const TITLE_INPUT_ASSISTANT_CHARS = 800;

const TITLE_SYSTEM_PROMPT = [
  'You name chats for a list of conversations.',
  'Reply with one title of 3 to 6 words that says what the conversation is about.',
  'Use the language the user wrote in. No quotes, no ending punctuation, no emoji, no markdown.',
  'Reply with the title only.',
].join(' ');

function cutAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max + 1);
  const space = head.lastIndexOf(' ');
  const cut = (space >= Math.floor(max / 2) ? head.slice(0, space) : text.slice(0, max)).replace(/[\s,;:.\-–—]+$/u, '');
  return `${cut}…`;
}

function capitalise(text: string): string {
  return text ? text.charAt(0).toLocaleUpperCase() + text.slice(1) : text;
}

/** A short name cut from the owner's first message; '' when there is nothing to name it by. */
export function provisionalTitle(text: string): string {
  const withoutCode = text.replace(/```[\s\S]*?(```|$)/g, ' ');
  const line = (withoutCode.split(/\r?\n/).map((l) => l.trim()).find((l) => /[\p{L}\p{N}]/u.test(l)) ?? '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/(\S+)/g, '$1')
    .replace(/[`*_#>~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const withoutGreeting = line.replace(/^(hi|hello|hey)(\s+there)?[\s,!.]+(?=\S)/iu, '');
  const sentence = /^(.{12,}?[.?!])\s/u.exec(`${withoutGreeting} `)?.[1] ?? withoutGreeting;
  return capitalise(cutAtWord(sentence.replace(/[.\s]+$/u, ''), PROVISIONAL_TITLE_CHARS));
}

/** The model request that asks for a name for the first exchange of a chat. */
export function titleRequest(userText: string, assistantText: string): ChatMessage[] {
  return [
    { role: 'system', content: TITLE_SYSTEM_PROMPT },
    {
      role: 'user',
      content: `Conversation:\n\nUser: ${userText.trim().slice(0, TITLE_INPUT_USER_CHARS)}\n\nAssistant: ${assistantText.trim().slice(0, TITLE_INPUT_ASSISTANT_CHARS)}\n\nTitle:`,
    },
  ];
}

/** The model's answer reduced to a usable name, or null when it gave none. */
export function cleanModelTitle(raw: string): string | null {
  const text = raw.replace(/<think>[\s\S]*?(<\/think>|$)/gi, ' ');
  const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => /[\p{L}\p{N}]/u.test(l)) ?? '';
  const cleaned = line
    .replace(/^(chat\s+)?title\s*[:\-–]\s*/iu, '')
    .replace(/[`*_#]+/g, '')
    .replace(/^["'“”‘’«»\s]+|["'“”‘’«»\s]+$/gu, '')
    .replace(/[.。]+$/u, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!/[\p{L}\p{N}]/u.test(cleaned)) return null;
  return capitalise(cutAtWord(cleaned, MODEL_TITLE_CHARS));
}
