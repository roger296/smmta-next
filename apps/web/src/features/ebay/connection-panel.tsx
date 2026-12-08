/**
 * Integrations → eBay → Connection (docs/ebay/SPEC.md § Admin UI): the
 * account, environment, token expiry, each switch's state, today's calls,
 * Pause, and "Connect to eBay".
 */
import * as React from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useToast } from '@/hooks/use-toast';
import {
  SWITCH_LABELS,
  describeSwitch,
  useEbayConnect,
  useEbayPause,
  useEbayStatus,
  type EbayChannelStatus,
  type EbayStatus,
} from './api';
import { NotificationsCard } from './notifications-card';
import { PolicyPickers } from './policy-pickers';
import { CourierMapCard } from './courier-map';

function formatDate(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
}

export type ConnectionState = 'not-connected' | 'connected' | 'paused' | 'expiring' | 'revoked';

export function connectionState(ch: EbayChannelStatus): ConnectionState {
  if (!ch.account || ch.account.status === 'disconnected') return 'not-connected';
  if (ch.account.status === 'revoked' || ch.account.status === 'expired') return 'revoked';
  if (ch.paused) return 'paused';
  if (ch.account.expiringSoon) return 'expiring';
  return 'connected';
}

const STATE_BADGE: Record<ConnectionState, { label: string; variant: 'default' | 'secondary' | 'destructive' | 'outline' }> = {
  'not-connected': { label: 'Not connected', variant: 'outline' },
  connected: { label: 'Connected', variant: 'default' },
  paused: { label: 'Paused', variant: 'secondary' },
  expiring: { label: 'Authorisation expiring soon', variant: 'destructive' },
  revoked: { label: 'Authorisation withdrawn', variant: 'destructive' },
};

export interface ChannelCardProps {
  channel: EbayChannelStatus;
  environment: string;
  onConnect: () => void;
  onPause: (paused: boolean) => void;
  busy?: boolean;
}

export function ChannelConnectionCard({ channel, environment, onConnect, onPause, busy }: ChannelCardProps) {
  const state = connectionState(channel);
  const badge = STATE_BADGE[state];
  const needsConnect = state === 'not-connected' || state === 'revoked' || state === 'expiring';
  return (
    <Card data-testid={`ebay-channel-${channel.slug}`}>
      <CardHeader>
        <div className="flex items-center justify-between gap-2">
          <CardTitle>{channel.name}</CardTitle>
          <Badge variant={badge.variant}>{badge.label}</Badge>
        </div>
        <CardDescription>
          {channel.marketplaceId} · prices in {channel.currency} · {environment === 'production' ? 'production eBay' : 'eBay sandbox'}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {channel.account ? (
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
            <dt className="text-[var(--color-muted-foreground)]">Account</dt>
            <dd>{channel.account.displayName ?? 'eBay seller'}</dd>
            <dt className="text-[var(--color-muted-foreground)]">Connected on</dt>
            <dd>{formatDate(channel.account.connectedAt)}</dd>
            <dt className="text-[var(--color-muted-foreground)]">Authorisation expires</dt>
            <dd>{formatDate(channel.account.refreshExpiresAt)}</dd>
            {channel.account.lastError ? (
              <>
                <dt className="text-[var(--color-muted-foreground)]">Last problem</dt>
                <dd className="text-[var(--color-destructive)]">{channel.account.lastError}</dd>
              </>
            ) : null}
          </dl>
        ) : (
          <p className="text-sm text-[var(--color-muted-foreground)]">
            No eBay seller account is connected to this channel yet. Connecting opens eBay’s sign-in page; you grant access once and come back here.
          </p>
        )}
        {state === 'expiring' ? (
          <p role="alert" className="text-sm text-[var(--color-destructive)]">
            eBay’s authorisation runs out on {formatDate(channel.account?.refreshExpiresAt ?? null)}. Reconnect before then or orders and stock updates will stop.
          </p>
        ) : null}
        {state === 'paused' ? (
          <p role="status" className="text-sm">
            Paused: nothing is sent to eBay (listings, stock, tracking, cancellations). Orders are still imported.
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          {needsConnect ? (
            <Button onClick={onConnect} disabled={busy}>
              {state === 'not-connected' ? 'Connect to eBay' : 'Reconnect to eBay'}
            </Button>
          ) : null}
          {channel.account && state !== 'revoked' ? (
            channel.paused ? (
              <Button variant="outline" onClick={() => onPause(false)} disabled={busy}>
                Resume
              </Button>
            ) : (
              <Button variant="destructive" onClick={() => onPause(true)} disabled={busy}>
                Pause everything
              </Button>
            )
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}

export function SwitchesCard({ status }: { status: EbayStatus }) {
  const apis = Object.entries(status.callsToday);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Switches</CardTitle>
        <CardDescription>Set in the server’s environment; they change when the API and worker restart.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
          {Object.entries(status.switches).map(([k, v]) => (
            <React.Fragment key={k}>
              <dt className="text-[var(--color-muted-foreground)]">{SWITCH_LABELS[k] ?? k}</dt>
              <dd>{describeSwitch(k, v)}</dd>
            </React.Fragment>
          ))}
        </dl>
        {status.usingFake ? (
          <p className="text-sm text-[var(--color-muted-foreground)]">No eBay keyset is configured, so a built-in stand-in for eBay is answering. Nothing reaches eBay.</p>
        ) : null}
        <div>
          <h3 className="mb-1 text-sm font-medium">Calls to eBay today</h3>
          {apis.length === 0 ? (
            <p className="text-sm text-[var(--color-muted-foreground)]">None yet.</p>
          ) : (
            <ul className="text-sm">
              {apis.map(([api, c]) => (
                <li key={api}>
                  {api}: {c.calls} call{c.calls === 1 ? '' : 's'}
                  {c.failed ? `, ${c.failed} failed` : ''}
                </li>
              ))}
            </ul>
          )}
          {status.rateLimited.map((r) => (
            <p key={r.api} className="text-sm text-[var(--color-destructive)]">
              eBay asked us to slow down on the {r.api} API until {new Date(r.until).toLocaleTimeString('en-GB')}.
            </p>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

export function EbayConnectionPanel() {
  const { data, isLoading, error } = useEbayStatus();
  const connect = useEbayConnect();
  const pause = useEbayPause();
  const { toast } = useToast();

  if (isLoading) return <p className="text-sm">Loading…</p>;
  if (error || !data) return <p className="text-sm text-[var(--color-destructive)]">Could not load the eBay connection: {error?.message}</p>;

  return (
    <div className="space-y-4">
      {data.channels.length === 0 ? (
        <p className="text-sm">No eBay channel is set up. Run the bootstrap script (see docs/ebay/RUNBOOK.md).</p>
      ) : (
        data.channels.map((ch) => (
          <ChannelConnectionCard
            key={ch.channelId}
            channel={ch}
            environment={data.environment}
            busy={connect.isPending || pause.isPending}
            onConnect={() =>
              connect.mutate(ch.channelId, {
                onSuccess: ({ url }) => window.location.assign(url),
                onError: (e) => toast({ title: 'Could not start the eBay sign-in', description: e.message, variant: 'destructive' }),
              })
            }
            onPause={(paused) =>
              pause.mutate(
                { channelId: ch.channelId, paused },
                { onSuccess: () => toast({ title: paused ? 'eBay paused' : 'eBay resumed' }) },
              )
            }
          />
        ))
      )}
      {data.channels.map((ch) => (
        <React.Fragment key={`p-${ch.channelId}`}>
          <PolicyPickers channel={ch} />
          <CourierMapCard channel={ch} />
        </React.Fragment>
      ))}
      <NotificationsCard channelId={data.channels.find((c) => c.account?.status === 'connected')?.channelId ?? null} />
      <SwitchesCard status={data} />
    </div>
  );
}
