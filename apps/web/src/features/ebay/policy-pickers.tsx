/**
 * The seller's payment and returns policies, read from eBay; the chosen ones
 * are stored on the channel (decision B11). Also the button that creates the
 * inventory locations.
 */
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useToast } from '@/hooks/use-toast';
import { useEbaySettings, useEnsureLocations, useSellerPolicies, type EbayChannelStatus } from './api';

export function PolicyPickers({ channel }: { channel: EbayChannelStatus }) {
  const connected = channel.account?.status === 'connected';
  const policies = useSellerPolicies(channel.channelId, connected);
  const settings = useEbaySettings();
  const locations = useEnsureLocations(channel.channelId);
  const { toast } = useToast();
  if (!connected) return null;
  const save = (patch: { paymentPolicyId?: string | null; returnPolicyId?: string | null }) =>
    settings.mutate({ channelId: channel.channelId, patch }, { onSuccess: () => toast({ title: 'Policy saved' }) });
  return (
    <Card>
      <CardHeader>
        <CardTitle>Payment and returns policies</CardTitle>
        <CardDescription>Created in eBay Seller Hub; choose which ones listings use. Postage policies come from the Delivery costs page.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {policies.error ? <p className="text-[var(--color-destructive)]">Could not read the policies from eBay: {policies.error.message}</p> : null}
        <label className="flex items-center gap-2">
          Payment policy
          <select aria-label="Payment policy" className="rounded-md border border-[var(--color-border)] px-2 py-1" value={channel.settings.paymentPolicyId ?? ''} onChange={(e) => save({ paymentPolicyId: e.target.value || null })}>
            <option value="">Choose…</option>
            {(policies.data?.payment ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2">
          Returns policy
          <select aria-label="Returns policy" className="rounded-md border border-[var(--color-border)] px-2 py-1" value={channel.settings.returnPolicyId ?? ''} onChange={(e) => save({ returnPolicyId: e.target.value || null })}>
            <option value="">Choose…</option>
            {(policies.data?.returns ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <Button
          variant="outline"
          disabled={locations.isPending}
          onClick={() =>
            locations.mutate(undefined, {
              onSuccess: (rows) => {
                const skipped = rows.filter((r) => r.outcome === 'skipped');
                toast({ title: `Locations ready: ${rows.length - skipped.length}`, description: skipped.length ? `Skipped: ${skipped.map((s) => `${s.name} (${s.reason})`).join('; ')}` : undefined });
              },
              onError: (e) => toast({ title: 'Locations not created', description: e.message, variant: 'destructive' }),
            })
          }
        >
          Create stock locations on eBay
        </Button>
      </CardContent>
    </Card>
  );
}
