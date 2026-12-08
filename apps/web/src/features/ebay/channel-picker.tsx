/**
 * Which eBay channel (site) a screen works on. Nothing assumes there is only
 * one: with several, a picker appears; with one, it is simply used.
 */
import * as React from 'react';
import { useEbayStatus, type EbayChannelStatus } from './api';

export function useEbayChannel(): { channel: EbayChannelStatus | undefined; channels: EbayChannelStatus[]; select: (id: string) => void; isLoading: boolean } {
  const { data, isLoading } = useEbayStatus();
  const [selected, setSelected] = React.useState<string | null>(null);
  const channels = data?.channels ?? [];
  const channel = channels.find((c) => c.channelId === selected) ?? channels[0];
  return { channel, channels, select: setSelected, isLoading };
}

export function ChannelPicker({ channels, value, onChange }: { channels: EbayChannelStatus[]; value: string | undefined; onChange: (id: string) => void }) {
  if (channels.length < 2) return null;
  return (
    <label className="flex items-center gap-2 text-sm">
      eBay site
      <select className="rounded-md border border-[var(--color-border)] px-2 py-1" value={value} onChange={(e) => onChange(e.target.value)}>
        {channels.map((c) => (
          <option key={c.channelId} value={c.channelId}>
            {c.name}
          </option>
        ))}
      </select>
    </label>
  );
}
