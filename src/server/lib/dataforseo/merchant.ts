import { z } from "zod";
import {
  fetchQueuedSerpTask,
  postOneSerpTask,
  type QueuedSerpOutcome,
} from "@/server/lib/dataforseo/serp";
import type { DataforseoApiResponse } from "@/server/lib/dataforseo/envelope";

// ---------------------------------------------------------------------------
// Google Shopping (DataForSEO Merchant API). There is no live endpoint, only
// the task queue: high priority usually finishes within a minute, standard
// takes up to 45 minutes at half the price. Collection is free.
// ---------------------------------------------------------------------------

/** A product search bills per 40 products and reads at most 120. */
export const SHOPPING_PAGE_SIZE = 40;
export const SHOPPING_MAX_DEPTH = 120;

const TASK_PRIORITY_STANDARD = 1;
const TASK_PRIORITY_HIGH = 2;

type ShoppingMarket = {
  locationCode: number;
  languageCode: string;
  /** Canonical DataForSEO name of a city, county, or region. */
  locationName?: string;
  /** Use the standard queue: up to 45 minutes, half the price. */
  slow?: boolean;
};

export interface ShoppingProductsQuery extends ShoppingMarket {
  keyword: string;
  priceMin?: number;
  priceMax?: number;
  /** A multiple of 40 up to SHOPPING_MAX_DEPTH. */
  depth: number;
}

/** One product, named by at least one of the ids a product search returns. */
export interface ShoppingSellersQuery extends ShoppingMarket {
  productId?: string;
  gid?: string;
  dataDocid?: string;
}

// Results mix product listings with other blocks (carousels, related searches),
// so everything but the type is optional; callers keep the types they show.
export const shoppingProductItemSchema = z.object({
  type: z.string(),
  rank_absolute: z.number().nullish(),
  title: z.string().nullish(),
  seller: z.string().nullish(),
  price: z.number().nullish(),
  old_price: z.number().nullish(),
  price_multiplier: z.number().nullish(),
  currency: z.string().nullish(),
  tags: z.array(z.string()).nullish(),
  delivery_info: z
    .object({
      delivery_message: z.string().nullish(),
      delivery_price: z.object({ current: z.number().nullish() }).nullish(),
    })
    .nullish(),
  shopping_url: z.string().nullish(),
  product_id: z.string().nullish(),
  gid: z.string().nullish(),
  data_docid: z.string().nullish(),
});

export type ShoppingProductItem = z.infer<typeof shoppingProductItemSchema>;

export const shoppingSellerItemSchema = z.object({
  type: z.string(),
  rank_absolute: z.number().nullish(),
  seller_name: z.string().nullish(),
  domain: z.string().nullish(),
  url: z.string().nullish(),
  base_price: z.number().nullish(),
  tax: z.number().nullish(),
  shipping_price: z.number().nullish(),
  total_price: z.number().nullish(),
  price_multiplier: z.number().nullish(),
  currency: z.string().nullish(),
  // The shop's own listing title; the item's `title` only repeats the shop.
  details: z.string().nullish(),
  product_condition: z.string().nullish(),
  product_annotation: z.string().nullish(),
  product_availability: z.string().nullish(),
});

export type ShoppingSellerItem = z.infer<typeof shoppingSellerItemSchema>;

function marketParams(input: ShoppingMarket) {
  return {
    ...(input.locationName
      ? { location_name: input.locationName }
      : { location_code: input.locationCode }),
    language_code: input.languageCode,
    priority: input.slow ? TASK_PRIORITY_STANDARD : TASK_PRIORITY_HIGH,
  };
}

/** Posts one Google Shopping search and returns its task id. */
export function postShoppingProductsTask(
  input: ShoppingProductsQuery,
): Promise<DataforseoApiResponse<string>> {
  return postOneSerpTask("/v3/merchant/google/products/task_post", {
    ...marketParams(input),
    keyword: input.keyword,
    depth: input.depth,
    price_min: input.priceMin,
    price_max: input.priceMax,
  });
}

/** Posts one product's seller lookup and returns its task id. */
export function postShoppingSellersTask(
  input: ShoppingSellersQuery,
): Promise<DataforseoApiResponse<string>> {
  return postOneSerpTask("/v3/merchant/google/sellers/task_post", {
    ...marketParams(input),
    product_id: input.productId,
    gid: input.gid,
    data_docid: input.dataDocid,
  });
}

/** Collects one queued Google Shopping search. Free, so not metered. */
export function fetchShoppingProductsTaskResult(
  taskId: string,
  signal?: AbortSignal,
): Promise<QueuedSerpOutcome<ShoppingProductItem>> {
  return fetchQueuedSerpTask(
    {
      api: "merchant",
      seType: "products",
      taskId,
      itemSchema: shoppingProductItemSchema,
    },
    signal,
  );
}

/** Collects one queued seller lookup. Free, so not metered. */
export function fetchShoppingSellersTaskResult(
  taskId: string,
  signal?: AbortSignal,
): Promise<QueuedSerpOutcome<ShoppingSellerItem>> {
  return fetchQueuedSerpTask(
    {
      api: "merchant",
      seType: "sellers",
      taskId,
      itemSchema: shoppingSellerItemSchema,
    },
    signal,
  );
}
