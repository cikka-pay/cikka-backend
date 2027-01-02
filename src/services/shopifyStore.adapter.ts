/** Live Shopify side of store sync: product reads, webhook registration, order create / cancel. */
import { prisma } from "../config/prisma";
import {
  fetchShopifyProduct, fetchShopifyProducts, getAccessToken, getConnection, graphql, shopifyConfig, shopifyProductToRow,
  type ShopifyProductNode,
} from "./shopify.service";
import { NeedsAttention, registerStoreAdapter, type ExternalProduct, type StoreAdapter } from "./storeSync.service";

const RECONNECT_FOR_ORDERS = "reconnect your Shopify store to allow Cikka to create orders";

async function session(sellerId: string) {
  const conn = await getConnection(sellerId);
  if (!conn) throw new NeedsAttention("your Shopify store is not connected");
  return { conn, token: await getAccessToken(conn) };
}

function toExternal(p: ShopifyProductNode): ExternalProduct {
  const row = shopifyProductToRow(p, 2);
  return {
    externalId: String(p.id),
    row,
    stockUntracked: (p.variants?.nodes || []).some((v) => v.inventoryItem?.tracked === false),
    variants: (p.variants?.nodes || []).map((v) => ({
      externalId: String(v.id),
      inventoryItemId: v.inventoryItem?.id,
      options: Object.fromEntries((v.selectedOptions || []).map((o) => [/^colou?r$/i.test(o.name) ? "Color" : o.name, o.value])),
    })),
  };
}

function check(result: { userErrors?: any[]; orderCancelUserErrors?: any[] } | undefined) {
  const errors = result?.orderCancelUserErrors || result?.userErrors || [];
  if (errors.length) throw new Error(errors.map((e) => e.message).join("; "));
}

export const shopifyAdapter: StoreAdapter = {
  platform: "SHOPIFY",
  connectedSellers: async () => (await prisma.shopifyConnection.findMany({ select: { sellerId: true } })).map((c) => c.sellerId),
  isConnected: async (sellerId) => !!(await getConnection(sellerId)),

  async fetchProducts(sellerId) {
    const { conn, token } = await session(sellerId);
    return (await fetchShopifyProducts(conn.shop, token, 500)).map(toExternal);
  },

  async fetchProduct(sellerId, externalId) {
    const { conn, token } = await session(sellerId);
    const p = await fetchShopifyProduct(conn.shop, token, externalId);
    return p ? toExternal(p) : null;
  },

  async createOrder(sellerId, order) {
    const { conn, token } = await session(sellerId);
    if (!conn.scope.split(",").includes("write_orders")) throw new NeedsAttention(RECONNECT_FOR_ORDERS);
    const tag = `cikka-${order.orderNumber}`;
    const found = await graphql(conn.shop, token, `query($q: String!) { orders(first: 1, query: $q) { nodes { id } } }`, { q: `tag:'${tag}'` });
    if (found?.orders?.nodes?.[0]?.id) return found.orders.nodes[0].id;

    const [firstName, ...rest] = order.customerName.split(/\s+/);
    const address = {
      firstName,
      lastName: rest.join(" ") || "-",
      address1: order.address,
      city: order.city,
      zip: order.pincode,
      countryCode: "IN",
      phone: order.phone || undefined,
    };
    const data = await graphql(
      conn.shop,
      token,
      `mutation($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput) {
        orderCreate(order: $order, options: $options) { order { id } userErrors { field message } }
      }`,
      {
        order: {
          lineItems: order.lines.map((l) => ({
            variantId: l.variantExternalId,
            quantity: l.quantity,
            priceSet: { shopMoney: { amount: l.unitPrice, currencyCode: "INR" } },
          })),
          currency: "INR",
          financialStatus: "PAID",
          shippingAddress: address,
          billingAddress: address,
          tags: ["Cikka Mall", tag],
          note: `Cikka Mall order ${order.orderNumber}. Paid on Cikka - do not collect payment.`,
        },
        // Already paid for on Cikka, so stock must come down; no store emails to the buyer.
        options: { inventoryBehaviour: "DECREMENT_IGNORING_POLICY", sendReceipt: false, sendFulfillmentReceipt: false },
      },
    );
    check(data?.orderCreate);
    return data.orderCreate.order.id;
  },

  async cancelOrder(sellerId, externalOrderId) {
    const { conn, token } = await session(sellerId);
    const data = await graphql(
      conn.shop,
      token,
      `mutation($id: ID!) {
        orderCancel(orderId: $id, reason: OTHER, restock: true, notifyCustomer: false) { orderCancelUserErrors { field message } }
      }`,
      { id: externalOrderId },
    );
    check(data?.orderCancel);
  },
};
registerStoreAdapter(shopifyAdapter);

/** Ask Shopify to tell us about product and stock changes. Safe to repeat. */
export async function registerShopifyWebhooks(sellerId: string): Promise<void> {
  const { conn, token } = await session(sellerId);
  const uri = `${shopifyConfig().appUrl}/api/shopify/webhooks`;
  for (const topic of ["PRODUCTS_UPDATE", "INVENTORY_LEVELS_UPDATE", "APP_UNINSTALLED"]) {
    const data = await graphql(
      conn.shop,
      token,
      `mutation($topic: WebhookSubscriptionTopic!, $sub: WebhookSubscriptionInput!) {
        webhookSubscriptionCreate(topic: $topic, webhookSubscription: $sub) { userErrors { field message } }
      }`,
      { topic, sub: { uri, format: "JSON" } },
    );
    const errors = (data?.webhookSubscriptionCreate?.userErrors || []).filter((e: any) => !/taken/i.test(e.message));
    if (errors.length) console.warn(`[Shopify] webhook ${topic} for ${conn.shop}: ${errors.map((e: any) => e.message).join("; ")}`);
  }
}

/** Which Shopify product a webhook is about, if we mirror it. */
export async function shopifyProductIdForWebhook(sellerId: string, topic: string, body: any): Promise<string | null> {
  if (topic === "products/update") return body?.admin_graphql_api_id || (body?.id ? `gid://shopify/Product/${body.id}` : null);
  if (topic !== "inventory_levels/update" || !body?.inventory_item_id) return null;
  const item = `gid://shopify/InventoryItem/${body.inventory_item_id}`;
  const links = await prisma.storeProductLink.findMany({ where: { sellerId, platform: "SHOPIFY" } });
  return links.find((l) => (l.variants as any[]).some((v) => v.inventoryItemId === item))?.externalId ?? null;
}
