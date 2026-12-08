/**
 * Integrations → eBay → Delivery costs (docs/ebay/SPEC.md § Delivery charges):
 * warehouse costs by weight, drop-ship costs per order, and the eBay postage
 * policy each row becomes.
 */
import * as React from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { useToast } from '@/hooks/use-toast';
import {
  describePush,
  useDeliveryCosts,
  usePushAllPolicies,
  useRemoveDeliveryCost,
  useSaveBand,
  useSaveSupplierCost,
  type DeliveryBand,
  type SupplierCost,
} from './api';
import { ChannelPicker, useEbayChannel } from './channel-picker';

const AMOUNT = /^\d+(\.\d{1,2})?$/;

/** The same rules as the server: a positive weight limit not already used, a positive cost. */
export function validateBand(input: { id?: string; maxWeightKg: string; cost: string; additionalItemCost: string }, others: DeliveryBand[]): string | null {
  const w = Number(input.maxWeightKg);
  if (!input.maxWeightKg.trim() || !Number.isFinite(w) || w <= 0) return 'Enter a weight limit above 0 kg.';
  if (others.some((b) => b.id !== input.id && Number(b.maxWeightKg) === w)) return `There is already a band up to ${w} kg.`;
  if (!AMOUNT.test(input.cost.trim()) || Number(input.cost) <= 0) return 'Enter a cost above £0, like 3.95.';
  if (input.additionalItemCost.trim() && !AMOUNT.test(input.additionalItemCost.trim())) return 'Each additional item must be an amount, like 1.00, or blank.';
  return null;
}

export function validateSupplierCost(cost: string): string | null {
  if (!AMOUNT.test(cost.trim()) || Number(cost) <= 0) return 'Enter a cost above £0, like 4.95.';
  return null;
}

const money = (v: string | null, currency: string) =>
  v === null ? '—' : new Intl.NumberFormat('en-GB', { style: 'currency', currency }).format(Number(v));

export interface BandEditorProps {
  bands: DeliveryBand[];
  currency: string;
  onSave: (band: { id?: string; maxWeightKg: string; cost: string; additionalItemCost: string | null }) => void;
  onRemove: (id: string) => void;
  busy?: boolean;
}

export function BandsTable({ bands, currency, onSave, onRemove, busy }: BandEditorProps) {
  const empty = { id: undefined as string | undefined, maxWeightKg: '', cost: '', additionalItemCost: '' };
  const [draft, setDraft] = React.useState(empty);
  const [error, setError] = React.useState<string | null>(null);
  const sorted = [...bands].sort((a, b) => Number(a.maxWeightKg) - Number(b.maxWeightKg));

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const problem = validateBand(draft, bands);
    setError(problem);
    if (problem) return;
    onSave({ id: draft.id, maxWeightKg: draft.maxWeightKg.trim(), cost: draft.cost.trim(), additionalItemCost: draft.additionalItemCost.trim() || null });
    setDraft(empty);
  };

  return (
    <div className="space-y-3">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-[var(--color-muted-foreground)]">
            <th className="py-1">Up to (kg)</th>
            <th>Cost</th>
            <th>Each additional item</th>
            <th>eBay policy</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {sorted.map((b) => (
            <tr key={b.id} className="border-t border-[var(--color-border)]">
              <td className="py-1">{Number(b.maxWeightKg)}</td>
              <td>{money(b.cost, currency)}</td>
              <td>{b.additionalItemCost ? money(b.additionalItemCost, currency) : 'None'}</td>
              <td>{b.lastError ? <span className="text-[var(--color-destructive)]">{b.lastError}</span> : b.fulfilmentPolicyId ? 'On eBay' : 'Not sent yet'}</td>
              <td className="space-x-1 text-right">
                <Button size="sm" variant="ghost" onClick={() => setDraft({ id: b.id, maxWeightKg: String(Number(b.maxWeightKg)), cost: b.cost, additionalItemCost: b.additionalItemCost ?? '' })}>
                  Edit
                </Button>
                <Button size="sm" variant="ghost" onClick={() => onRemove(b.id)} disabled={busy}>
                  Remove
                </Button>
              </td>
            </tr>
          ))}
          {sorted.length === 0 ? (
            <tr>
              <td colSpan={5} className="py-2 text-[var(--color-muted-foreground)]">
                No weight bands yet. Warehouse products are held back from eBay until their weight falls in a band.
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
      <form onSubmit={submit} className="flex flex-wrap items-end gap-2" aria-label={draft.id ? 'Change weight band' : 'Add weight band'}>
        <label className="text-sm">
          Up to (kg)
          <Input aria-label="Up to (kg)" value={draft.maxWeightKg} onChange={(e) => setDraft({ ...draft, maxWeightKg: e.target.value })} className="w-28" />
        </label>
        <label className="text-sm">
          Cost
          <Input aria-label="Cost" value={draft.cost} onChange={(e) => setDraft({ ...draft, cost: e.target.value })} className="w-28" />
        </label>
        <label className="text-sm">
          Each additional item
          <Input aria-label="Each additional item" value={draft.additionalItemCost} onChange={(e) => setDraft({ ...draft, additionalItemCost: e.target.value })} className="w-28" />
        </label>
        <Button type="submit" disabled={busy}>
          {draft.id ? 'Save band' : 'Add band'}
        </Button>
        {draft.id ? (
          <Button type="button" variant="ghost" onClick={() => setDraft(empty)}>
            Cancel
          </Button>
        ) : null}
      </form>
      {error ? (
        <p role="alert" className="text-sm text-[var(--color-destructive)]">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function SupplierCostsTable({ rows, currency, onSave, busy }: { rows: SupplierCost[]; currency: string; onSave: (supplierId: string, cost: string) => void; busy?: boolean }) {
  const [edits, setEdits] = React.useState<Record<string, string>>({});
  const [errors, setErrors] = React.useState<Record<string, string | null>>({});
  if (rows.length === 0) return <p className="text-sm text-[var(--color-muted-foreground)]">No supplier takes drop-ship orders.</p>;
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="text-left text-[var(--color-muted-foreground)]">
          <th className="py-1">Supplier</th>
          <th>Cost per order</th>
          <th>Dispatch</th>
          <th>eBay policy</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {rows.map((s) => {
          const value = edits[s.supplierId] ?? s.cost ?? s.shopCharge ?? '';
          return (
            <tr key={s.supplierId} className="border-t border-[var(--color-border)]">
              <td className="py-1">{s.supplierName}</td>
              <td>
                <Input aria-label={`Cost per order for ${s.supplierName}`} value={value} onChange={(e) => setEdits({ ...edits, [s.supplierId]: e.target.value })} className="w-28" />
                {s.cost === null && s.shopCharge ? <span className="ml-2 text-xs text-[var(--color-muted-foreground)]">from the shops’ charge of {money(s.shopCharge, currency)}, not saved yet</span> : null}
                {errors[s.supplierId] ? (
                  <p role="alert" className="text-xs text-[var(--color-destructive)]">
                    {errors[s.supplierId]}
                  </p>
                ) : null}
              </td>
              <td>{s.dispatchDays} day{s.dispatchDays === 1 ? '' : 's'}</td>
              <td>{s.lastError ? <span className="text-[var(--color-destructive)]">{s.lastError}</span> : s.fulfilmentPolicyId ? 'On eBay' : 'Not sent yet'}</td>
              <td className="text-right">
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    const problem = validateSupplierCost(value);
                    setErrors({ ...errors, [s.supplierId]: problem });
                    if (!problem) onSave(s.supplierId, value.trim());
                  }}
                >
                  Save
                </Button>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

export function DeliveryCostsPanel() {
  const { channel, channels, select } = useEbayChannel();
  const channelId = channel?.channelId ?? '';
  const { data, isLoading, error } = useDeliveryCosts(channel?.channelId);
  const saveBand = useSaveBand(channelId);
  const saveSupplier = useSaveSupplierCost(channelId);
  const remove = useRemoveDeliveryCost(channelId);
  const pushAll = usePushAllPolicies(channelId);
  const { toast } = useToast();
  const report = { onSuccess: (r: Parameters<typeof describePush>[0]) => toast({ title: describePush(r) }), onError: (e: Error) => toast({ title: 'Not saved', description: e.message, variant: 'destructive' as const }) };

  if (!channel) return <p className="text-sm">No eBay channel is set up.</p>;
  if (isLoading) return <p className="text-sm">Loading…</p>;
  if (error || !data) return <p className="text-sm text-[var(--color-destructive)]">Could not load delivery costs: {error?.message}</p>;
  const busy = saveBand.isPending || saveSupplier.isPending || remove.isPending;

  return (
    <div className="space-y-4">
      <ChannelPicker channels={channels} value={channel.channelId} onChange={select} />
      <Card>
        <CardHeader>
          <CardTitle>Warehouse stock, by weight</CardTitle>
          <CardDescription>What a buyer pays for postage, VAT included, for products sent from our warehouse. A product uses the first band its weight fits in.</CardDescription>
        </CardHeader>
        <CardContent>
          <BandsTable bands={data.bands} currency={data.currency} busy={busy} onSave={(b) => saveBand.mutate(b, report)} onRemove={(id) => remove.mutate(id)} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Drop-ship, per order</CardTitle>
          <CardDescription>One charge however many units of a listing are bought, VAT included. Changing it here never changes the shops’ delivery charge.</CardDescription>
        </CardHeader>
        <CardContent>
          <SupplierCostsTable rows={data.suppliers} currency={data.currency} busy={busy} onSave={(supplierId, cost) => saveSupplier.mutate({ supplierId, cost }, report)} />
        </CardContent>
      </Card>
      <Button variant="outline" disabled={pushAll.isPending} onClick={() => pushAll.mutate(undefined, { onSuccess: (rows) => toast({ title: `Sent ${rows.filter((r) => r.pushed === 'created' || r.pushed === 'updated').length} postage policies to eBay` }) })}>
        Push every cost to eBay
      </Button>
    </div>
  );
}
