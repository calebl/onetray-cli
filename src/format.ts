/** How an event looks in a terminal. Server text is untrusted: control characters are removed before printing. */
import type { StreamEvent } from "./api.js";

/**
 * One line of plain text: control characters (including the ESC that starts a terminal escape sequence), line
 * separators and bidirectional overrides become spaces, and runs of space collapse.
 */
export function clean(value: unknown, max = 0): string {
  const s = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return max && s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const NOTES: Record<string, string> = {
  upgraded: " (now a mention)",
  reopened: " (back in your tray)",
};

/** A few lines for one event: who did what where, the title, an excerpt of the text, and the link. */
export function formatEvent(ev: StreamEvent): string {
  const it = ev.item;
  const who = clean(it.author_name) || clean(it.author_email) || "someone";
  const what = clean(it.kind_label) || clean(it.kind) || "sent something";
  const where = clean(it.container_name);
  const when = clean(it.created_at || ev.at);
  const note = Object.hasOwn(NOTES, ev.event) ? NOTES[ev.event]! : "";
  const lines = [`#${ev.seq} ${when} [${clean(it.source)}] ${who} ${what}${where ? ` in ${where}` : ""}${note}`];
  const title = clean(it.title, 200);
  if (title) lines.push(`  ${title}`);
  const text = clean(it.text, 300);
  if (text && text !== title) lines.push(`  ${it.text_is_excerpt ? "(excerpt) " : ""}${text}`);
  const url = clean(it.url);
  if (url) lines.push(`  ${url}`);
  return `${lines.join("\n")}\n`;
}
