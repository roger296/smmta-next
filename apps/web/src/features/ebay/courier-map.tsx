/**
 * The courier map (runbook section 8): our courier names → eBay carrier codes,
 * used when tracking is uploaded. A courier that is not here is sent to eBay
 * as "Other" and noted on the order.
 */
import * as React from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { useToast } from '@/hooks/use-toast';
import { useEbaySettings, type EbayChannelStatus } from './api';

type Row = { name: string; code: string };

export function CourierMapEditor({ map, onSave, saving }: { map: Record<string, string>; onSave: (map: Record<string, string>) => void; saving?: boolean }) {
  const [rows, setRows] = React.useState<Row[]>(() => Object.entries(map).map(([name, code]) => ({ name, code })));
  React.useEffect(() => setRows(Object.entries(map).map(([name, code]) => ({ name, code }))), [map]);
  const set = (i: number, patch: Partial<Row>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const save = () => {
    const out: Record<string, string> = {};
    for (const r of rows) if (r.name.trim() && r.code.trim()) out[r.name.trim()] = r.code.trim();
    onSave(out);
  };
  return (
    <div className="space-y-2 text-sm">
      <table className="w-full">
        <thead>
          <tr className="text-left text-[var(--color-muted-foreground)]">
            <th className="font-normal">Our courier name</th>
            <th className="font-normal">eBay carrier code</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              <td className="pr-2 py-1">
                <Input aria-label={`Courier ${i + 1}`} value={r.name} onChange={(e) => set(i, { name: e.target.value })} />
              </td>
              <td className="pr-2 py-1">
                <Input aria-label={`eBay code ${i + 1}`} value={r.code} onChange={(e) => set(i, { code: e.target.value })} />
              </td>
              <td>
                <Button variant="ghost" size="sm" onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}>
                  Remove
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="flex gap-2">
        <Button variant="outline" size="sm" onClick={() => setRows((rs) => [...rs, { name: '', code: '' }])}>
          Add courier
        </Button>
        <Button size="sm" onClick={save} disabled={saving}>
          Save courier map
        </Button>
      </div>
    </div>
  );
}

export function CourierMapCard({ channel }: { channel: EbayChannelStatus }) {
  const settings = useEbaySettings();
  const { toast } = useToast();
  return (
    <Card>
      <CardHeader>
        <CardTitle>Couriers</CardTitle>
        <CardDescription>
          How each courier is named to eBay when tracking is uploaded. A name matches the start of the courier on the order, so “Royal Mail” covers “Royal Mail Tracked 48”. Couriers not listed go to eBay as “Other” and are noted on the order.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <CourierMapEditor
          map={channel.settings.carrierMap}
          saving={settings.isPending}
          onSave={(carrierMap) =>
            settings.mutate(
              { channelId: channel.channelId, patch: { carrierMap } },
              { onSuccess: () => toast({ title: 'Courier map saved' }), onError: (e) => toast({ title: 'Not saved', description: e.message, variant: 'destructive' }) },
            )
          }
        />
      </CardContent>
    </Card>
  );
}
