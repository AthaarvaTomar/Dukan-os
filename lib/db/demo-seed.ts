import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

import { createDemoData } from "../demo-data/seed";
import type {
  CampaignStatus,
  DemoData,
  MarketingCampaign,
  ProductCategory,
} from "../demo-data/types";

const SUPPLIER_BY_CATEGORY: Record<ProductCategory, string> = {
  Groceries: "Annapurna Wholesale Traders",
  Beverages: "Deccan Beverage Distributors",
  Household: "Metro Homecare Agencies",
  "Personal care": "Kaveri Consumer Supplies",
  Snacks: "Bengaluru Crunch Wholesale",
  Stationery: "Vidya Paper & Stationery Mart",
};

export interface SeedCustomerRow {
  id: string;
  business_id: string;
  name: string;
  phone: string;
  email: string;
  address: string;
  notes: string;
  joined_at: string;
  marketing_consent: "granted" | "unknown" | "revoked";
  opted_out_at: string | null;
  total_spent: number;
  order_count: number;
  last_purchase_date: string | null;
}

export interface SeedProductRow {
  id: string;
  business_id: string;
  name: string;
  sku: string;
  unit: string;
  category: string;
  price: number;
  cost_price: number;
  stock: number;
  reorder_level: number;
  supplier_name: string | null;
}

export interface SeedSaleRow {
  id: string;
  business_id: string;
  customer_id: string | null;
  date: string;
  subtotal: number;
  discount: number;
  total_amount: number;
  payment_method: string;
  status: string;
}

export interface SeedSaleItemRow {
  id: string;
  sale_id: string;
  business_id: string;
  product_id: string | null;
  product_name: string;
  quantity: number;
  unit_price: number;
  unit_cost: number;
}

export interface SeedExpenseRow {
  id: string;
  business_id: string;
  description: string;
  category: string;
  amount: number;
  date: string;
  vendor: string;
  notes: string;
}

export interface SeedStockMovementRow {
  id: string;
  business_id: string;
  product_id: string;
  product_name: string;
  operation: "stock-in" | "stock-out" | "adjustment";
  quantity_changed: number;
  previous_stock: number;
  new_stock: number;
  reason: string;
  created_at: string;
}

export interface SeedCampaignRow {
  id: string;
  business_id: string;
  name: string;
  channel: string;
  status: "draft" | "approved" | "demo_executed" | "cancelled";
  execution_mode: "demo";
  version: number;
  approved_version: number | null;
  offer_text: string;
  target_segment: "all" | "inactive" | "regular" | "new" | "high-value";
  template_text: string;
  cooldown_days: number;
  message_cap: number;
  start_date: string;
  end_date: string;
  budget: number;
  audience_size: number;
  sent_count: number;
  conversions: number;
  revenue: number;
  summary_message: string;
}

export interface SeedSupplierOrderRow {
  id: string;
  business_id: string;
  supplier_name: string;
  status: "draft" | "approved";
  created_at: string;
  approved_at: string | null;
  items: Array<{
    productId: string;
    productName: string;
    currentStock: number;
    reorderQuantity: number;
    purchaseCost: number;
    estimatedAmount: number;
  }>;
}

export interface SupabaseDemoSeedPayload {
  customers: SeedCustomerRow[];
  products: SeedProductRow[];
  sales: SeedSaleRow[];
  saleItems: SeedSaleItemRow[];
  expenses: SeedExpenseRow[];
  stockMovements: SeedStockMovementRow[];
  campaigns: SeedCampaignRow[];
  supplierOrders: SeedSupplierOrderRow[];
}

export interface SeedBusinessSummary {
  businessId: string;
  counts: {
    customers: number;
    products: number;
    sales: number;
    saleItems: number;
    expenses: number;
    stockMovements: number;
    campaigns: number;
    supplierOrders: number;
  };
  warnings: string[];
}

/** Deterministic RFC-4122 v5-shaped UUID scoped to a business and local demo key. */
export function deterministicUuid(businessId: string, key: string): string {
  const bytes = createHash("sha256")
    .update(`dukanos-demo-seed:${businessId}:${key}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function toIsoDate(isoTimestamp: string): string {
  return isoTimestamp.slice(0, 10);
}

function daysAgoIso(days: number, anchor: Date): string {
  const d = new Date(anchor);
  d.setUTCHours(10, 30, 0, 0);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString();
}

function mapCampaignStatusForDb(status: CampaignStatus): SeedCampaignRow["status"] {
  if (status === "draft" || status === "approved" || status === "demo_executed" || status === "cancelled") {
    return status;
  }
  if (status === "scheduled") return "approved";
  return "demo_executed";
}

function inferCampaignTargetSegment(campaign: MarketingCampaign): SeedCampaignRow["target_segment"] {
  const lower = campaign.name.toLowerCase();
  if (lower.includes("regular")) return "regular";
  if (lower.includes("festival") || lower.includes("monsoon")) return "all";
  if (lower.includes("inactive") || lower.includes("winback")) return "inactive";
  return "all";
}

export function buildSupabaseDemoSeed(
  businessId: string,
  anchor = new Date(),
  sourceData: DemoData = createDemoData(anchor),
): SupabaseDemoSeedPayload {
  const customerIdMap = new Map<string, string>();
  const productIdMap = new Map<string, string>();

  for (const customer of sourceData.customers) {
    customerIdMap.set(customer.id, deterministicUuid(businessId, `customer:${customer.id}`));
  }
  for (const product of sourceData.products) {
    productIdMap.set(product.id, deterministicUuid(businessId, `product:${product.id}`));
  }

  const sales: SeedSaleRow[] = [];
  const saleItems: SeedSaleItemRow[] = [];
  const customerMetrics = new Map<
    string,
    { totalSpent: number; orderCount: number; lastPurchaseDate: string | null }
  >();

  for (const txn of sourceData.transactions) {
    const saleId = deterministicUuid(businessId, `sale:${txn.id}`);
    const mappedCustomerId = customerIdMap.get(txn.customerId) ?? null;

    sales.push({
      id: saleId,
      business_id: businessId,
      customer_id: mappedCustomerId,
      date: txn.date,
      subtotal: txn.subtotal,
      discount: txn.discount,
      total_amount: txn.totalAmount,
      payment_method: txn.paymentMethod,
      status: txn.status,
    });

    if (mappedCustomerId) {
      const current = customerMetrics.get(mappedCustomerId) ?? {
        totalSpent: 0,
        orderCount: 0,
        lastPurchaseDate: null,
      };
      current.totalSpent = Number((current.totalSpent + txn.totalAmount).toFixed(2));
      current.orderCount += 1;
      if (!current.lastPurchaseDate || txn.date > current.lastPurchaseDate) {
        current.lastPurchaseDate = txn.date;
      }
      customerMetrics.set(mappedCustomerId, current);
    }

    txn.items.forEach((item, itemIdx) => {
      saleItems.push({
        id: deterministicUuid(businessId, `sale_item:${txn.id}:${itemIdx}`),
        sale_id: saleId,
        business_id: businessId,
        product_id: productIdMap.get(item.productId) ?? null,
        product_name: item.productName,
        quantity: item.quantity,
        unit_price: item.unitPrice,
        unit_cost: item.unitCost,
      });
    });
  }

  const customers: SeedCustomerRow[] = sourceData.customers.map((customer) => {
    const id = customerIdMap.get(customer.id)!;
    const metrics = customerMetrics.get(id);
    return {
      id,
      business_id: businessId,
      name: customer.name,
      phone: customer.phone,
      email: customer.email,
      address: customer.address,
      notes: customer.notes,
      joined_at: customer.joinedAt,
      marketing_consent: customer.marketingConsent ?? "unknown",
      opted_out_at: customer.optedOutAt ?? null,
      total_spent: metrics?.totalSpent ?? 0,
      order_count: metrics?.orderCount ?? 0,
      last_purchase_date: metrics?.lastPurchaseDate ?? null,
    };
  });

  const products: SeedProductRow[] = sourceData.products.map((product) => ({
    id: productIdMap.get(product.id)!,
    business_id: businessId,
    name: product.name,
    sku: product.sku,
    unit: product.unit,
    category: product.category,
    price: product.price,
    cost_price: product.costPrice,
    stock: product.stock,
    reorder_level: product.reorderLevel,
    supplier_name: product.supplierName ?? SUPPLIER_BY_CATEGORY[product.category],
  }));

  const expenses: SeedExpenseRow[] = sourceData.expenses.map((expense) => ({
    id: deterministicUuid(businessId, `expense:${expense.id}`),
    business_id: businessId,
    description: expense.description,
    category: expense.category,
    amount: expense.amount,
    date: toIsoDate(expense.date),
    vendor: expense.vendor,
    notes: expense.notes,
  }));

  const stockMovements: SeedStockMovementRow[] = products.slice(0, 14).map((product, idx) => {
    const isStockIn = idx % 3 === 0 && product.stock > 0;
    const delta = isStockIn
      ? Math.min(product.stock, Math.max(1, Math.min(6, product.reorder_level)))
      : -Math.min(4, Math.max(1, product.stock || 2));
    const previousStock = product.stock - delta;
    return {
      id: deterministicUuid(businessId, `movement:${product.sku}:${idx}`),
      business_id: businessId,
      product_id: product.id,
      product_name: product.name,
      operation: isStockIn ? "stock-in" : "stock-out",
      quantity_changed: delta,
      previous_stock: previousStock,
      new_stock: product.stock,
      reason: isStockIn ? "Wholesale restock delivery" : "Daily counter sales",
      created_at: daysAgoIso(idx + 1, anchor),
    };
  });

  const campaigns: SeedCampaignRow[] = sourceData.campaigns.map((campaign) => {
    const startDate = toIsoDate(campaign.startDate);
    const rawEndDate = toIsoDate(campaign.endDate);
    const endDate = rawEndDate >= startDate ? rawEndDate : startDate;
    const status = mapCampaignStatusForDb(campaign.status);

    return {
      id: deterministicUuid(businessId, `campaign:${campaign.id}`),
      business_id: businessId,
      name: campaign.name,
      channel: campaign.channel,
      status,
      execution_mode: "demo",
      version: 1,
      approved_version: status === "draft" ? null : 1,
      offer_text: "15% off on your next visit",
      target_segment: inferCampaignTargetSegment(campaign),
      template_text:
        "Namaste {customer_name}, we have fresh stock waiting for you at our store. Enjoy {offer_text}!",
      cooldown_days: 14,
      message_cap: 50,
      start_date: startDate,
      end_date: endDate,
      budget: campaign.budget,
      audience_size: campaign.audienceSize,
      sent_count: campaign.sentCount,
      conversions: campaign.conversions,
      revenue: campaign.revenue,
      summary_message: `${campaign.name} (${campaign.channel})`,
    };
  });

  const lowStockProducts = products.filter((p) => p.stock <= p.reorder_level);
  const draftOrderItems = lowStockProducts.slice(0, 4).map((p) => {
    const reorderQuantity = Math.max(10, p.reorder_level * 2 - p.stock);
    return {
      productId: p.id,
      productName: p.name,
      currentStock: p.stock,
      reorderQuantity,
      purchaseCost: p.cost_price,
      estimatedAmount: Number((reorderQuantity * p.cost_price).toFixed(2)),
    };
  });

  const approvedOrderItems = products.slice(0, 3).map((p) => {
    const reorderQuantity = Math.max(8, p.reorder_level);
    return {
      productId: p.id,
      productName: p.name,
      currentStock: p.stock,
      reorderQuantity,
      purchaseCost: p.cost_price,
      estimatedAmount: Number((reorderQuantity * p.cost_price).toFixed(2)),
    };
  });

  const supplierOrders: SeedSupplierOrderRow[] = [
    ...(draftOrderItems.length > 0
      ? [
          {
            id: deterministicUuid(businessId, "supplier_order:draft-low-stock"),
            business_id: businessId,
            supplier_name: "Annapurna Wholesale Traders",
            status: "draft" as const,
            created_at: daysAgoIso(1, anchor),
            approved_at: null,
            items: draftOrderItems,
          },
        ]
      : []),
    ...(approvedOrderItems.length > 0
      ? [
          {
            id: deterministicUuid(businessId, "supplier_order:approved-staples"),
            business_id: businessId,
            supplier_name: "Deccan Beverage Distributors",
            status: "approved" as const,
            created_at: daysAgoIso(6, anchor),
            approved_at: daysAgoIso(5, anchor),
            items: approvedOrderItems,
          },
        ]
      : []),
  ];

  return {
    customers,
    products,
    sales,
    saleItems,
    expenses,
    stockMovements,
    campaigns,
    supplierOrders,
  };
}

function isMissingRelationError(message: string): boolean {
  return /does not exist|could not find the table/i.test(message);
}

function isMissingColumnError(message: string): boolean {
  return /column .* does not exist|could not find the .* column/i.test(message);
}

async function insertInChunks(
  supabase: SupabaseClient,
  table: string,
  rows: ReadonlyArray<object>,
  chunkSize = 200,
): Promise<void> {
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const { error } = await supabase.from(table).insert(chunk as Record<string, unknown>[]);
    if (error) {
      throw new Error(`Insert into ${table} failed: ${error.message}`);
    }
  }
}

async function deleteByBusiness(
  supabase: SupabaseClient,
  table: string,
  businessId: string,
  optional = false,
): Promise<void> {
  const { error } = await supabase.from(table).delete().eq("business_id", businessId);
  if (error) {
    if (optional && isMissingRelationError(error.message)) return;
    throw new Error(`Clear ${table} failed: ${error.message}`);
  }
}

/**
 * Replaces all operational records for a single business with fresh demo data.
 * Uses FK-safe delete order and falls back gracefully if optional migration columns
 * (0005/0006) have not been applied yet.
 */
export async function seedBusinessDemoData(
  supabase: SupabaseClient,
  businessId: string,
  options?: { anchor?: Date; sourceData?: DemoData },
): Promise<SeedBusinessSummary> {
  const payload = buildSupabaseDemoSeed(businessId, options?.anchor, options?.sourceData);
  const warnings: string[] = [];

  // 1. Clear existing business records in FK-safe order
  await deleteByBusiness(supabase, "campaign_executions", businessId, true);
  await deleteByBusiness(supabase, "campaign_recipients", businessId);
  await deleteByBusiness(supabase, "message_logs", businessId);
  await deleteByBusiness(supabase, "campaigns", businessId);
  await deleteByBusiness(supabase, "sale_items", businessId);
  await deleteByBusiness(supabase, "sales", businessId);
  await deleteByBusiness(supabase, "stock_movements", businessId);
  await deleteByBusiness(supabase, "supplier_orders", businessId);
  await deleteByBusiness(supabase, "expenses", businessId);
  await deleteByBusiness(supabase, "products", businessId);
  await deleteByBusiness(supabase, "customers", businessId);

  // 2. Insert customers (fallback to base schema if 0005/0006 columns are absent)
  try {
    await insertInChunks(supabase, "customers", payload.customers as unknown as Record<string, unknown>[]);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (!isMissingColumnError(msg)) throw error;
    warnings.push("Inserted base customer columns (optional 0005/0006 columns not yet migrated).");
    const baseCustomers = payload.customers.map(
      ({ id, business_id, name, phone, email, address, notes, joined_at }) => ({
        id,
        business_id,
        name,
        phone,
        email,
        address,
        notes,
        joined_at,
      }),
    );
    await insertInChunks(supabase, "customers", baseCustomers);
  }

  // 3. Insert products, sales, sale_items, expenses, stock_movements
  await insertInChunks(supabase, "products", payload.products as unknown as Record<string, unknown>[]);
  await insertInChunks(supabase, "sales", payload.sales as unknown as Record<string, unknown>[]);
  await insertInChunks(supabase, "sale_items", payload.saleItems as unknown as Record<string, unknown>[]);
  await insertInChunks(supabase, "expenses", payload.expenses as unknown as Record<string, unknown>[]);
  await insertInChunks(
    supabase,
    "stock_movements",
    payload.stockMovements as unknown as Record<string, unknown>[],
  );

  // 4. Insert campaigns (fallback to base schema if 0004/0006 columns are absent)
  try {
    await insertInChunks(supabase, "campaigns", payload.campaigns as unknown as Record<string, unknown>[]);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (!isMissingColumnError(msg)) throw error;
    warnings.push("Inserted base campaign columns (optional 0004/0006 columns not yet migrated).");
    const baseCampaigns = payload.campaigns.map(
      ({
        id,
        business_id,
        name,
        channel,
        status,
        start_date,
        end_date,
        budget,
        audience_size,
        sent_count,
        conversions,
        revenue,
        summary_message,
      }) => ({
        id,
        business_id,
        name,
        channel,
        status: status === "demo_executed" ? "completed" : status === "approved" ? "scheduled" : "draft",
        start_date,
        end_date,
        budget,
        audience_size,
        sent_count,
        conversions,
        revenue,
        summary_message,
      }),
    );
    await insertInChunks(supabase, "campaigns", baseCampaigns);
  }

  // 5. Insert supplier orders
  await insertInChunks(
    supabase,
    "supplier_orders",
    payload.supplierOrders as unknown as Record<string, unknown>[],
  );

  return {
    businessId,
    counts: {
      customers: payload.customers.length,
      products: payload.products.length,
      sales: payload.sales.length,
      saleItems: payload.saleItems.length,
      expenses: payload.expenses.length,
      stockMovements: payload.stockMovements.length,
      campaigns: payload.campaigns.length,
      supplierOrders: payload.supplierOrders.length,
    },
    warnings,
  };
}
