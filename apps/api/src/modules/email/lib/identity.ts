/**
 * Who an email is from (docs/messaging/SPEC.md D2): the shop's From name,
 * address and Reply-To, and the shop scope its links are built in. Mail with
 * no shop takes the shop at STOREFRONT_BASE_URL; with none there, the email
 * settings and env as before.
 *
 * The shop's From address is used only when it is on the same domain as
 * EMAIL_FROM_ADDRESS, the domain authenticated with SendGrid; otherwise
 * SendGrid would refuse or junk the mail, so the env address is kept and the
 * shop's address becomes the Reply-To.
 */
import { getEnv } from '../../../config/env.js';
import { getBrand, shopAtStorefrontUrl } from '../../messaging/brands.service.js';
import { shopScopeOf, type ShopScope } from './shop-scope.js';

export interface SenderIdentity {
  shop: ShopScope | null;
  fromName: string;
  fromAddress: string;
  replyTo: string;
}

const domainOf = (address: string) => address.split('@')[1]?.trim().toLowerCase() ?? '';

export async function senderIdentity(
  brandId: string | null | undefined,
  settings: { from_name?: string | null; reply_to?: string | null },
): Promise<SenderIdentity> {
  const env = getEnv();
  const fallback = {
    fromName: settings.from_name || env.EMAIL_FROM_NAME,
    fromAddress: env.EMAIL_FROM_ADDRESS,
    replyTo: settings.reply_to || env.EMAIL_REPLY_TO,
  };
  const brand = (await getBrand(brandId)) ?? (await shopAtStorefrontUrl());
  if (!brand) return { shop: null, ...fallback };
  const sameDomain = domainOf(brand.fromEmail) !== '' && domainOf(brand.fromEmail) === domainOf(env.EMAIL_FROM_ADDRESS);
  return {
    shop: shopScopeOf(brand),
    fromName: brand.fromName || brand.displayName,
    fromAddress: sameDomain ? brand.fromEmail : env.EMAIL_FROM_ADDRESS,
    replyTo: brand.replyTo || (sameDomain ? brand.fromEmail : fallback.replyTo),
  };
}
