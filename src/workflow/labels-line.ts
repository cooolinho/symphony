/**
 * The `Labels:` line of an issue description: the labels the issue's author (the `/concept` skill) chose for it, also
 * those the repository did not have yet. Symphony adds the ones that are missing on the issue once they exist
 * (`docs/usage.md`, "Concept to Backlog").
 *
 * Format: a line starting in column 0 with `Labels:` (key in any case), then only names in backticks, separated by
 * commas, for example ``Labels: `concept`, `feature`, `Effort: high` ``. Lines inside fenced code blocks (three
 * backticks or tildes, also indented) and indented lines do not count; any other text on the line makes it invalid.
 */

/** Longest label name GitHub accepts. */
export const MAX_LABEL_NAME_LENGTH = 50;
/** Most names taken from one description. */
export const MAX_DECLARED_LABELS = 20;

const KEY = /^labels:/i;
/** Any indentation: a fence inside a list item still hides its lines. */
const FENCE = /^\s*(`{3,}|~{3,})/;
const NAME = /^`([^`]*)`/;

/** The names of every valid `Labels:` line of the description, in order, without duplicates (case-insensitive). */
export function parseLabelsLine(description: string | null): string[] {
  if (description === null || description === '') return [];
  const names: string[] = [];
  const seen = new Set<string>();
  let fence: string | null = null;
  for (const line of description.split(/\r?\n/)) {
    const marker = FENCE.exec(line)?.[1];
    if (fence !== null) {
      // A fence closes with the same character, at least as long as the opening one.
      if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = null;
      continue;
    }
    if (marker !== undefined) {
      fence = marker;
      continue;
    }
    if (!KEY.test(line)) continue;
    const parsed = namesOf(line.slice('labels:'.length));
    if (parsed === null) continue;
    for (const name of parsed) {
      const key = name.toLowerCase();
      if (seen.has(key) || names.length >= MAX_DECLARED_LABELS) continue;
      seen.add(key);
      names.push(name);
    }
  }
  return names;
}

/** The names of the list after the key, or null when the list is empty or holds anything but backtick names and commas. */
function namesOf(rest: string): string[] | null {
  const names: string[] = [];
  let text = rest.trim();
  if (text === '') return null;
  for (;;) {
    const match = NAME.exec(text);
    if (match === null) return null;
    const name = (match[1] ?? '').trim();
    if (name === '' || name.length > MAX_LABEL_NAME_LENGTH) return null;
    names.push(name);
    text = text.slice(match[0].length).trimStart();
    if (text === '') return names;
    if (!text.startsWith(',')) return null;
    text = text.slice(1).trimStart();
    if (text === '') return null;
  }
}
