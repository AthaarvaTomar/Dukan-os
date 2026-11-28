import assert from "node:assert/strict";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";

import {
  buildSupabaseDemoSeed,
  deterministicUuid,
  seedBusinessDemoData,
} from "../lib/db/demo-seed.ts";
import { assembleDemoData, type BusinessTables } from "../lib/db/mapping.ts";
import { assertDemoDataIntegrity } from "../lib/demo-data/integrity.ts";
import { POST as assistantPost } from "../app/api/assistant/route.ts";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const ALLOWED_CAMPAIGN_STATUSES = new Set(["draft", "approved", "demo_executed", "cancelled"]);

test("buildSupabaseDemoSeed: generates valid UUIDs, relational integrity, and schema-compliant rows", () => {
  const businessId = "11111111-2222-4333-8444-555555555555";
  const anchor = new Date("2026-11-28T12:00:00.000Z");
  const payload = buildSupabaseDemoSeed(businessId, anchor);

  assert.equal(payload.customers.length, 34);
  assert.equal(payload.products.length, 24);
  assert.ok(payload.sales.length >= 400);
  assert.ok(payload.saleItems.length >= payload.sales.length);
  assert.equal(payload.expenses.length, 24);
  assert.ok(payload.stockMovements.length > 0);
  assert.equal(payload.campaigns.length, 6);
  assert.equal(payload.supplierOrders.length, 2);

  const customerIds = new Set(payload.customers.map((c) => c.id));
  const productIds = new Set(payload.products.map((p) => p.id));
  const saleIds = new Set(payload.sales.map((s) => s.id));
  const productSkus = new Set(payload.products.map((p) => p.sku));

  assert.equal(productSkus.size, payload.products.length, "product SKUs must be unique");

  for (const c of payload.customers) {
    assert.match(c.id, UUID_REGEX);
    assert.equal(c.business_id, businessId);
  }
  for (const p of payload.products) {
    assert.match(p.id, UUID_REGEX);
    assert.ok(p.stock >= 0);
  }
  for (const s of payload.sales) {
    assert.match(s.id, UUID_REGEX);
    assert.ok(s.customer_id && customerIds.has(s.customer_id));
  }
  for (const item of payload.saleItems) {
    assert.match(item.id, UUID_REGEX);
    assert.ok(saleIds.has(item.sale_id));
    assert.ok(item.product_id && productIds.has(item.product_id));
  }
  for (const mv of payload.stockMovements) {
    assert.match(mv.id, UUID_REGEX);
    assert.ok(productIds.has(mv.product_id));
  }
  for (const exp of payload.expenses) {
    assert.match(exp.id, UUID_REGEX);
    assert.match(exp.date, DATE_REGEX);
  }
  for (const cmp of payload.campaigns) {
    assert.match(cmp.id, UUID_REGEX);
    assert.ok(ALLOWED_CAMPAIGN_STATUSES.has(cmp.status), `unexpected status: ${cmp.status}`);
    assert.match(cmp.start_date, DATE_REGEX);
    assert.match(cmp.end_date, DATE_REGEX);
    assert.ok(cmp.end_date >= cmp.start_date, "end_date must be >= start_date");
  }

  // Verify denormalized customer metrics match sales totals
  const salesTotal = payload.sales.reduce((sum, s) => sum + s.total_amount, 0);
  const customerTotal = payload.customers.reduce((sum, c) => sum + c.total_spent, 0);
  assert.equal(Number(customerTotal.toFixed(2)), Number(salesTotal.toFixed(2)));
  assert.equal(
    payload.customers.reduce((sum, c) => sum + c.order_count, 0),
    payload.sales.length,
  );

  // Deterministic across runs for same businessId
  assert.equal(
    deterministicUuid(businessId, "customer:cus-001"),
    deterministicUuid(businessId, "customer:cus-001"),
  );
  assert.notEqual(
    deterministicUuid(businessId, "customer:cus-001"),
    deterministicUuid("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", "customer:cus-001"),
  );

  // Verify assembled DemoData from seeded rows passes assertDemoDataIntegrity
  const assembled = assembleDemoData({
    customers: payload.customers,
    products: payload.products.map((p) => ({
      ...p,
      created_at: anchor.toISOString(),
      updated_at: anchor.toISOString(),
    })),
    sales: payload.sales,
    saleItems: payload.saleItems,
    expenses: payload.expenses,
    stockMovements: payload.stockMovements,
    campaigns: payload.campaigns,
    supplierOrders: payload.supplierOrders,
  } as BusinessTables);
  assert.doesNotThrow(() => assertDemoDataIntegrity(assembled));
});

test("POST /api/assistant: accepts assembled demo-seeded dataset and returns deterministic fallback when AI key fails", async () => {
  const businessId = "11111111-2222-4333-8444-555555555555";
  const anchor = new Date("2026-11-28T12:00:00.000Z");
  const payload = buildSupabaseDemoSeed(businessId, anchor);
  const assembled = assembleDemoData({
    customers: payload.customers,
    products: payload.products.map((p) => ({
      ...p,
      created_at: anchor.toISOString(),
      updated_at: anchor.toISOString(),
    })),
    sales: payload.sales,
    saleItems: payload.saleItems,
    expenses: payload.expenses,
    stockMovements: payload.stockMovements,
    campaigns: payload.campaigns,
    supplierOrders: payload.supplierOrders,
  } as BusinessTables);

  const prevGeminiKey = process.env.GEMINI_API_KEY;
  const prevGeminiModel = process.env.GEMINI_MODEL;
  const prevProvider = process.env.AI_PROVIDER;
  const prevFetch = globalThis.fetch;

  try {
    process.env.AI_PROVIDER = "gemini";
    process.env.GEMINI_API_KEY = "AQ.test_express_key";
    process.env.GEMINI_MODEL = "gemini-2.5-flash";
    globalThis.fetch = async () => Response.json({ error: "API_KEY_INVALID" }, { status: 400 });

    const response = await assistantPost(
      new Request("http://localhost/api/assistant", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Aaj ki bikri kitni hui?", data: assembled }),
      }),
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as { intent: string; reply: string };
    assert.equal(body.intent, "get_sales");
    assert.match(body.reply, /Aaj aapki total bikri/);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
    if (prevGeminiModel === undefined) delete process.env.GEMINI_MODEL;
    else process.env.GEMINI_MODEL = prevGeminiModel;
    if (prevProvider === undefined) delete process.env.AI_PROVIDER;
    else process.env.AI_PROVIDER = prevProvider;
  }
});

test("seedBusinessDemoData: clears tables in FK-safe order and inserts all demo tables", async () => {
  const businessId = "11111111-2222-4333-8444-555555555555";
  const ops: Array<{ op: "delete" | "insert"; table: string; count?: number }> = [];

  const fakeSupabase = {
    from(table: string) {
      return {
        delete() {
          return {
            eq(col: string, val: string) {
              assert.equal(col, "business_id");
              assert.equal(val, businessId);
              ops.push({ op: "delete", table });
              return Promise.resolve({ error: null });
            },
          };
        },
        insert(rows: unknown[]) {
          ops.push({ op: "insert", table, count: rows.length });
          return Promise.resolve({ error: null });
        },
      };
    },
  } as unknown as SupabaseClient;

  const summary = await seedBusinessDemoData(fakeSupabase, businessId, {
    anchor: new Date("2026-11-28T12:00:00.000Z"),
  });

  assert.equal(summary.businessId, businessId);
  assert.equal(summary.warnings.length, 0);
  assert.equal(summary.counts.customers, 34);
  assert.equal(summary.counts.products, 24);
  assert.equal(summary.counts.campaigns, 6);

  const deleteTables = ops.filter((o) => o.op === "delete").map((o) => o.table);
  assert.ok(deleteTables.indexOf("sale_items") < deleteTables.indexOf("sales"));
  assert.ok(deleteTables.indexOf("sales") < deleteTables.indexOf("customers"));
  assert.ok(deleteTables.indexOf("stock_movements") < deleteTables.indexOf("products"));
  assert.ok(deleteTables.indexOf("campaign_recipients") < deleteTables.indexOf("campaigns"));

  const insertedTotals = new Map<string, number>();
  for (const op of ops) {
    if (op.op === "insert") {
      insertedTotals.set(op.table, (insertedTotals.get(op.table) ?? 0) + (op.count ?? 0));
    }
  }
  assert.equal(insertedTotals.get("customers"), summary.counts.customers);
  assert.equal(insertedTotals.get("products"), summary.counts.products);
  assert.equal(insertedTotals.get("sales"), summary.counts.sales);
  assert.equal(insertedTotals.get("sale_items"), summary.counts.saleItems);
  assert.equal(insertedTotals.get("expenses"), summary.counts.expenses);
  assert.equal(insertedTotals.get("stock_movements"), summary.counts.stockMovements);
  assert.equal(insertedTotals.get("campaigns"), summary.counts.campaigns);
  assert.equal(insertedTotals.get("supplier_orders"), summary.counts.supplierOrders);
});
