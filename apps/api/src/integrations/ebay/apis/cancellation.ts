/**
 * Cancellation API (GraphQL; `sell_cancellation` in
 * docs/ebay/reference/eBay_Graph.graphqls). Operation names, inputs and
 * result unions are taken from that schema. eBay marks the API as subject to
 * change before general availability and not available in the sandbox, so
 * callers treat any error here as a reason to hold the order for a person
 * (decision B26).
 */
import type { EbayCallContext, EbayCancellationReason, EbayCancellationResult, EbayContractCancellation } from '../ebay.types.js';
import { EbayMalformedReplyError } from '../errors.js';
import type { GraphqlTransport } from '../graphql-transport.js';

const CANCELLATION_FIELDS = `
  cancellationId
  status { code }
  requester
  requestedAt
  closedAt
  ... on OrderCancellation { lineItems { orderLineItem { orderReference { orderId } } } }
`;

const ERROR_FIELDS = `
  __typename
  ... on BusinessError { errorCode errorMessage }
`;

interface RawCancellation {
  cancellationId?: string;
  status?: { code?: string } | string;
  requester?: string;
  requestedAt?: string;
  closedAt?: string | null;
  lineItems?: Array<{ orderLineItem?: { orderReference?: { orderId?: string | null } } }>;
}

interface RawResult {
  __typename?: string;
  errorCode?: string;
  errorMessage?: string;
  contractCancellation?: RawCancellation;
  orderCancellation?: RawCancellation;
}

export function mapCancellation(raw: RawCancellation): EbayContractCancellation {
  const status = typeof raw.status === 'string' ? raw.status : raw.status?.code;
  if (!raw.cancellationId || !status) throw new EbayMalformedReplyError('cancellation', 'cancellation without id or status');
  return {
    cancellationId: raw.cancellationId,
    status,
    requester: raw.requester,
    requestedAt: raw.requestedAt,
    closedAt: raw.closedAt ?? null,
    orderIds: [...new Set((raw.lineItems ?? []).map((l) => l.orderLineItem?.orderReference?.orderId).filter((x): x is string => !!x))],
  };
}

export function mapResult(raw: RawResult | undefined): EbayCancellationResult {
  if (!raw) throw new EbayMalformedReplyError('cancellation', 'empty result');
  const c = raw.contractCancellation ?? raw.orderCancellation;
  if (c) return { ok: true, cancellation: mapCancellation(c) };
  return {
    ok: false,
    errorType: raw.__typename ?? 'UnknownError',
    errorCode: raw.errorCode ?? 'UNKNOWN',
    message: raw.errorMessage ?? 'eBay did not accept the cancellation action',
  };
}

export class CancellationApi {
  constructor(private readonly gql: GraphqlTransport) {}

  async approveContractCancellation(ctx: EbayCallContext, cancellationId: string): Promise<EbayCancellationResult> {
    const data = await this.gql.request<{ approveContractCancellation?: RawResult }>({
      api: 'cancellation',
      ctx,
      query: `mutation Approve($input: ApproveContractCancellationInput!) {
        approveContractCancellation(input: $input) {
          ${ERROR_FIELDS}
          ... on ApproveContractCancellationSuccess { contractCancellation { ${CANCELLATION_FIELDS} } }
        }
      }`,
      variables: { input: { cancellationId, relistAllItems: false } },
    });
    return mapResult(data.approveContractCancellation);
  }

  async declineContractCancellation(ctx: EbayCallContext, cancellationId: string): Promise<EbayCancellationResult> {
    const data = await this.gql.request<{ declineContractCancellation?: RawResult }>({
      api: 'cancellation',
      ctx,
      query: `mutation Decline($input: DeclineContractCancellationInput!) {
        declineContractCancellation(input: $input) {
          ${ERROR_FIELDS}
          ... on DeclineContractCancellationSuccess { contractCancellation { ${CANCELLATION_FIELDS} } }
        }
      }`,
      variables: { input: { cancellationId } },
    });
    return mapResult(data.declineContractCancellation);
  }

  async createOrderCancellation(ctx: EbayCallContext, orderId: string, reason: EbayCancellationReason): Promise<EbayCancellationResult> {
    const data = await this.gql.request<{ createOrderCancellation?: RawResult }>({
      api: 'cancellation',
      ctx,
      query: `mutation Create($input: CreateOrderCancellationInput!) {
        createOrderCancellation(input: $input) {
          ${ERROR_FIELDS}
          ... on CreateOrderCancellationSuccess { orderCancellation { ${CANCELLATION_FIELDS} } }
        }
      }`,
      variables: { input: { orderId, contractCancellationReason: reason, relistAllItems: false } },
    });
    return mapResult(data.createOrderCancellation);
  }

  async sellerContractCancellations(ctx: EbayCallContext, opts: { awaitingSellerOnly?: boolean } = {}): Promise<EbayContractCancellation[]> {
    const out: EbayContractCancellation[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const input = cursor
        ? { pageInfo: { maxPageSize: 50, pageCursor: cursor } }
        : {
            initialPage: {
              filter: opts.awaitingSellerOnly === false ? {} : { statuses: ['AWAITING_ACTION_FROM_SELLER'] },
              sort: { sortField: 'REQUESTED_AT', sortOrder: 'DESC' },
            },
            pageInfo: { maxPageSize: 50 },
          };
      const data = await this.gql.request<{ sellerContractCancellations?: RawResult & { contractCancellations?: RawCancellation[]; pagination?: { nextCursor?: string | null } } }>({
        api: 'cancellation',
        ctx,
        repeatable: true,
        query: `query List($input: SellerContractCancellationsInput!) {
          sellerContractCancellations(input: $input) {
            ${ERROR_FIELDS}
            ... on SellerContractCancellationsSuccess {
              contractCancellations { ${CANCELLATION_FIELDS} }
              pagination { nextCursor }
            }
          }
        }`,
        variables: { input },
      });
      const r = data.sellerContractCancellations;
      if (!r?.contractCancellations) {
        throw new EbayMalformedReplyError('cancellation', r?.errorMessage ?? 'no cancellations list');
      }
      out.push(...r.contractCancellations.map(mapCancellation));
      cursor = r.pagination?.nextCursor ?? undefined;
      if (!cursor) break;
    }
    return out;
  }
}
