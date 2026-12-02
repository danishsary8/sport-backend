import { sql } from 'drizzle-orm';
import { boolean, check, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { products, variants, type I18n } from './catalog.js';
import { users } from './users.js';

export const wishlistItems = pgTable(
  'wishlist_items',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    productId: uuid('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.productId] })],
);

/** A collection is a saved listing filter (same shape as the catalog query params). */
export const collections = pgTable('collections', {
  id: uuid('id').primaryKey().defaultRandom(),
  slug: text('slug').notNull().unique(),
  nameI18n: jsonb('name_i18n').$type<I18n>().notNull(),
  descriptionI18n: jsonb('description_i18n').$type<I18n>(),
  rule: jsonb('rule').$type<Record<string, unknown>>().notNull().default({}),
  sort: integer('sort').notNull().default(0),
  active: boolean('active').notNull().default(true),
});

export const HOME_SECTION_TYPES = ['hero', 'product_rail', 'category_grid', 'brand_row'] as const;

export const homeSections = pgTable('home_sections', {
  id: uuid('id').primaryKey().defaultRandom(),
  type: text('type').$type<(typeof HOME_SECTION_TYPES)[number]>().notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
  sort: integer('sort').notNull().default(0),
  active: boolean('active').notNull().default(true),
  startsAt: timestamp('starts_at', { withTimezone: true }),
  endsAt: timestamp('ends_at', { withTimezone: true }),
});

/**
 * Starting sales per product: units the shop counts as already sold, added to real sales when ranking best
 * sellers. Lets a new shop open with a sensible Best sellers row without inventing orders (which would show
 * in revenue, order lists and stock history). Delete a row to drop a product's head start.
 */
export const salesBaseline = pgTable('sales_baseline', {
  productId: uuid('product_id')
    .primaryKey()
    .references(() => products.id, { onDelete: 'cascade' }),
  units: integer('units').notNull(),
  note: text('note'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [check('sales_baseline_units_check', sql`${t.units} >= 0`)]);

/**
 * "Tell me when it's back" for one size: the customer links their Telegram chat through the shop's bot; when the
 * size can be sold online again they get one message. Free (Telegram), no phone number or email needed.
 */
export const stockAlerts = pgTable(
  'stock_alerts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    variantId: uuid('variant_id')
      .notNull()
      .references(() => variants.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    chatId: text('chat_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    notifiedAt: timestamp('notified_at', { withTimezone: true }),
  },
  (t) => [
    index('stock_alerts_waiting_idx').on(t.variantId).where(sql`${t.notifiedAt} is null and ${t.chatId} is not null`),
    uniqueIndex('stock_alerts_chat_variant_idx').on(t.variantId, t.chatId).where(sql`${t.notifiedAt} is null and ${t.chatId} is not null`),
  ],
);
