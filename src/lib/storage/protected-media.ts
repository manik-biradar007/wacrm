/**
 * Media that the app uses without a database row pointing at it, so the
 * cleanup cannot find it in the keep-list. Keep these paths in sync with
 * the code that uses them.
 */

/** Support-page screenshot the agents attach to the order-found template (see order-search-dialog). */
export const ORDER_FOUND_TEMPLATE_IMAGE_BUCKET = "flow-media";

/**
 * Upload this file to exactly this path after the move to the new Supabase project
 * (`support-page-guide.jpg`). The weekly cleanup never deletes it.
 */
export const ORDER_FOUND_TEMPLATE_IMAGE_PATH =
  "account-4167268b-0207-4912-87ac-23c9cf476371/support-page-guide.jpg";

/** Keys (`<bucket>/<path>`) that must never be deleted, whatever their age or references. */
export const PROTECTED_MEDIA_KEYS: readonly string[] = [
  `${ORDER_FOUND_TEMPLATE_IMAGE_BUCKET}/${ORDER_FOUND_TEMPLATE_IMAGE_PATH}`,
];
