import fs from "node:fs";
import path from "node:path";
import { createSupabaseServiceClient } from "../lib/supabase/service";
import { buildSupabaseDemoSeed, seedBusinessDemoData } from "../lib/db/demo-seed";

function loadEnvFile(filePath: string): void {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    if (!key || process.env[key] !== undefined) continue;
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

interface CliArgs {
  businessId?: string;
  email?: string;
  dryRun: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    businessId: process.env.npm_config_business_id?.trim() || undefined,
    email: process.env.npm_config_email?.trim().toLowerCase() || undefined,
    dryRun: process.env.npm_config_dry_run === "true",
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      args.help = true;
    } else if (token === "--dry-run") {
      args.dryRun = true;
    } else if (token === "--business-id" && argv[i + 1]) {
      args.businessId = argv[++i].trim();
    } else if (token.startsWith("--business-id=")) {
      args.businessId = token.slice("--business-id=".length).trim();
    } else if (token === "--email" && argv[i + 1]) {
      args.email = argv[++i].trim().toLowerCase();
    } else if (token.startsWith("--email=")) {
      args.email = token.slice("--email=".length).trim().toLowerCase();
    }
  }
  return args;
}

function printHelp(): void {
  console.log(`
DukaanOS Supabase Demo Data Seeder

Usage:
  npm run seed:demo
  npm run seed:demo -- --business-id <uuid>
  npm run seed:demo -- --email <owner-email>
  npm run seed:demo -- --dry-run

Behavior:
  - Replaces all operational records (customers, products, sales, sale_items,
    expenses, stock_movements, campaigns, supplier_orders) for the target shop
    with realistic 90-day demo data.
  - If your Supabase project has exactly 1 shop, it is selected automatically.
  - If multiple shops exist, pass --business-id or --email to choose one safely.
`);
}

async function resolveTargetBusiness(
  supabase: ReturnType<typeof createSupabaseServiceClient>,
  args: CliArgs,
): Promise<{ id: string; name: string }> {
  if (args.businessId) {
    const { data, error } = await supabase
      .from("businesses")
      .select("id, name")
      .eq("id", args.businessId)
      .maybeSingle();
    if (error) throw new Error(`Failed to look up business: ${error.message}`);
    if (!data) throw new Error(`No business found with id ${args.businessId}.`);
    return data;
  }

  const { data: businesses, error } = await supabase
    .from("businesses")
    .select("id, name, owner_id, created_at")
    .order("created_at", { ascending: true });

  if (error) throw new Error(`Failed to list businesses: ${error.message}`);
  if (!businesses || businesses.length === 0) {
    throw new Error(
      "No shops exist in Supabase yet. Sign up in the app and complete /onboarding first, then re-run npm run seed:demo.",
    );
  }

  if (args.email) {
    const { data: usersData, error: usersError } = await supabase.auth.admin.listUsers({
      perPage: 1000,
    });
    if (usersError) throw new Error(`Failed to list auth users: ${usersError.message}`);
    const matchedUser = usersData.users.find(
      (u) => u.email?.toLowerCase() === args.email,
    );
    if (!matchedUser) {
      throw new Error(`No Supabase auth user found with email "${args.email}".`);
    }
    const owned = businesses.find((b) => b.owner_id === matchedUser.id);
    if (!owned) {
      throw new Error(
        `User "${args.email}" does not own a business yet. Complete /onboarding first.`,
      );
    }
    return { id: owned.id, name: owned.name };
  }

  if (businesses.length === 1) {
    return { id: businesses[0].id, name: businesses[0].name };
  }

  const list = businesses.map((b) => `  - ${b.name}  (id: ${b.id})`).join("\n");
  throw new Error(
    `Multiple businesses found in Supabase. Re-run with --business-id <uuid> or --email <owner-email>:\n${list}`,
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const rootDir = process.cwd();
  loadEnvFile(path.join(rootDir, ".env.local"));
  loadEnvFile(path.join(rootDir, ".env"));

  if (args.dryRun) {
    const previewId = args.businessId ?? "00000000-0000-4000-8000-000000000000";
    const payload = buildSupabaseDemoSeed(previewId);
    const totalRevenue = payload.sales.reduce((sum, s) => sum + s.total_amount, 0);
    const lowStockCount = payload.products.filter((p) => p.stock <= p.reorder_level).length;
    console.log("Dry run — demo payload generated successfully (no database changes made):");
    console.table({
      customers: payload.customers.length,
      products: payload.products.length,
      lowStockProducts: lowStockCount,
      sales: payload.sales.length,
      saleItems: payload.saleItems.length,
      expenses: payload.expenses.length,
      stockMovements: payload.stockMovements.length,
      campaigns: payload.campaigns.length,
      supplierOrders: payload.supplierOrders.length,
      totalDemoRevenueINR: totalRevenue,
    });
    return;
  }

  const supabase = createSupabaseServiceClient();
  const target = await resolveTargetBusiness(supabase, args);

  console.log(`Seeding demo data into "${target.name}" (${target.id})...`);
  const summary = await seedBusinessDemoData(supabase, target.id);

  for (const warning of summary.warnings) {
    console.warn(`Warning: ${warning}`);
  }

  console.log("\nDemo data injected cleanly:");
  console.table(summary.counts);
  console.log("Refresh your DukaanOS dashboard to view the demo workspace.");
}

main().catch((error: unknown) => {
  console.error("\nSeed failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
