import { beforeEach, expect, it, vi } from "vitest";
import {
  getGoogleShoppingSellersTool,
  searchGoogleShoppingTool,
} from "./google-shopping-tools";
import { makeToolContext } from "./tool-test-support";
import type * as r2CacheModule from "@/server/lib/r2-cache";

const mocks = vi.hoisted(() => ({
  productsTaskPost: vi.fn(),
  sellersTaskPost: vi.fn(),
  fetchProducts: vi.fn(),
  fetchSellers: vi.fn(),
  getAccessibleProject: vi.fn(),
  cache: new Map<string, unknown>(),
}));

vi.mock("cloudflare:workers", () => ({ env: {} }));
vi.mock("@/server/lib/r2-cache", async (importOriginal) => ({
  ...(await importOriginal<typeof r2CacheModule>()),
  getCachedStrict: async (key: string) => mocks.cache.get(key) ?? null,
  setCached: async (key: string, value: unknown) => {
    mocks.cache.set(key, value);
  },
}));
vi.mock("@/server/lib/dataforseo", () => ({
  createDataforseoClient: () => ({
    merchant: {
      productsTaskPost: mocks.productsTaskPost,
      sellersTaskPost: mocks.sellersTaskPost,
    },
  }),
  fetchShoppingProductsTaskResult: mocks.fetchProducts,
  fetchShoppingSellersTaskResult: mocks.fetchSellers,
}));
vi.mock("@/server/features/projects/services/ProjectService", () => ({
  ProjectService: { getAccessibleProject: mocks.getAccessibleProject },
}));

const toolContext = makeToolContext();
const args = { projectId: "project_1", keyword: "obsession 6.7 oz" };

beforeEach(() => {
  mocks.cache.clear();
  mocks.getAccessibleProject.mockResolvedValue({
    id: "project_1",
    locationCode: 2840,
    languageCode: "en",
  });
  mocks.productsTaskPost.mockResolvedValue("task-1");
  mocks.sellersTaskPost.mockResolvedValue("task-2");
  mocks.fetchProducts.mockResolvedValue({
    status: "completed",
    items: [
      { type: "google_shopping_serp", title: "Obsession", price: 31.5 },
      { type: "related_searches", title: "Eternity" },
    ],
  });
});

it("returns only product listings", async () => {
  const result = await searchGoogleShoppingTool.handler(args, toolContext);

  expect(result.structuredContent).toMatchObject({
    status: "completed",
    products: [{ title: "Obsession", price: 31.5, sponsored: false }],
  });
});

it("starts a slow search once and collects it on the repeat", async () => {
  const slow = { ...args, slow: true };
  const first = await searchGoogleShoppingTool.handler(slow, toolContext);
  const repeat = await searchGoogleShoppingTool.handler(slow, toolContext);

  expect(first.structuredContent).toMatchObject({ status: "processing" });
  expect(repeat.structuredContent).toMatchObject({ status: "completed" });
  expect(mocks.productsTaskPost).toHaveBeenCalledTimes(1);
});

it("returns each seller's own listing and price with shipping", async () => {
  mocks.fetchSellers.mockResolvedValue({
    status: "completed",
    items: [
      {
        type: "shops_list",
        seller_name: "Example Shop",
        details: "Obsession Men 2.5 oz EDT Spray",
        base_price: 30,
        shipping_price: 5.99,
        total_price: 35.99,
      },
    ],
  });
  const result = await getGoogleShoppingSellersTool.handler(
    { projectId: "project_1", gid: "123" },
    toolContext,
  );

  expect(result.structuredContent).toMatchObject({
    sellers: [
      {
        seller: "Example Shop",
        listing: "Obsession Men 2.5 oz EDT Spray",
        price: 30,
        shipping: 5.99,
        total: 35.99,
      },
    ],
  });
});

it("refuses a seller lookup without a product id before paying for it", async () => {
  await expect(
    getGoogleShoppingSellersTool.handler(
      { projectId: "project_1" },
      toolContext,
    ),
  ).rejects.toThrow(/at least one of/);
  expect(mocks.sellersTaskPost).not.toHaveBeenCalled();
});
