/**
 * Who a campaign or saved audience reaches (docs/messaging/SPEC.md 5.5): rows
 * of rules to include and rows to leave out — "customers of the Filament
 * Shop, but not of the Clothes Shop". Anything the rows can't show (nested
 * groups, product rules) is edited as JSON, which the API checks.
 */
import { useEffect, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { useOverview } from '@/features/email/api';
import { selectClass } from '@/features/email/ui';
import { useAudiences, useLists, useShops } from './api';

type Multi = 'customer_of' | 'connected_to' | 'on_list' | 'interested_in';
type RowRule = Multi | 'audience' | 'ordered_within' | 'not_ordered_for' | 'engaged_within' | 'trade' | 'status';

export interface Row {
  rule: RowRule;
  values?: string[];
  days?: number;
  flag?: string;
}

interface Rows {
  match: 'all' | 'any';
  include: Row[];
  exclude: Row[];
}

const RULE_LABEL: Record<RowRule, string> = {
  customer_of: 'Bought from',
  connected_to: 'Has any link with',
  on_list: 'On the list',
  interested_in: 'Interested in',
  audience: 'In the saved audience',
  ordered_within: 'Ordered in the last (days)',
  not_ordered_for: 'Has not ordered for (days)',
  engaged_within: 'Opened or clicked in the last (days)',
  trade: 'Trade',
  status: 'Email consent',
};

const MULTI: Multi[] = ['customer_of', 'connected_to', 'on_list', 'interested_in'];
const asList = (v: unknown): string[] | null => (typeof v === 'string' ? [v] : Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null);

/** One rule object → a row, or null when the rows can't show it. */
function ruleToRow(node: unknown): Row | null {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return null;
  const entries = Object.entries(node as Record<string, unknown>);
  if (entries.length !== 1) return null;
  const [key, v] = entries[0]!;
  if ((MULTI as string[]).includes(key)) {
    const values = asList(v);
    return values ? { rule: key as Multi, values } : null;
  }
  if (key === 'audience' && typeof v === 'string') return { rule: 'audience', flag: v };
  if (key === 'trade' && typeof v === 'boolean') return { rule: 'trade', flag: String(v) };
  if (key === 'status' && typeof v === 'string') return { rule: 'status', flag: v };
  if (key === 'last_order' && v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (Object.keys(o).length !== 1) return null;
    if (typeof o.within_days === 'number') return { rule: 'ordered_within', days: o.within_days };
    if (typeof o.older_than_days === 'number') return { rule: 'not_ordered_for', days: o.older_than_days };
  }
  if (key === 'engaged' && v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (typeof o.within_days === 'number' && (o.kind === undefined || o.kind === 'any') && Object.keys(o).every((k) => k === 'within_days' || k === 'kind')) {
      return { rule: 'engaged_within', days: o.within_days };
    }
  }
  return null;
}

function rowToRule(r: Row): Record<string, unknown> | null {
  if ((MULTI as string[]).includes(r.rule)) return r.values?.length ? { [r.rule]: r.values.length === 1 ? r.values[0] : r.values } : null;
  if (r.rule === 'audience') return r.flag ? { audience: r.flag } : null;
  if (r.rule === 'trade') return r.flag ? { trade: r.flag === 'true' } : null;
  if (r.rule === 'status') return r.flag ? { status: r.flag } : null;
  if (!r.days || r.days < 1) return null;
  if (r.rule === 'ordered_within') return { last_order: { within_days: r.days } };
  if (r.rule === 'not_ordered_for') return { last_order: { older_than_days: r.days } };
  return { engaged: { within_days: r.days, kind: 'any' } };
}

/** The flat segment the email system started with, as rows. */
function flatToRows(s: Record<string, unknown>): Rows | null {
  const known = ['status', 'interests_any', 'is_trade', 'last_order_within_days', 'last_order_older_than_days', 'engaged_within_days', 'lists_any'];
  if (!Object.keys(s).every((k) => known.includes(k))) return null;
  const include: Row[] = [];
  if (typeof s.status === 'string') include.push({ rule: 'status', flag: s.status });
  if (Array.isArray(s.interests_any) && s.interests_any.length) include.push({ rule: 'interested_in', values: s.interests_any as string[] });
  if (Array.isArray(s.lists_any) && s.lists_any.length) include.push({ rule: 'on_list', values: s.lists_any as string[] });
  if (typeof s.is_trade === 'boolean') include.push({ rule: 'trade', flag: String(s.is_trade) });
  if (typeof s.last_order_within_days === 'number') include.push({ rule: 'ordered_within', days: s.last_order_within_days });
  if (typeof s.last_order_older_than_days === 'number') include.push({ rule: 'not_ordered_for', days: s.last_order_older_than_days });
  if (typeof s.engaged_within_days === 'number') include.push({ rule: 'engaged_within', days: s.engaged_within_days });
  return { match: 'all', include, exclude: [] };
}

/** A segment as rows, or null when it needs the JSON editor. */
export function toRows(seg: Record<string, unknown> | null | undefined): Rows | null {
  const s = seg ?? {};
  if (Object.keys(s).length === 0) return { match: 'all', include: [], exclude: [] };
  const groups = ['all', 'any', 'none'];
  if (!Object.keys(s).some((k) => groups.includes(k))) return flatToRows(s);
  if (!Object.keys(s).every((k) => groups.includes(k)) || ('all' in s && 'any' in s)) return null;
  const read = (k: string): Row[] | null => {
    const list = s[k];
    if (list === undefined) return [];
    if (!Array.isArray(list)) return null;
    const rows = list.map(ruleToRow);
    return rows.every(Boolean) ? (rows as Row[]) : null;
  };
  const match = 'any' in s ? 'any' : 'all';
  const include = read(match);
  const exclude = read('none');
  return include && exclude ? { match, include, exclude } : null;
}

export function fromRows(r: Rows): Record<string, unknown> {
  const inc = r.include.map(rowToRule).filter(Boolean) as Record<string, unknown>[];
  const exc = r.exclude.map(rowToRule).filter(Boolean) as Record<string, unknown>[];
  const out: Record<string, unknown> = {};
  if (inc.length) out[r.match] = inc;
  if (exc.length) out.none = exc;
  return out;
}

function RowEditor({ row, onChange, onRemove, options }: { row: Row; onChange: (r: Row) => void; onRemove: () => void; options: Record<Multi | 'audience', Array<{ value: string; label: string }>> }) {
  const multi = (MULTI as string[]).includes(row.rule);
  return (
    <div className="flex flex-wrap items-start gap-2 rounded-md border border-[var(--color-border)] p-2">
      <select aria-label="Rule" className={`${selectClass} w-60`} value={row.rule} onChange={(e) => onChange({ rule: e.target.value as RowRule })}>
        {(Object.keys(RULE_LABEL) as RowRule[]).map((k) => <option key={k} value={k}>{RULE_LABEL[k]}</option>)}
      </select>
      <div className="min-w-48 flex-1">
        {multi && (
          <div className="flex flex-wrap gap-x-3 gap-y-1 pt-2">
            {options[row.rule as Multi].length === 0 && !(row.values ?? []).length && <span className="text-sm text-[var(--color-muted-foreground)]">None set up yet.</span>}
            {[
              ...options[row.rule as Multi],
              // A value saved earlier that is no longer offered (a shop or list renamed) stays visible.
              ...(row.values ?? []).filter((v) => !options[row.rule as Multi].some((o) => o.value === v)).map((v) => ({ value: v, label: `${v} (not found)` })),
            ].map((o) => (
              <label key={o.value} className="flex items-center gap-1 text-sm">
                <input
                  type="checkbox"
                  checked={(row.values ?? []).includes(o.value)}
                  onChange={(e) => {
                    const cur = row.values ?? [];
                    onChange({ ...row, values: e.target.checked ? [...cur, o.value] : cur.filter((v) => v !== o.value) });
                  }}
                />
                {o.label}
              </label>
            ))}
          </div>
        )}
        {row.rule === 'audience' && (
          <select aria-label="Saved audience" className={selectClass} value={row.flag ?? ''} onChange={(e) => onChange({ ...row, flag: e.target.value })}>
            <option value="">Choose…</option>
            {options.audience.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        )}
        {['ordered_within', 'not_ordered_for', 'engaged_within'].includes(row.rule) && (
          <Input aria-label="Days" type="number" min={1} className="w-32" value={row.days ?? ''} onChange={(e) => onChange({ ...row, days: e.target.value ? Number(e.target.value) : undefined })} />
        )}
        {row.rule === 'trade' && (
          <select aria-label="Trade" className={selectClass} value={row.flag ?? ''} onChange={(e) => onChange({ ...row, flag: e.target.value })}>
            <option value="">Choose…</option><option value="true">Trade customers</option><option value="false">Retail customers</option>
          </select>
        )}
        {row.rule === 'status' && (
          <select aria-label="Consent" className={selectClass} value={row.flag ?? ''} onChange={(e) => onChange({ ...row, flag: e.target.value })}>
            <option value="">Choose…</option><option value="all">Accepts all</option><option value="transactional_only">Transactional only</option>
          </select>
        )}
      </div>
      <Button size="sm" variant="ghost" onClick={onRemove}>Remove</Button>
    </div>
  );
}

export function AudienceBuilder({ value, onChange, disabled, excludeAudience }: { value: Record<string, unknown>; onChange: (v: Record<string, unknown>) => void; disabled?: boolean; excludeAudience?: string }) {
  const { data: shops } = useShops();
  const { data: lists } = useLists();
  const { data: audiences } = useAudiences();
  const { data: overview } = useOverview();
  const initialRows = useMemo(() => toRows(value), []); // eslint-disable-line react-hooks/exhaustive-deps
  const [mode, setMode] = useState<'rows' | 'json'>(initialRows ? 'rows' : 'json');
  const [rows, setRows] = useState<Rows>(initialRows ?? { match: 'all', include: [], exclude: [] });
  const [json, setJson] = useState(JSON.stringify(value ?? {}, null, 2));
  const [jsonError, setJsonError] = useState('');

  // A new value from outside (another campaign loaded) resets the editor.
  const key = JSON.stringify(value ?? {});
  useEffect(() => {
    if (mode === 'rows' && JSON.stringify(fromRows(rows)) === key) return;
    const r = toRows(value);
    if (r) {
      setRows(r);
      if (mode === 'json' && !jsonError) setJson(JSON.stringify(value ?? {}, null, 2));
    } else {
      setMode('json');
      setJson(JSON.stringify(value ?? {}, null, 2));
    }
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  const options = {
    customer_of: (shops?.shops ?? []).map((s) => ({ value: s.channelSlug, label: s.displayName })),
    connected_to: (shops?.shops ?? []).map((s) => ({ value: s.channelSlug, label: s.displayName })),
    on_list: (lists ?? []).map((l) => ({ value: l.name, label: `${l.name} (${l.contacts})` })),
    interested_in: (overview?.materials ?? []).map((m) => ({ value: m.key, label: m.name })),
    audience: (audiences ?? []).filter((a) => a.name !== excludeAudience).map((a) => ({ value: a.name, label: a.name })),
  };

  const update = (next: Rows) => {
    setRows(next);
    onChange(fromRows(next));
  };
  const section = (which: 'include' | 'exclude', title: string) => (
    <div className="space-y-2">
      <p className="text-sm font-medium">{title}</p>
      {rows[which].map((r, i) => (
        <RowEditor
          key={i}
          row={r}
          options={options}
          onChange={(nr) => update({ ...rows, [which]: rows[which].map((x, j) => (j === i ? nr : x)) })}
          onRemove={() => update({ ...rows, [which]: rows[which].filter((_, j) => j !== i) })}
        />
      ))}
      {!disabled && (
        <Button size="sm" variant="outline" onClick={() => update({ ...rows, [which]: [...rows[which], { rule: 'customer_of' }] })}>
          + Rule
        </Button>
      )}
    </div>
  );

  return (
    <fieldset disabled={disabled} className="space-y-3">
      <div className="flex items-center justify-between">
        {mode === 'rows' ? (
          <label className="flex items-center gap-2 text-sm">
            Include people who match
            <select aria-label="Match" className={`${selectClass} w-auto`} value={rows.match} onChange={(e) => update({ ...rows, match: e.target.value as 'all' | 'any' })}>
              <option value="all">all of</option>
              <option value="any">any of</option>
            </select>
            these rules
          </label>
        ) : (
          <span className="text-sm font-medium">Rules as JSON</span>
        )}
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            if (mode === 'rows') {
              setJson(JSON.stringify(fromRows(rows), null, 2));
              setMode('json');
            } else {
              const r = toRows(value);
              if (r) {
                setRows(r);
                setMode('rows');
              } else setJsonError('These rules are too detailed for the simple editor.');
            }
          }}
        >
          {mode === 'rows' ? 'Edit as JSON' : 'Simple editor'}
        </Button>
      </div>
      {mode === 'rows' ? (
        <>
          {section('include', rows.include.length ? 'Include' : 'Everyone (add a rule to narrow it)')}
          {section('exclude', 'Leave out people who match any of')}
        </>
      ) : (
        <>
          <Textarea
            aria-label="Audience rules JSON"
            className="min-h-48 font-mono text-xs"
            value={json}
            onChange={(e) => {
              setJson(e.target.value);
              try {
                const parsed = JSON.parse(e.target.value) as Record<string, unknown>;
                setJsonError('');
                onChange(parsed);
              } catch {
                setJsonError('Not valid JSON yet.');
              }
            }}
          />
          <p className="text-xs text-[var(--color-muted-foreground)]">
            Groups <code>all</code>, <code>any</code>, <code>none</code> of rules such as <code>{'{"customer_of": "filament-store"}'}</code>. See docs/email/MCP.md for every rule.
          </p>
        </>
      )}
      {jsonError && <p className="text-sm text-red-600">{jsonError}</p>}
    </fieldset>
  );
}
