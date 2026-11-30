import { useEffect, useState } from 'react';
import { createFileRoute } from '@tanstack/react-router';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { patch, post, put, useEmailMutation } from '@/features/email/api';
import { Field, errorText, selectClass } from '@/features/email/ui';
import { useChannelModes, useLists, useShopReport, useShops, useWhatsappTemplates, type Shop } from '@/features/messaging/api';

/**
 * Shops and lists (docs/messaging/SPEC.md 4.1, D2, D3). Each shop sends under
 * its own name, from its own web address, in its own colours. Each list has a
 * usual shop, but any shop may send to any list.
 */
export const Route = createFileRoute('/_authed/messaging/shops/')({ component: ShopsPage });

type ShopForm = Partial<Pick<Shop, 'displayName' | 'fromName' | 'fromEmail' | 'replyTo' | 'baseUrl' | 'logoUrl' | 'footerNote' | 'isActive' | 'digestEnabled' | 'digestKind' | 'smsSender' | 'whatsappSender'>> & { accent?: string; button?: string };

function ShopEditor({ shop }: { shop: Shop }) {
  const [f, setF] = useState<ShopForm>({});
  useEffect(() => {
    setF({ ...shop, accent: shop.theme.accent ?? '', button: shop.theme.button ?? '' });
  }, [shop]);
  const save = useEmailMutation(() =>
    patch(`/messaging/shops/${shop.id}`, {
      displayName: f.displayName,
      fromName: f.fromName,
      fromEmail: f.fromEmail,
      replyTo: f.replyTo,
      baseUrl: f.baseUrl,
      logoUrl: f.logoUrl || null,
      footerNote: f.footerNote || null,
      smsSender: f.smsSender || null,
      whatsappSender: f.whatsappSender || null,
      isActive: f.isActive,
      digestEnabled: f.digestEnabled,
      digestKind: f.digestKind,
      theme: { ...(f.accent ? { accent: f.accent } : {}), ...(f.button ? { button: f.button } : {}) },
    }),
  );
  const text = (k: keyof ShopForm, label: string, hint?: string) => (
    <Field label={label} hint={hint}>
      <Input aria-label={label} value={String(f[k] ?? '')} onChange={(e) => setF({ ...f, [k]: e.target.value })} />
    </Field>
  );
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">
          {shop.displayName} <span className="text-sm font-normal text-[var(--color-muted-foreground)]">· {shop.channelSlug}{shop.isDefault ? ' · main shop' : ''}{shop.isActive ? '' : ' · switched off'}</span>
        </CardTitle>
      </CardHeader>
      <CardContent className="grid gap-3 md:grid-cols-2">
        {text('displayName', 'Name', 'Shown at the top of every email')}
        {text('fromName', 'From name')}
        {text('fromEmail', 'From address', 'Must be on the domain authenticated with SendGrid, or the main From address is used')}
        {text('replyTo', 'Reply-To')}
        {text('baseUrl', 'Web address', 'Every link in this shop’s emails, and its unsubscribe page')}
        {text('logoUrl', 'Logo URL', 'Optional; the name is shown when empty')}
        {text('accent', 'Link colour', 'e.g. #3B5266')}
        {text('button', 'Button colour', 'Optional, e.g. #E8537A')}
        {text('footerNote', 'Footer note', 'Optional line above the legal footer')}
        {text('smsSender', 'SMS sender', 'Twilio Messaging Service SID (MG…) or sending number; texts need one')}
        {text('whatsappSender', 'WhatsApp sender', 'Twilio Messaging Service SID (MG…) or the WhatsApp sender number')}
        <Field label="Weekly digest">
          <select aria-label="Weekly digest" className={selectClass} value={f.digestEnabled ? (f.digestKind ?? 'materials') : 'off'} onChange={(e) => setF({ ...f, digestEnabled: e.target.value !== 'off', ...(e.target.value !== 'off' ? { digestKind: e.target.value as 'materials' | 'categories' } : {}) })}>
            <option value="off">Off</option>
            <option value="materials">By material</option>
            <option value="categories">By category</option>
          </select>
        </Field>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={Boolean(f.isActive)} onChange={(e) => setF({ ...f, isActive: e.target.checked })} /> Active (can send)</label>
        <div className="flex items-center gap-2 md:col-span-2">
          <Button size="sm" onClick={() => save.mutate(undefined)} disabled={save.isPending}>Save</Button>
          {save.isSuccess && <span className="text-sm">Saved.</span>}
          {save.error && <span className="text-sm text-red-600">{errorText(save.error)}</span>}
        </div>
      </CardContent>
    </Card>
  );
}

function AddShop({ channels }: { channels: Array<{ id: string; slug: string; name: string }> }) {
  const [f, setF] = useState({ channelId: '', displayName: '', fromEmail: 'sales@cleverdeals.net', baseUrl: 'https://' });
  const add = useEmailMutation(() => post('/messaging/shops', f));
  if (channels.length === 0) return <p className="text-sm text-[var(--color-muted-foreground)]">Every sales channel has a shop. Add a sales channel under Channels first to add another shop.</p>;
  return (
    <Card>
      <CardHeader><CardTitle className="text-base">Add a shop</CardTitle></CardHeader>
      <CardContent className="grid gap-3 md:grid-cols-2">
        <Field label="Sales channel">
          <select aria-label="Sales channel" className={selectClass} value={f.channelId} onChange={(e) => setF({ ...f, channelId: e.target.value })}>
            <option value="">Choose…</option>
            {channels.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.slug})</option>)}
          </select>
        </Field>
        <Field label="Name"><Input aria-label="New shop name" placeholder="CleverDeals Wine Shop" value={f.displayName} onChange={(e) => setF({ ...f, displayName: e.target.value })} /></Field>
        <Field label="From address"><Input aria-label="New shop from" value={f.fromEmail} onChange={(e) => setF({ ...f, fromEmail: e.target.value })} /></Field>
        <Field label="Web address"><Input aria-label="New shop address" value={f.baseUrl} onChange={(e) => setF({ ...f, baseUrl: e.target.value })} /></Field>
        <div className="flex items-center gap-2 md:col-span-2">
          <Button size="sm" disabled={!f.channelId || !f.displayName || add.isPending} onClick={() => add.mutate(undefined)}>Add shop</Button>
          {add.error && <span className="text-sm text-red-600">{errorText(add.error)}</span>}
        </div>
      </CardContent>
    </Card>
  );
}

function TemplatesCard() {
  const { data: templates } = useWhatsappTemplates();
  const { data: shops } = useShops();
  const [f, setF] = useState({ name: '', contentSid: '', category: 'marketing', body: '', brandId: '' });
  const add = useEmailMutation(() => post('/messaging/whatsapp-templates', { ...f, brandId: f.brandId || null }));
  const toggle = useEmailMutation((v: { id: string; isActive: boolean }) => patch(`/messaging/whatsapp-templates/${v.id}`, { isActive: v.isActive }));
  return (
    <Card>
      <CardHeader><CardTitle className="text-base">WhatsApp templates</CardTitle></CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="text-[var(--color-muted-foreground)]">
          Create and submit each template in Twilio (Content Template Builder) for Meta's approval, then add it here with its Content SID. Write its wording with {'{{1}}'}, {'{{2}}'}… where the fill-ins go.
        </p>
        <table className="w-full">
          <thead><tr className="text-left"><th>Name</th><th>Shop</th><th>Category</th><th>Wording</th><th /></tr></thead>
          <tbody>
            {(templates ?? []).map((t) => (
              <tr key={t.id} className="border-t border-[var(--color-border)] align-top">
                <td className="py-1">{t.name}</td>
                <td>{shops?.shops.find((s) => s.id === t.brandId)?.displayName ?? 'Any shop'}</td>
                <td>{t.category}</td>
                <td className="max-w-md whitespace-pre-wrap">{t.body}</td>
                <td><Button size="sm" variant="ghost" onClick={() => toggle.mutate({ id: t.id, isActive: !t.isActive })}>{t.isActive ? 'Switch off' : 'Switch on'}</Button></td>
              </tr>
            ))}
            {(templates ?? []).length === 0 && <tr><td colSpan={5} className="py-2 text-[var(--color-muted-foreground)]">None yet.</td></tr>}
          </tbody>
        </table>
        <div className="grid gap-2 md:grid-cols-2">
          <Input aria-label="Template name" placeholder="Name, e.g. Winter sale" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          <Input aria-label="Content SID" placeholder="Content SID (HX…)" value={f.contentSid} onChange={(e) => setF({ ...f, contentSid: e.target.value })} />
          <select aria-label="Template category" className={selectClass} value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}>
            <option value="marketing">Marketing</option>
            <option value="utility">Utility (orders, requested alerts)</option>
          </select>
          <select aria-label="Template shop" className={selectClass} value={f.brandId} onChange={(e) => setF({ ...f, brandId: e.target.value })}>
            <option value="">Any shop</option>
            {(shops?.shops ?? []).map((s) => <option key={s.id} value={s.id}>{s.displayName}</option>)}
          </select>
          <Input aria-label="Template wording" className="md:col-span-2" placeholder="Wording, e.g. Hi {{1}}, our winter sale starts today: {{2}}" value={f.body} onChange={(e) => setF({ ...f, body: e.target.value })} />
        </div>
        <Button size="sm" disabled={!f.name || !f.contentSid || !f.body || add.isPending} onClick={() => add.mutate(undefined, { onSuccess: () => setF({ name: '', contentSid: '', category: 'marketing', body: '', brandId: '' }) })}>Add template</Button>
        {(add.error || toggle.error) && <p className="text-red-600">{errorText(add.error ?? toggle.error)}</p>}
      </CardContent>
    </Card>
  );
}

function ListsCard() {
  const { data: lists } = useLists();
  const { data: shops } = useShops();
  const set = useEmailMutation((v: { name: string; defaultBrandId: string | null }) => put(`/messaging/lists/${encodeURIComponent(v.name)}`, { defaultBrandId: v.defaultBrandId }));
  return (
    <Card>
      <CardHeader><CardTitle className="text-base">Lists</CardTitle></CardHeader>
      <CardContent className="space-y-2 text-sm">
        <p className="text-[var(--color-muted-foreground)]">A list’s usual shop connects its people to that shop. Any shop can still send to any list.</p>
        <table className="w-full">
          <thead><tr className="text-left"><th>List</th><th>Contacts</th><th>Usual shop</th></tr></thead>
          <tbody>
            {(lists ?? []).map((l) => (
              <tr key={l.name} className="border-t border-[var(--color-border)]">
                <td className="py-1">{l.name}</td>
                <td>{l.contacts}</td>
                <td>
                  <select aria-label={`Usual shop for ${l.name}`} className={`${selectClass} w-64`} value={l.defaultBrandId ?? ''} onChange={(e) => set.mutate({ name: l.name, defaultBrandId: e.target.value || null })}>
                    <option value="">None</option>
                    {(shops?.shops ?? []).map((s) => <option key={s.id} value={s.id}>{s.displayName}</option>)}
                  </select>
                </td>
              </tr>
            ))}
            {(lists ?? []).length === 0 && <tr><td colSpan={3} className="py-2 text-[var(--color-muted-foreground)]">No lists yet. Tag contacts with a list name when importing.</td></tr>}
          </tbody>
        </table>
        {set.error && <p className="text-red-600">{errorText(set.error)}</p>}
      </CardContent>
    </Card>
  );
}

function ReportCard() {
  const [days, setDays] = useState(30);
  const { data, error } = useShopReport(days);
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between">
        <CardTitle className="text-base">By shop and channel</CardTitle>
        <select aria-label="Report period" className={`${selectClass} w-40`} value={days} onChange={(e) => setDays(Number(e.target.value))}>
          {[7, 30, 90, 365].map((d) => <option key={d} value={d}>Last {d} days</option>)}
        </select>
      </CardHeader>
      <CardContent className="overflow-x-auto text-sm">
        {error && <p className="text-red-600">{errorText(error)}</p>}
        <table className="w-full">
          <thead>
            <tr className="text-left">
              <th>Shop</th><th>Channel</th><th>Sent</th><th>Delivered</th><th>Clicked</th><th>Bounced</th><th>Complaints</th><th>Orders</th><th>Revenue (ex VAT)</th><th>Per 1,000 sent</th>
            </tr>
          </thead>
          <tbody>
            {(data ?? []).map((r) => (
              <tr key={`${r.brandId}-${r.channel}`} className="border-t border-[var(--color-border)]">
                <td className="py-1">{r.shop}</td><td>{r.channel}</td><td>{r.sent}</td><td>{r.delivered}</td><td>{r.clicked}</td><td>{r.bounced}</td><td>{r.complained}</td><td>{r.orders}</td>
                <td>£{r.revenueExVat.toFixed(2)}</td><td>£{r.revenuePer1000.toFixed(2)}</td>
              </tr>
            ))}
            {data && data.length === 0 && <tr><td colSpan={10} className="py-2 text-[var(--color-muted-foreground)]">Nothing sent in this period.</td></tr>}
          </tbody>
        </table>
        <p className="mt-2 text-xs text-[var(--color-muted-foreground)]">An order counts under the shop it was placed at, whichever shop’s message led to it.</p>
      </CardContent>
    </Card>
  );
}

function ShopsPage() {
  const { data, error } = useShops();
  const { data: modes } = useChannelModes();
  if (error) return <p className="text-sm text-red-600">{errorText(error)}</p>;
  if (!data) return <p className="text-sm">Loading…</p>;
  return (
    <div className="space-y-4">
      {modes && (
        <p className="text-sm">
          Sending: email <strong>{modes.modes.email}</strong> · SMS <strong>{modes.modes.sms}</strong> · WhatsApp <strong>{modes.modes.whatsapp}</strong>. Each channel is switched on separately on the server.
        </p>
      )}
      <ReportCard />
      {data.shops.map((s) => <ShopEditor key={s.id} shop={s} />)}
      <AddShop channels={data.channelsWithoutShop} />
      <TemplatesCard />
      <ListsCard />
    </div>
  );
}
