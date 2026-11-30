
const express = require("express");
const { z } = require("zod");
const { pool, query } = require("./db");
const { requireAuth, requireRole } = require("./auth");

const router = express.Router();

router.use(requireAuth);

// Accept prices with no more than two decimal places.
const priceSchema = z.union([
  z.number().finite().min(0).max(9999999999.99),
  z.string().trim().regex(/^\d+(\.\d{1,2})?$/)
]).transform(Number).refine(
  value => Number.isFinite(value) && value <= 9999999999.99,
  "Invalid price."
);

const menuItemSchema = z.object({
  categoryId: z.union([
    z.string().regex(/^[1-9]\d*$/),
    z.number().int().positive()
  ]).nullable().optional(),
  name: z.string().trim().min(2).max(150),
  description: z.string().trim().max(1000).nullable().optional(),
  price: priceSchema,
  isAvailable: z.boolean().optional()
});

const updateSchema = menuItemSchema.partial()
  .refine(data => Object.keys(data).length > 0);

// GET MENU ITEMS
// Both owners and employees can view menu items.
router.get("/items", async (req, res, next) => {
  try {
    const conditions = [];
    const values = [];

    if (req.query.categoryId !== undefined) {
      if (!/^[1-9]\d*$/.test(req.query.categoryId)) {
        return res.status(400).json({
          success: false,
          message: "Invalid category ID."
        });
      }

      values.push(req.query.categoryId);
      conditions.push(`mi.category_id = $${values.length}`);
    }

    const whereClause = conditions.length
      ? `WHERE ${conditions.join(" AND ")}`
      : "";

    const result = await query(
      `SELECT
         mi.id,
         mi.category_id,
         mc.name AS category_name,
         mi.name,
         mi.description,
         mi.price,
         mi.is_available,
         mi.created_at
       FROM menu_items mi
       LEFT JOIN menu_categories mc
         ON mc.id = mi.category_id
       ${whereClause}
       ORDER BY mi.name ASC`,
      values
    );

    res.json({
      success: true,
      items: result.rows
    });
  } catch (error) {
    next(error);
  }
});

// CREATE MENU ITEM
// Only the owner can add menu items.
router.post("/items", requireRole("owner"), async (req, res, next) => {
  const validation = menuItemSchema.safeParse(req.body);

  if (!validation.success) {
    return res.status(400).json({
      success: false,
      message: "Please provide valid menu item information."
    });
  }

  const data = validation.data;
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const result = await client.query(
      `INSERT INTO menu_items
       (category_id, name, description, price, is_available)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, category_id, name, description, price,
                 is_available, created_at`,
      [
        data.categoryId ?? null,
        data.name,
        data.description ?? null,
        data.price,
        data.isAvailable ?? true
      ]
    );

    const item = result.rows[0];

    await client.query(
      `INSERT INTO audit_logs (user_id, action, description)
       VALUES ($1, $2, $3)`,
      [
        req.user.id,
        "MENU_ITEM_CREATED",
        `Created menu item: ${item.name}`
      ]
    );

    await client.query("COMMIT");

    res.status(201).json({
      success: true,
      message: "Menu item created successfully.",
      item
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});

    if (error.code === "23503") {
      return res.status(400).json({
        success: false,
        message: "The selected category does not exist."
      });
    }

    next(error);
  } finally {
    client.release();
  }
});

// UPDATE MENU ITEM
// Only the owner can edit menu items and prices.
router.patch(
  "/items/:id",
  requireRole("owner"),
  async (req, res, next) => {
    if (!/^[1-9]\d*$/.test(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid menu item ID."
      });
    }

    const validation = updateSchema.safeParse(req.body);

    if (!validation.success) {
      return res.status(400).json({
        success: false,
        message: "Please provide valid menu item information."
      });
    }

    const changes = validation.data;
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const existing = await client.query(
        `SELECT id, category_id, name, description, price, is_available
         FROM menu_items
         WHERE id = $1
         FOR UPDATE`,
        [req.params.id]
      );

      if (existing.rowCount === 0) {
        await client.query("ROLLBACK");

        return res.status(404).json({
          success: false,
          message: "Menu item not found."
        });
      }

      const oldItem = existing.rows[0];

      const result = await client.query(
        `UPDATE menu_items
         SET category_id = $1,
             name = $2,
             description = $3,
             price = $4,
             is_available = $5
         WHERE id = $6
         RETURNING id, category_id, name, description, price,
                   is_available, created_at`,
        [
          changes.categoryId !== undefined
            ? changes.categoryId
            : oldItem.category_id,
          changes.name ?? oldItem.name,
          changes.description !== undefined
            ? changes.description
            : oldItem.description,
          changes.price ?? oldItem.price,
          changes.isAvailable ?? oldItem.is_available,
          req.params.id
        ]
      );

      const item = result.rows[0];

      await client.query(
        `INSERT INTO audit_logs (user_id, action, description)
         VALUES ($1, $2, $3)`,
        [
          req.user.id,
          "MENU_ITEM_UPDATED",
          `Updated menu item: ${oldItem.name}`
        ]
      );

      await client.query("COMMIT");

      res.json({
        success: true,
        message: "Menu item updated successfully.",
        item
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});

      if (error.code === "23503") {
        return res.status(400).json({
          success: false,
          message: "The selected category does not exist."
        });
      }

      next(error);
    } finally {
      client.release();
    }
  }
);
// DELETE MENU ITEM
router.delete(
  "/items/:id",
  requireRole("owner"),
  async (req, res, next) => {
    if (!/^[1-9]\d*$/.test(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid menu item ID."
      });
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const existing = await client.query(
        `SELECT id, name
         FROM menu_items
         WHERE id = $1
         FOR UPDATE`,
        [req.params.id]
      );

      if (existing.rowCount === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({
          success: false,
          message: "Menu item not found."
        });
      }

      const item = existing.rows[0];

      const references = await client.query(
        `SELECT
           EXISTS (
             SELECT 1 FROM order_items WHERE menu_item_id = $1
           ) AS used_in_orders,
           EXISTS (
             SELECT 1 FROM recipes WHERE menu_item_id = $1
           ) AS has_recipes`,
        [req.params.id]
      );

      if (
        references.rows[0].used_in_orders ||
        references.rows[0].has_recipes
      ) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          success: false,
          message: "This item is linked to existing orders or recipes. Mark it unavailable instead."
        });
      }

      await client.query(
        "DELETE FROM menu_items WHERE id = $1",
        [req.params.id]
      );

      await client.query(
        `INSERT INTO audit_logs (user_id, action, description)
         VALUES ($1, $2, $3)`,
        [
          req.user.id,
          "MENU_ITEM_DELETED",
          `Deleted menu item: ${item.name}`
        ]
      );

      await client.query("COMMIT");

      res.json({
        success: true,
        message: "Menu item deleted successfully."
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});

      if (error.code === "23503") {
        return res.status(409).json({
          success: false,
          message: "This item is linked to existing records and cannot be deleted."
        });
      }

      next(error);
    } finally {
      client.release();
    }
  }
);
module.exports = router;
