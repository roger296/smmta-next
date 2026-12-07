/**
 * Per-channel settings for an eBay channel, held in `channels.config.settings`
 * (decisions B7, B8, B10, B11, B12). Every one is editable without a deploy;
 * the defaults here apply until a person changes them.
 */
import { z } from 'zod';
import { DEFAULT_CARRIER_MAP } from './carriers.js';

const nullableId = z.string().min(1).nullable().default(null);

export const ebayChannelSettingsSchema = z.object({
  /** Most units eBay is ever shown for one SKU (B8). */
  quantityCap: z.number().int().min(0).default(10),
  /** Units of warehouse stock held back from eBay (B8). */
  warehouseBuffer: z.number().int().min(0).default(0),
  /** Units of supplier stock held back from eBay, on top of the supplier's own buffer (B8). */
  dropshipBuffer: z.number().int().min(0).default(2),
  /** A supplier stock figure older than this does not list a drop-ship product (B8). */
  maxSnapshotAgeHours: z.number().positive().default(12),
  /** A listing out of stock this long is ended (B8). */
  outOfStockEndDays: z.number().int().positive().default(30),
  /** Margin floor in percent; empty = the margin check is off (B7). */
  minMarginPercent: z.number().nullable().default(null),
  /** Dispatch days for warehouse stock (B12). */
  warehouseHandlingDays: z.number().int().min(0).max(30).default(1),
  /** Categories whose products are zero-rated for VAT on this site (B10). */
  zeroRatedCategoryIds: z.array(z.string().uuid()).default([]),
  /** The seller's existing policies, chosen on the Connection screen (B11). */
  paymentPolicyId: nullableId,
  returnPolicyId: nullableId,
  /** Our courier name → eBay carrier code (section 8). Seeded with the couriers in the codebase. */
  carrierMap: z.record(z.string()).default({ ...DEFAULT_CARRIER_MAP }),
  /** Above this many revisions in a day, only decreases are sent (SPEC: 200 of eBay's 250). */
  revisionSoftLimit: z.number().int().positive().default(200),
  /** eBay's domestic shipping service code for postage policies; empty = the site profile's. */
  shippingServiceCode: z.string().default(''),
  /** Automatic approval needs EBAY_CANCEL_AUTO_APPROVE too; this lets a person turn it off per channel. */
  cancelAutoApprove: z.boolean().default(true),
});

export type EbayChannelSettings = z.infer<typeof ebayChannelSettingsSchema>;

export const DEFAULT_EBAY_CHANNEL_SETTINGS: EbayChannelSettings = ebayChannelSettingsSchema.parse({});

/** The settings a channel's config holds, defaults filled in. A malformed value falls back to its default. */
export function settingsFor(channel: { config?: Record<string, unknown> | null }): EbayChannelSettings {
  const raw = (channel.config?.settings ?? {}) as Record<string, unknown>;
  const parsed = ebayChannelSettingsSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  // Keep every valid field and default the rest, so one bad value cannot stop the channel.
  const out: Record<string, unknown> = { ...DEFAULT_EBAY_CHANNEL_SETTINGS };
  for (const [k, v] of Object.entries(raw)) {
    const field = (ebayChannelSettingsSchema.shape as Record<string, z.ZodTypeAny>)[k];
    if (field && field.safeParse(v).success) out[k] = field.parse(v);
  }
  return out as EbayChannelSettings;
}

/** Partial updates from the admin: validated field by field. */
export const ebayChannelSettingsPatchSchema = ebayChannelSettingsSchema.partial();
