// The page's logic that is not drawing: the permission table's checkboxes, which rows a save would
// write, and how a time is said. Kept apart from the components so it can be tested without a
// browser (see tests/ui-model.test.ts).

export type PermissionRow = {
  target: string;
  cap: string;
  callers: string[];
  defaultCallers: string[];
  overrideCallers?: string[];
  source: 'default' | 'override';
  editable: boolean;
  nodeLabel?: string;
  capLabel?: string;
  argLabels?: Record<string, string>;
};

export type TimerRow = {
  id: string;
  target: string;
  at: string;
  callpayload: { cap: string; args?: Record<string, unknown> };
  attempts: number;
  lastError?: string;
};

/** What `system.settings` reads and writes: the stored language (null while nobody chose one) and
 *  the zone. */
export type ProfileView = { language: string | null; timezone: string };

/** One browser the node has heard from, as the page sees it: an id to delete it by and where it
 *  goes — never its keys. */
export type DestinationView = { id: string; host: string };

/** What `system.notifications` answers: every destination it holds. */
export type NotificationsView = { destinations: DestinationView[] };

/** The key a row's unsaved edit is held under: target and cap, never ambiguous. */
export function rowKey(row: { target: string; cap: string }): string {
  return `${row.target}\u0000${row.cap}`;
}

/** A caller list as one comparable string: sorted, so order never reads as a change. */
export function callersKey(callers: readonly string[]): string {
  return [...callers].sort().join('|');
}

/** The caller names the table offers as checkboxes: every node it mentions, sorted. */
export function permissionNodes(rows: readonly PermissionRow[]): string[] {
  const names = new Set<string>();
  for (const row of rows) {
    names.add(row.target);
    for (const caller of [...row.callers, ...row.defaultCallers, ...(row.overrideCallers ?? [])])
      if (caller !== '*') names.add(caller);
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

/** The rows the table can edit: a manifest that reserves a cap keeps it out. */
export function editableRows(rows: readonly PermissionRow[]): PermissionRow[] {
  return rows.filter((row) => row.editable);
}

/** The rows of the table by target node, targets in order. */
export function groupsOf(
  rows: readonly PermissionRow[],
): { target: string; rows: PermissionRow[] }[] {
  const groups = new Map<string, PermissionRow[]>();
  for (const row of rows) {
    const caps = groups.get(row.target) ?? [];
    caps.push(row);
    groups.set(row.target, caps);
  }
  return [...groups]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([target, caps]) => ({ target, rows: caps }));
}

/** The callers a row would be saved with: the edit in hand, else what the node holds. */
export function callersOf(
  row: PermissionRow,
  drafts: Readonly<Record<string, string[]>>,
): string[] {
  return drafts[rowKey(row)] ?? row.callers;
}

/** The rows whose checkboxes differ from what the node holds. */
export function changedRows(
  rows: readonly PermissionRow[],
  drafts: Readonly<Record<string, string[]>>,
): { row: PermissionRow; callers: string[] }[] {
  return rows
    .map((row) => ({ row, callers: callersOf(row, drafts) }))
    .filter(({ row, callers }) => callersKey(callers) !== callersKey(row.callers));
}

/** One node box turned. A node set on top of "allow everyone" means that node alone: the two are
 *  different answers, and the box that was just clicked is the one that wins. */
export function toggledNode(callers: readonly string[], node: string, checked: boolean): string[] {
  const rest = (callers.includes('*') ? [] : [...callers]).filter((one) => one !== node);
  return checked ? [...rest, node] : rest;
}

/** A short list for a browser that cannot enumerate its zones. */
const FALLBACK_ZONES = [
  'UTC',
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Europe/London',
  'Europe/Paris',
  'America/New_York',
  'America/Los_Angeles',
  'Australia/Sydney',
];

/** The select's zones: what this browser knows, or the short list where it knows none; the stored
 *  zone is always offered, even one this browser has never heard of. */
export function timezoneOptions(
  current: string,
  supported: () => readonly string[] | undefined = () =>
    typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : undefined,
): string[] {
  let zones: readonly string[] = FALLBACK_ZONES;
  try {
    zones = supported() ?? FALLBACK_ZONES;
  } catch {
    zones = FALLBACK_ZONES;
  }
  return current !== '' && !zones.includes(current) ? [current, ...zones] : [...zones];
}

/** When a timer fires, in the reader's language; an unreadable value is shown as it was written. */
export function atText(iso: string, locale: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString(locale, { hour12: false });
}
