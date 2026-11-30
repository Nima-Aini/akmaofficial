import { eq } from "drizzle-orm";
import { db } from "@/db";
import { products, settings, type ProductRow } from "@/db/schema";
import { DEFAULT_SETTINGS } from "../defaults";
import { resolveProductCategoryLabel, type CategoryDefinition } from "../product-category";

export async function loadTorobCatalog(): Promise<ProductRow[]> {
  if (!db) throw new Error("Torob requires PostgreSQL");
  const [rows, categories] = await Promise.all([
    db.select().from(products).orderBy(products.sortOrder, products.id),
    db.select({ value: settings.value }).from(settings).where(eq(settings.key, "categories")),
  ]);
  const definitions = (categories[0]?.value ?? DEFAULT_SETTINGS.categories) as CategoryDefinition[];
  return (rows as ProductRow[]).map((product) => ({
    ...product, categoryLabel: resolveProductCategoryLabel(product.category, definitions, product.categoryLabel),
  }));
}
