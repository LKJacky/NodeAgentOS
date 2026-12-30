// Capability permissions: one group per target node, one row per capability, and a checkbox for
// each caller. An edit lives in `drafts` until "Save this node" writes it; a reset drops the
// override and puts the manifest default back.
import { useCallback, useEffect, useRef, useState } from 'react';

import { call, translator } from './client.ts';
import { useLanguage } from './language.ts';
import {
  callersKey,
  callersOf,
  changedRows,
  editableRows,
  groupsOf,
  permissionNodes,
  rowKey,
  toggledNode,
  type PermissionRow,
} from './model.ts';

const t = translator();

type Kind = 'saving' | 'saved' | 'reset' | 'unchanged' | 'bad';
type Said = { kind: Kind; detail?: string | number };

function saidText(said: Said | undefined): string {
  if (said === undefined) return '';
  if (said.kind === 'saved')
    return t('permissions.saved', { count: typeof said.detail === 'number' ? said.detail : 0 });
  if (said.kind === 'reset') return t('permissions.resetDone');
  if (said.kind === 'unchanged') return t('permissions.unchanged');
  if (said.kind === 'saving') return t('settings.saving');
  return typeof said.detail === 'string' ? said.detail : '';
}

function PermissionCap(p: {
  row: PermissionRow;
  nodes: string[];
  selected: string[];
  onEdit: (callers: string[]) => void;
  onReset: () => void;
}) {
  const row = p.row;
  return (
    <div className="perm-cap">
      <div className="perm-cap-head">
        <div className="perm-title" title={row.cap}>
          {row.capLabel ?? row.cap}
          {row.argLabels === undefined ? null : (
            <div className="sub perm-args">
              {t('permissions.args', {
                args: Object.values(row.argLabels).join(t('permissions.argsSeparator')),
              })}
            </div>
          )}
        </div>
        <button className="ghost perm-reset" type="button" onClick={p.onReset}>
          {t('permissions.reset')}
        </button>
      </div>
      <div className="perm-controls">
        <div className="perm-nodes">
          <label className="perm-node">
            <input
              type="checkbox"
              checked={p.selected.includes('*')}
              onChange={(event) => p.onEdit(event.target.checked ? ['*'] : [])}
            />
            <span>{t('permissions.allowAll')}</span>
          </label>
          <label className="perm-node">
            <input
              type="checkbox"
              checked={p.selected.length === 0}
              onChange={() => p.onEdit([])}
            />
            <span>{t('permissions.allowNone')}</span>
          </label>
          {p.nodes.map((node) => (
            <label className="perm-node" key={node}>
              <input
                type="checkbox"
                checked={p.selected.includes(node)}
                onChange={(event) => p.onEdit(toggledNode(p.selected, node, event.target.checked))}
              />
              <span>{node}</span>
            </label>
          ))}
        </div>
      </div>
    </div>
  );
}

function PermissionGroup(p: {
  target: string;
  rows: PermissionRow[];
  nodes: string[];
  drafts: Readonly<Record<string, string[]>>;
  said: Said | undefined;
  onEdit: (row: PermissionRow, callers: string[]) => void;
  onReset: (target: string, row: PermissionRow) => void;
  onSave: (target: string, rows: PermissionRow[]) => void;
}) {
  // The display name the manifest publishes, else the name the bus addresses. The canonical one stays
  // on the element, so hovering still tells you what a call would say.
  const labelled = p.rows.find((row) => row.nodeLabel !== undefined)?.nodeLabel;
  return (
    <details className="perm-group">
      <summary className="perm-group-head">
        <span title={p.target}>{labelled ?? p.target}</span>
        <span className="count">{t('permissions.caps', { count: p.rows.length })}</span>
      </summary>
      {p.rows.map((row) => (
        <PermissionCap
          key={row.cap}
          row={row}
          nodes={p.nodes}
          selected={callersOf(row, p.drafts)}
          onEdit={(callers) => p.onEdit(row, callers)}
          onReset={() => p.onReset(p.target, row)}
        />
      ))}
      <div className="actions perm-group-actions">
        <button type="button" onClick={() => p.onSave(p.target, p.rows)}>
          {t('permissions.save')}
        </button>
        <span className={p.said?.kind === 'bad' ? 'state bad' : 'state'}>{saidText(p.said)}</span>
      </div>
    </details>
  );
}

export function PermissionsCard() {
  const language = useLanguage();
  const [rows, setRows] = useState<PermissionRow[] | null>(null);
  const [error, setError] = useState('');
  const [drafts, setDrafts] = useState<Record<string, string[]>>({});
  const [said, setSaid] = useState<Record<string, Said>>({});
  const dirty = Object.keys(drafts).length > 0;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

  const load = useCallback(async () => {
    const reply = await call<PermissionRow[]>('permissions');
    if (!reply.ok) {
      setError(reply.error);
      return;
    }
    setError('');
    setRows(reply.value);
    setDrafts({});
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    // Un-saved permission edits win: the table stays as it is until the user saves or reloads.
    if (!dirtyRef.current) void load();
  }, [language, load]);

  const edit = (row: PermissionRow, callers: string[]): void => {
    setDrafts((previous) => {
      const next = { ...previous };
      if (callersKey(callers) === callersKey(row.callers)) delete next[rowKey(row)];
      else next[rowKey(row)] = callers;
      return next;
    });
  };

  const tell = (target: string, next: Said): void => {
    setSaid((previous) => ({ ...previous, [target]: next }));
  };

  const reset = async (target: string, row: PermissionRow): Promise<void> => {
    const reply = await call<boolean>('clear_permission', { target: row.target, cap: row.cap });
    if (!reply.ok) {
      tell(target, { kind: 'bad', detail: reply.error });
      return;
    }
    // The override is gone: the row is the manifest default again.
    setRows((previous) =>
      (previous ?? []).map((one) =>
        rowKey(one) === rowKey(row)
          ? {
              ...one,
              callers: [...one.defaultCallers],
              source: 'default' as const,
              overrideCallers: undefined,
            }
          : one,
      ),
    );
    setDrafts((previous) => {
      const next = { ...previous };
      delete next[rowKey(row)];
      return next;
    });
    tell(target, { kind: 'reset' });
  };

  const saveGroup = async (target: string, groupRows: PermissionRow[]): Promise<void> => {
    const changed = changedRows(groupRows, drafts);
    if (changed.length === 0) {
      tell(target, { kind: 'unchanged' });
      return;
    }
    tell(target, { kind: 'saving' });
    const results = await Promise.allSettled(
      changed.map(async ({ row, callers }) => {
        const reply = await call<PermissionRow>('set_permission', {
          target: row.target,
          cap: row.cap,
          callers,
        });
        if (!reply.ok) throw new Error(reply.error);
        return { row, callers };
      }),
    );
    const done: { row: PermissionRow; callers: string[] }[] = [];
    let failure: string | null = null;
    for (const result of results) {
      if (result.status === 'fulfilled') done.push(result.value);
      else if (failure === null)
        failure = result.reason instanceof Error ? result.reason.message : String(result.reason);
    }
    if (done.length > 0) {
      setRows((previous) =>
        (previous ?? []).map((one) => {
          const hit = done.find(({ row }) => rowKey(row) === rowKey(one));
          return hit === undefined
            ? one
            : {
                ...one,
                callers: hit.callers,
                source: 'override' as const,
                overrideCallers: hit.callers,
              };
        }),
      );
      setDrafts((previous) => {
        const next = { ...previous };
        for (const { row } of done) delete next[rowKey(row)];
        return next;
      });
    }
    tell(
      target,
      failure === null ? { kind: 'saved', detail: done.length } : { kind: 'bad', detail: failure },
    );
  };

  const editable = rows === null ? [] : editableRows(rows);
  const nodes = permissionNodes(editable);
  const groups = groupsOf(editable);

  return (
    <section className="card">
      <div className="list-head">
        <h2 style={{ margin: 0 }}>{t('permissions.heading')}</h2>
        <div className="actions" style={{ margin: 0 }}>
          <span className="count">
            {rows === null
              ? ''
              : t('permissions.summary', { nodes: groups.length, caps: editable.length })}
          </span>
          <button className="ghost" type="button" onClick={() => void load()}>
            {t('permissions.refresh')}
          </button>
        </div>
      </div>
      <p className="sub" style={{ margin: '8px 0 0' }}>
        {t('permissions.hint')}
      </p>
      {error === '' ? null : <div className="empty">{error}</div>}
      {groups.map((group) => (
        <PermissionGroup
          key={group.target}
          target={group.target}
          rows={group.rows}
          nodes={nodes.filter((one) => one !== group.target)}
          drafts={drafts}
          said={said[group.target]}
          onEdit={edit}
          onReset={(target, row) => void reset(target, row)}
          onSave={(target, groupRows) => void saveGroup(target, groupRows)}
        />
      ))}
    </section>
  );
}
