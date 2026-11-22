/**
 * Quick lookup against `api.biodata_purchases` by mobile number, UTR,
 * or payment (transaction) id — backs the inbox's order-search dialog
 * so an agent can pull up a purchase without leaving the CRM.
 */

import { withOrdersClient } from "@/lib/orders/pg";

export interface OrderSearchResult {
  id: number;
  transactionId: string | null;
  utr: string | null;
  mobile: string | null;
  personName: string | null;
  email: string | null;
  amount: string | null;
  site: string | null;
  type: string | null;
  template: string | null;
  downloaded: number;
  createdOn: string;
}

const MAX_RESULTS = 20;

/** Which column(s) the order search looks in. */
export const ORDER_SEARCH_FIELDS = ["utr", "payment", "mobile", "name", "all"] as const;
export type OrderSearchField = (typeof ORDER_SEARCH_FIELDS)[number];

/**
 * Partial search across `utr_rrn_id`, `transaction_id`, `mobile` and
 * `person_name`, or just one of them when `field` is given
 * (case-insensitive substring on the text columns;
 * digits-only substring on mobile so formatting/country-code
 * differences don't matter) — so an agent can search with any
 * fragment of a payment id, UTR, or phone number.
 */
export async function searchOrders(
  query: string,
  field: OrderSearchField = "all",
): Promise<OrderSearchResult[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  // Only treat the query as a phone number when it's made of digits and
  // phone formatting (+, spaces, dashes, parens). Otherwise the digits
  // scattered inside a payment id (e.g. "pay_U2fz18FDBBLq7y" → "2187")
  // would substring-match unrelated mobile numbers. An explicit "mobile"
  // search always uses the digits.
  const looksLikePhone = field === "mobile" || /^[\d\s+\-()]+$/.test(trimmed);
  const digits = looksLikePhone ? trimmed.replace(/\D/g, "") : "";

  // Escape LIKE wildcards so "_" in "pay_..." matches literally.
  const escaped = trimmed.replace(/[\\%_]/g, "\\$&");
  const likePattern = `%${escaped}%`;
  // Columns to search: the one picked, or all of them.
  const fields = field === "all" ? ["utr", "payment", "mobile", "name"] : [field];

  interface Row {
    id: number;
    transaction_id: string | null;
    utr_rrn_id: string | null;
    mobile: string | null;
    person_name: string | null;
    email: string | null;
    amount: string | null;
    site: string | null;
    type: string | null;
    template: string | null;
    downloaded: number | null;
    created_on: string;
  }

  try {
    const { rows } = await withOrdersClient((client) =>
      client.query<Row>(
        `SELECT id, transaction_id, utr_rrn_id, mobile, person_name, email,
                amount, site, type, template, downloaded, created_on
         FROM api.biodata_purchases
         WHERE ('mobile' = ANY($3) AND length($2) >= 4
                AND regexp_replace(mobile, '\\D', '', 'g') ILIKE '%' || $2 || '%')
            OR ('payment' = ANY($3) AND transaction_id ILIKE $1)
            OR ('utr' = ANY($3) AND utr_rrn_id ILIKE $1)
            OR ('name' = ANY($3) AND person_name ILIKE $1)
         -- Exact UTR / payment id first, then partial UTR / payment id,
         -- then mobile / name matches; newest first within each group.
         ORDER BY CASE
                    WHEN utr_rrn_id ILIKE $4 OR transaction_id ILIKE $4 THEN 0
                    WHEN utr_rrn_id ILIKE $1 OR transaction_id ILIKE $1 THEN 1
                    ELSE 2
                  END,
                  created_on DESC
         LIMIT ${MAX_RESULTS}`,
        [likePattern, digits, fields, escaped],
      ),
    );

    return rows.map((r) => ({
      id: r.id,
      transactionId: r.transaction_id,
      utr: r.utr_rrn_id,
      mobile: r.mobile,
      personName: r.person_name,
      email: r.email,
      amount: r.amount,
      site: r.site,
      type: r.type,
      template: r.template,
      downloaded: r.downloaded ?? 0,
      createdOn: r.created_on,
    }));
  } catch (err) {
    console.error(
      "[order-search] query failed:",
      err instanceof Error ? err.message : err,
    );
    return [];
  }
}
