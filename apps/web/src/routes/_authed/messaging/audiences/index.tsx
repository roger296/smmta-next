import { useState } from 'react';
import { createFileRoute } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useDebounce } from '@/hooks/use-debounce';
import { patch, post, useEmailMutation } from '@/features/email/api';
import { Field, errorText, selectClass } from '@/features/email/ui';
import { apiFetch } from '@/lib/api-client';
import { useAudiences, useShops, type AudiencePreview, type SavedAudience } from '@/features/messaging/api';
import { AudienceBuilder } from '@/features/messaging/audience-builder';

/**
 * Saved audiences (docs/messaging/SPEC.md 5.5): rules with a name, used by
 * campaigns and by Claude — "Filament customers who never bought clothes".
 */
export const Route = createFileRoute('/_authed/messaging/audiences/')({ component: AudiencesPage });

function Editor({ audience, onDone }: { audience: SavedAudience | null; onDone: () => void }) {
  const { data: shops } = useShops();
  const [name, setName] = useState(audience?.name ?? '');
  const [description, setDescription] = useState(audience?.description ?? '');
  const [tree, setTree] = useState<Record<string, unknown>>(audience?.tree ?? {});
  const [brandId, setBrandId] = useState('');
  const debounced = useDebounce(tree, 400);
  const preview = useQuery({
    queryKey: ['email', 'audience-preview', debounced, brandId],
    queryFn: () => post<AudiencePreview>('/messaging/audiences/preview', { tree: debounced, brandId: brandId || null }),
    retry: false,
  });
  const save = useEmailMutation(() =>
    audience ? patch(`/messaging/audiences/${audience.id}`, { name, description: description || null, tree }) : post('/messaging/audiences', { name, description: description || null, tree }),
  );
  return (
    <Card>
      <CardHeader><CardTitle className="text-base">{audience ? `Edit “${audience.name}”` : 'New audience'}</CardTitle></CardHeader>
      <CardContent className="space-y-3">
        <div className="grid gap-3 md:grid-cols-2">
          <Field label="Name"><Input aria-label="Audience name" value={name} onChange={(e) => setName(e.target.value)} /></Field>
          <Field label="Description"><Input aria-label="Audience description" value={description} onChange={(e) => setDescription(e.target.value)} /></Field>
        </div>
        <AudienceBuilder value={tree} onChange={setTree} excludeAudience={audience?.name} />
        <div className="flex flex-wrap items-center gap-2 border-t border-[var(--color-border)] pt-3 text-sm">
          <span>Count as if sent by</span>
          <select aria-label="Count for shop" className={`${selectClass} w-64`} value={brandId} onChange={(e) => setBrandId(e.target.value)}>
            <option value="">The main shop</option>
            {(shops?.shops ?? []).map((s) => <option key={s.id} value={s.id}>{s.displayName}</option>)}
          </select>
        </div>
        <p data-testid="audience-count" className="text-sm">
          {preview.isFetching
            ? 'Counting…'
            : preview.data
              ? `${preview.data.count} reachable by marketing email (${preview.data.matched} match the rules${Object.keys(preview.data.excluded).length ? `; left out: ${Object.entries(preview.data.excluded).map(([k, v]) => `${k.replace(/_/g, ' ')} ${v}`).join(', ')}` : ''}). ${preview.data.description}.`
              : ''}
        </p>
        {preview.error && <p className="text-sm text-red-600">{errorText(preview.error)}</p>}
        <div className="flex gap-2">
          <Button disabled={!name.trim() || save.isPending} onClick={() => save.mutate(undefined, { onSuccess: onDone })}>Save audience</Button>
          <Button variant="ghost" onClick={onDone}>Close</Button>
          {save.error && <span className="text-sm text-red-600">{errorText(save.error)}</span>}
        </div>
      </CardContent>
    </Card>
  );
}

function AudiencesPage() {
  const { data, error } = useAudiences();
  const [editing, setEditing] = useState<SavedAudience | 'new' | null>(null);
  const remove = useEmailMutation((id: string) => apiFetch(`/messaging/audiences/${id}`, { method: 'DELETE' }));
  if (error) return <p className="text-sm text-red-600">{errorText(error)}</p>;
  return (
    <div className="space-y-4">
      {editing ? (
        <Editor key={editing === 'new' ? 'new' : editing.id} audience={editing === 'new' ? null : editing} onDone={() => setEditing(null)} />
      ) : (
        <Button onClick={() => setEditing('new')}>New audience</Button>
      )}
      <Card>
        <CardContent className="overflow-x-auto p-0">
          <table className="w-full text-sm">
            <thead><tr className="border-b border-[var(--color-border)] text-left"><th className="px-3 py-2">Name</th><th className="px-3 py-2">Rules</th><th className="px-3 py-2">By</th><th className="px-3 py-2" /></tr></thead>
            <tbody>
              {(data ?? []).map((a) => (
                <tr key={a.id} className="border-b border-[var(--color-border)] last:border-0">
                  <td className="px-3 py-2"><strong>{a.name}</strong>{a.description ? <span className="block text-xs text-[var(--color-muted-foreground)]">{a.description}</span> : null}</td>
                  <td className="px-3 py-2">{a.summary}</td>
                  <td className="px-3 py-2">{a.createdBy}</td>
                  <td className="px-3 py-2 text-right">
                    <Button size="sm" variant="outline" onClick={() => setEditing(a)}>Edit</Button>{' '}
                    <Button size="sm" variant="ghost" onClick={() => confirm(`Delete “${a.name}”?`) && remove.mutate(a.id)}>Delete</Button>
                  </td>
                </tr>
              ))}
              {(data ?? []).length === 0 && <tr><td colSpan={4} className="px-3 py-4 text-[var(--color-muted-foreground)]">No saved audiences yet. Claude can save them too (email_save_audience).</td></tr>}
            </tbody>
          </table>
        </CardContent>
      </Card>
      {remove.error && <p className="text-sm text-red-600">{errorText(remove.error)}</p>}
    </div>
  );
}
