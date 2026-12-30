import { z } from "zod";
import type {
  ShoppingProductItem,
  ShoppingSellerItem,
} from "@/server/lib/dataforseo";
import {
  SHOPPING_MAX_DEPTH,
  SHOPPING_PAGE_SIZE,
} from "@/server/lib/dataforseo/merchant";
import { assertLocalResearchLocation } from "@/server/features/keywords/services/research/local-volume";
import {
  readShoppingProducts,
  readShoppingSellers,
} from "@/server/features/keywords/services/research/serpReads";
import { AppError } from "@/server/lib/errors";
import { buildCacheKey } from "@/server/lib/r2-cache";
import { buildProjectMeta } from "@/server/mcp/context";
import { mcpResponse } from "@/server/mcp/formatters";
import { optionalMetaOutputSchema } from "@/server/mcp/output-schemas";
import { withMcpProjectAuth } from "@/server/mcp/project-auth";
import {
  languageCodeSchema,
  locationCodeSchema,
  projectIdSchema,
} from "@/server/mcp/schemas";
import { formatMcpTable, type McpTableColumn } from "@/server/mcp/table";
import { resolveMarket } from "@/shared/keyword-locations";

const marketInputSchema = {
  projectId: projectIdSchema,
  locationCode: locationCodeSchema.optional(),
  languageCode: languageCodeSchema.optional(),
  locationName: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional city, county, or region inside the country. Call search_serp_locations first and pass its locationName verbatim. Same price.",
    ),
  slow: z
    .boolean()
    .optional()
    .describe(
      'Set true to pay half and wait up to 45 minutes: the call answers "processing", and the same call later collects the result at no extra charge. Suits large batches.',
    ),
} as const;

const productsInputSchema = {
  ...marketInputSchema,
  keyword: z
    .string()
    .min(1)
    .max(700)
    .describe(
      'Product search query. Include the brand, name, type and size to match one exact product, e.g. "Calvin Klein Obsession Eau de Toilette 6.7 oz men".',
    ),
  priceMin: z.number().nonnegative().optional().describe("Lowest price shown."),
  priceMax: z.number().positive().optional().describe("Highest price shown."),
  depth: z
    .number()
    .int()
    .min(SHOPPING_PAGE_SIZE)
    .max(SHOPPING_MAX_DEPTH)
    .multipleOf(SHOPPING_PAGE_SIZE)
    .optional()
    .describe("How many listings to read: 40 (default), 80 or 120."),
} as const;

const sellersInputSchema = {
  ...marketInputSchema,
  productId: z
    .string()
    .min(1)
    .optional()
    .describe("productId from search_google_shopping."),
  gid: z
    .string()
    .min(1)
    .optional()
    .describe("gid from search_google_shopping."),
  dataDocid: z
    .string()
    .min(1)
    .optional()
    .describe("dataDocid from search_google_shopping."),
} as const;

const productSchema = z.looseObject({
  position: z.number().nullable(),
  title: z.string().nullable(),
  seller: z.string().nullable(),
  price: z.number().nullable(),
  // The price before a markdown, when Google shows one.
  oldPrice: z.number().nullable(),
  // Set when the price is a monthly instalment, not the full price.
  instalmentMonths: z.number().nullable(),
  currency: z.string().nullable(),
  // Google's badges, such as "20% OFF".
  tags: z.array(z.string()),
  delivery: z.string().nullable(),
  deliveryPrice: z.number().nullable(),
  sponsored: z.boolean(),
  url: z.string().nullable(),
  productId: z.string().nullable(),
  gid: z.string().nullable(),
  dataDocid: z.string().nullable(),
});

const sellerSchema = z.looseObject({
  position: z.number().nullable(),
  seller: z.string().nullable(),
  domain: z.string().nullable(),
  // The shop's own title for what it sells, which names the size.
  listing: z.string().nullable(),
  price: z.number().nullable(),
  shipping: z.number().nullable(),
  tax: z.number().nullable(),
  total: z.number().nullable(),
  instalmentMonths: z.number().nullable(),
  currency: z.string().nullable(),
  condition: z.string().nullable(),
  availability: z.string().nullable(),
  offer: z.string().nullable(),
  url: z.string().nullable(),
});

type Product = z.infer<typeof productSchema>;
type Seller = z.infer<typeof sellerSchema>;

const PAID_TYPE = "google_shopping_paid";
const PRODUCT_TYPES = new Set(["google_shopping_serp", PAID_TYPE]);

function instalmentMonths(multiplier: number | null | undefined) {
  return multiplier && multiplier > 1 ? multiplier : null;
}

function toProduct(item: ShoppingProductItem): Product {
  return {
    position: item.rank_absolute ?? null,
    title: item.title ?? null,
    seller: item.seller ?? null,
    price: item.price ?? null,
    oldPrice: item.old_price ?? null,
    instalmentMonths: instalmentMonths(item.price_multiplier),
    currency: item.currency ?? null,
    tags: item.tags ?? [],
    delivery: item.delivery_info?.delivery_message ?? null,
    deliveryPrice: item.delivery_info?.delivery_price?.current ?? null,
    sponsored: item.type === PAID_TYPE,
    url: item.shopping_url ?? null,
    productId: item.product_id ?? null,
    gid: item.gid ?? null,
    dataDocid: item.data_docid ?? null,
  };
}

function toSeller(item: ShoppingSellerItem): Seller {
  return {
    position: item.rank_absolute ?? null,
    seller: item.seller_name ?? null,
    domain: item.domain ?? null,
    listing: item.details ?? null,
    price: item.base_price ?? null,
    shipping: item.shipping_price ?? null,
    tax: item.tax ?? null,
    total: item.total_price ?? null,
    instalmentMonths: instalmentMonths(item.price_multiplier),
    currency: item.currency ?? null,
    condition: item.product_condition ?? null,
    availability: item.product_availability ?? null,
    offer: item.product_annotation ?? null,
    url: item.url ?? null,
  };
}

const PRODUCT_COLUMNS: McpTableColumn<Product>[] = [
  { header: "#", value: (row) => row.position },
  { header: "title", value: (row) => row.title },
  { header: "seller", value: (row) => row.seller },
  { header: "price", value: (row) => row.price },
  { header: "old price", value: (row) => row.oldPrice },
  { header: "instalment months", value: (row) => row.instalmentMonths },
  { header: "currency", value: (row) => row.currency },
  { header: "tags", value: (row) => row.tags.join(", ") || null },
  { header: "delivery", value: (row) => row.delivery },
  { header: "ad", value: (row) => (row.sponsored ? "yes" : null) },
  { header: "productId", value: (row) => row.productId },
  { header: "gid", value: (row) => row.gid },
  { header: "dataDocid", value: (row) => row.dataDocid },
];

const SELLER_COLUMNS: McpTableColumn<Seller>[] = [
  { header: "#", value: (row) => row.position },
  { header: "seller", value: (row) => row.seller },
  { header: "listing", value: (row) => row.listing },
  { header: "price", value: (row) => row.price },
  { header: "shipping", value: (row) => row.shipping },
  { header: "total", value: (row) => row.total },
  { header: "instalment months", value: (row) => row.instalmentMonths },
  { header: "currency", value: (row) => row.currency },
  { header: "condition", value: (row) => row.condition },
  { header: "availability", value: (row) => row.availability },
  { header: "offer", value: (row) => row.offer },
  { header: "url", value: (row) => row.url },
];

const annotations = {
  readOnlyHint: false,
  openWorldHint: true,
  destructiveHint: false,
};

const outputBase = {
  status: z.enum(["completed", "processing"]),
  locationCode: z.number(),
  languageCode: z.string(),
  locationName: z.string().optional(),
  ...optionalMetaOutputSchema,
};

function processingText(tool: string, slow?: boolean) {
  return `This lookup is still running. Wait ${slow ? "up to 45 minutes" : "about a minute"}, then call ${tool} again with the same arguments to collect it at no extra charge.`;
}

export const searchGoogleShoppingTool = {
  name: "search_google_shopping",
  config: {
    title: "Search Google Shopping",
    description:
      "Get the product listings Google Shopping shows for a search: title, seller, price, price before a markdown, currency, and the ids that get_google_shopping_sellers needs. Use it to see what other shops charge for a product. Google returns similar products too, so compare each title's brand, type and size before using its price; prices can include sales, bundles, marketplaces and used items. One shop can appear several times. Usually answers in under a minute; when it says the search is still running, call it again with the same arguments to collect it at no extra charge. Repeating a completed call within 12 hours is free (empty results are not cached). Costs about $0.002 of DataForSEO usage per 40 listings, or half with slow, billed when the search starts.",
    inputSchema: productsInputSchema,
    outputSchema: z.looseObject({
      ...outputBase,
      keyword: z.string(),
      products: z.array(productSchema).optional(),
    }),
    annotations,
  },
  handler: withMcpProjectAuth(
    async (args: z.infer<z.ZodObject<typeof productsInputSchema>>, context) => {
      if (
        args.priceMin !== undefined &&
        args.priceMax !== undefined &&
        args.priceMin > args.priceMax
      ) {
        throw new AppError(
          "VALIDATION_ERROR",
          "priceMin must not be above priceMax.",
        );
      }
      const market = resolveMarket(args, context.project);
      if (args.locationName) {
        await assertLocalResearchLocation(
          market.locationCode,
          args.locationName,
        );
      }
      const query = {
        keyword: args.keyword,
        ...market,
        locationName: args.locationName,
        priceMin: args.priceMin,
        priceMax: args.priceMax,
        depth: args.depth ?? SHOPPING_PAGE_SIZE,
        slow: args.slow,
      };
      const outcome = await readShoppingProducts(context.billing, {
        query,
        receiptKey: await buildCacheKey("mcp:google-shopping", {
          organizationId: context.billing.organizationId,
          projectId: args.projectId,
          ...query,
        }),
      });
      if (outcome.status === "failed") throw outcome.error;

      const scope = {
        keyword: args.keyword,
        ...market,
        ...(args.locationName && { locationName: args.locationName }),
      };
      const meta = buildProjectMeta(
        context,
        args.projectId,
        `/p/${args.projectId}`,
      );
      if (outcome.status === "processing") {
        return mcpResponse({
          text: processingText("search_google_shopping", args.slow),
          meta,
          structuredContent: { status: "processing", ...scope },
        });
      }

      const products = outcome.items
        .filter((item) => PRODUCT_TYPES.has(item.type))
        .map(toProduct);
      return mcpResponse({
        text: products.length
          ? `${products.length} Google Shopping listings for "${args.keyword}":\n${formatMcpTable(products, PRODUCT_COLUMNS)}`
          : `Google Shopping returned no listings for "${args.keyword}". Try fewer words, or drop the size.`,
        meta,
        structuredContent: { status: "completed", ...scope, products },
      });
    },
  ),
};

export const getGoogleShoppingSellersTool = {
  name: "get_google_shopping_sellers",
  config: {
    title: "Get Google Shopping sellers",
    description:
      "Get the shops selling one Google Shopping product, up to 10: price, shipping, tax, total, condition, availability and offer. Google groups sizes and variants under one product, so check each listing's size before using its price; a missing shipping price means unknown, not free. First call search_google_shopping, then pass every id it gave for the matching product (productId, gid and dataDocid; at least one is required). Usually answers in under a minute; when it says the lookup is still running, call it again with the same arguments to collect it at no extra charge. Repeating a completed call within 12 hours is free (empty results are not cached). Costs about $0.002 of DataForSEO usage, or half with slow, billed when the lookup starts.",
    inputSchema: sellersInputSchema,
    outputSchema: z.looseObject({
      ...outputBase,
      sellers: z.array(sellerSchema).optional(),
    }),
    annotations,
  },
  handler: withMcpProjectAuth(
    async (args: z.infer<z.ZodObject<typeof sellersInputSchema>>, context) => {
      if (!args.productId && !args.gid && !args.dataDocid) {
        throw new AppError(
          "VALIDATION_ERROR",
          "Pass at least one of productId, gid or dataDocid from search_google_shopping.",
        );
      }
      const market = resolveMarket(args, context.project);
      if (args.locationName) {
        await assertLocalResearchLocation(
          market.locationCode,
          args.locationName,
        );
      }
      const query = {
        ...market,
        locationName: args.locationName,
        productId: args.productId,
        gid: args.gid,
        dataDocid: args.dataDocid,
        slow: args.slow,
      };
      const outcome = await readShoppingSellers(context.billing, {
        query,
        receiptKey: await buildCacheKey("mcp:google-shopping-sellers", {
          organizationId: context.billing.organizationId,
          projectId: args.projectId,
          ...query,
        }),
      });
      if (outcome.status === "failed") throw outcome.error;

      const scope = {
        ...market,
        ...(args.locationName && { locationName: args.locationName }),
      };
      const meta = buildProjectMeta(
        context,
        args.projectId,
        `/p/${args.projectId}`,
      );
      if (outcome.status === "processing") {
        return mcpResponse({
          text: processingText("get_google_shopping_sellers", args.slow),
          meta,
          structuredContent: { status: "processing", ...scope },
        });
      }

      const sellers = outcome.items
        .filter((item) => item.type === "shops_list")
        .map(toSeller);
      return mcpResponse({
        text: sellers.length
          ? `${sellers.length} sellers:\n${formatMcpTable(sellers, SELLER_COLUMNS)}`
          : "Google Shopping lists no sellers for this product.",
        meta,
        structuredContent: { status: "completed", ...scope, sellers },
      });
    },
  ),
};
