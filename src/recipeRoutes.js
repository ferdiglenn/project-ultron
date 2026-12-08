
const express = require("express");
const { z } = require("zod");
const { pool } = require("./db");
const { requireAuth, requireRole } = require("./auth");

const router = express.Router();

router.use(requireAuth);

const recipeSchema = z.object({
  ingredients: z.array(
    z.object({
      ingredientId: z.union([
        z.string().regex(/^[1-9]\d*$/),
        z.number().int().positive()
      ]),
      quantity: z.union([
        z.number().finite().positive().max(999999999),
        z.string().trim().regex(/^\d+(\.\d{1,3})?$/)
      ]).transform(Number).refine(v => v > 0 && v <= 999999999),
      quantityUnit: z.string().trim().min(1).max(30).optional()
    })
  ).min(1).max(100)
}).refine(data => {
  const ids = data.ingredients.map(x => String(x.ingredientId));
  return new Set(ids).size === ids.length;
});

async function audit(client, userId, action, description) {
  await client.query(
    `INSERT INTO audit_logs (user_id, action, description)
     VALUES ($1, $2, $3)`,
    [userId, action, description]
  );
}

// VALIDATE RECIPE UNITS AGAINST INVENTORY UNITS
async function prepareRecipeLines(client, lines) {
  const ids = lines.map(line => String(line.ingredientId));

  const found = await client.query(
    `SELECT id, name, unit
     FROM ingredients
     WHERE id = ANY($1::bigint[])`,
    [ids]
  );

  if (found.rowCount !== ids.length) {
    throw new Error("One or more ingredients do not exist.");
  }

  const ingredientMap = new Map(
    found.rows.map(item => [String(item.id), item])
  );

  return lines.map(line => {
    const ingredient = ingredientMap.get(String(line.ingredientId));

    const isRice =
      ingredient.name.trim().toLowerCase() === "rice";

    const inventoryUnit = ingredient.unit.trim();
    const quantityUnit = line.quantityUnit || inventoryUnit;

    if (isRice) {
      if (inventoryUnit.toLowerCase() !== "kg") {
        throw new Error(
          "The Rice inventory unit must remain kg to use cup measurements."
        );
      }

      if (!["kg", "cup"].includes(quantityUnit.toLowerCase())) {
        throw new Error(
          "Rice recipes can only use kg or cup as their measurement unit."
        );
      }

      return {
        ...line,
        quantityUnit: quantityUnit.toLowerCase()
      };
    }

    if (quantityUnit !== inventoryUnit) {
      throw new Error(
        `${ingredient.name} must use its inventory unit (${inventoryUnit}).`
      );
    }

    return {
      ...line,
      quantityUnit: inventoryUnit
    };
  });
}

// GET ALL RECIPES
router.get("/", async (req, res, next) => {
  try {
    const result = await pool.query(`
      SELECT
        mi.id AS menu_item_id,
        mi.name AS menu_item_name,
        r.id AS recipe_id,
        r.version,
        COALESCE(
          json_agg(
            json_build_object(
              'ingredientId', i.id,
              'ingredientName', i.name,
              'unit', ri.quantity_unit,
              'inventoryUnit', i.unit,
              'quantity', ri.quantity
            ) ORDER BY i.name
          ) FILTER (WHERE ri.id IS NOT NULL),
          '[]'::json
        ) AS ingredients
      FROM menu_items mi
      LEFT JOIN recipes r
        ON r.menu_item_id = mi.id AND r.is_active = TRUE
      LEFT JOIN recipe_ingredients ri ON ri.recipe_id = r.id
      LEFT JOIN ingredients i ON i.id = ri.ingredient_id
      GROUP BY mi.id, mi.name, r.id, r.version
      ORDER BY mi.name
    `);

    res.json({ success: true, recipes: result.rows });
  } catch (error) {
    next(error);
  }
});

// CREATE RECIPE
router.post(
  "/menu-items/:menuItemId",
  requireRole("owner"),
  async (req, res, next) => {
    if (!/^[1-9]\d*$/.test(req.params.menuItemId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid menu item ID."
      });
    }

    const validation = recipeSchema.safeParse(req.body);

    if (!validation.success) {
      return res.status(400).json({
        success: false,
        message: "Provide valid ingredients and quantities. Each ingredient must appear only once."
      });
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const menu = await client.query(
        "SELECT id, name FROM menu_items WHERE id = $1 FOR UPDATE",
        [req.params.menuItemId]
      );

      if (!menu.rowCount) {
        await client.query("ROLLBACK");
        return res.status(404).json({
          success: false,
          message: "Menu item not found."
        });
      }

      const active = await client.query(
        `SELECT id FROM recipes
         WHERE menu_item_id = $1 AND is_active = TRUE`,
        [req.params.menuItemId]
      );

      if (active.rowCount) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          success: false,
          message: "An active recipe already exists. Use the update function."
        });
      }

      const lines = await prepareRecipeLines(
        client,
        validation.data.ingredients
      );

      const version = await client.query(
        `SELECT COALESCE(MAX(version), 0) + 1 AS next_version
         FROM recipes WHERE menu_item_id = $1`,
        [req.params.menuItemId]
      );

      const created = await client.query(
        `INSERT INTO recipes (menu_item_id, version, is_active)
         VALUES ($1, $2, TRUE)
         RETURNING id, version`,
        [req.params.menuItemId, version.rows[0].next_version]
      );

      for (const line of lines) {
        await client.query(
          `INSERT INTO recipe_ingredients
           (recipe_id, ingredient_id, quantity, quantity_unit)
           VALUES ($1, $2, $3, $4)`,
          [
            created.rows[0].id,
            line.ingredientId,
            line.quantity,
            line.quantityUnit
          ]
        );
      }

      await audit(
        client,
        req.user.id,
        "RECIPE_CREATED",
        `Created recipe for ${menu.rows[0].name}, version ${created.rows[0].version}`
      );

      await client.query("COMMIT");

      res.status(201).json({
        success: true,
        message: "Recipe created successfully.",
        recipeId: created.rows[0].id,
        version: created.rows[0].version
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});

      if (
        error.message === "One or more ingredients do not exist." ||
        error.message.startsWith("The Rice") ||
        error.message.startsWith("Rice recipes") ||
        error.message.includes("must use its inventory unit")
      ) {
        return res.status(400).json({
          success: false,
          message: error.message
        });
      }

      next(error);
    } finally {
      client.release();
    }
  }
);

// UPDATE RECIPE: CREATE A NEW VERSION
router.put(
  "/menu-items/:menuItemId",
  requireRole("owner"),
  async (req, res, next) => {
    if (!/^[1-9]\d*$/.test(req.params.menuItemId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid menu item ID."
      });
    }

    const validation = recipeSchema.safeParse(req.body);

    if (!validation.success) {
      return res.status(400).json({
        success: false,
        message: "Provide valid ingredients and quantities."
      });
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const menu = await client.query(
        "SELECT id, name FROM menu_items WHERE id = $1 FOR UPDATE",
        [req.params.menuItemId]
      );

      if (!menu.rowCount) {
        await client.query("ROLLBACK");
        return res.status(404).json({
          success: false,
          message: "Menu item not found."
        });
      }

      const active = await client.query(
        `SELECT id FROM recipes
         WHERE menu_item_id = $1 AND is_active = TRUE
         FOR UPDATE`,
        [req.params.menuItemId]
      );

      if (!active.rowCount) {
        await client.query("ROLLBACK");
        return res.status(404).json({
          success: false,
          message: "No active recipe exists."
        });
      }

      const lines = await prepareRecipeLines(
        client,
        validation.data.ingredients
      );

      await client.query(
        "UPDATE recipes SET is_active = FALSE WHERE id = $1",
        [active.rows[0].id]
      );

      const version = await client.query(
        `SELECT COALESCE(MAX(version), 0) + 1 AS next_version
         FROM recipes WHERE menu_item_id = $1`,
        [req.params.menuItemId]
      );

      const created = await client.query(
        `INSERT INTO recipes (menu_item_id, version, is_active)
         VALUES ($1, $2, TRUE)
         RETURNING id, version`,
        [req.params.menuItemId, version.rows[0].next_version]
      );

      for (const line of lines) {
        await client.query(
          `INSERT INTO recipe_ingredients
           (recipe_id, ingredient_id, quantity, quantity_unit)
           VALUES ($1, $2, $3, $4)`,
          [
            created.rows[0].id,
            line.ingredientId,
            line.quantity,
            line.quantityUnit
          ]
        );
      }

      await audit(
        client,
        req.user.id,
        "RECIPE_VERSION_CREATED",
        `Created recipe version ${created.rows[0].version} for ${menu.rows[0].name}`
      );

      await client.query("COMMIT");

      res.json({
        success: true,
        message: "Recipe updated. Previous version retained.",
        recipeId: created.rows[0].id,
        version: created.rows[0].version
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});

      if (
        error.message === "One or more ingredients do not exist." ||
        error.message.startsWith("The Rice") ||
        error.message.startsWith("Rice recipes") ||
        error.message.includes("must use its inventory unit")
      ) {
        return res.status(400).json({
          success: false,
          message: error.message
        });
      }

      next(error);
    } finally {
      client.release();
    }
  }
);

// VIEW RECIPE HISTORY
router.get("/menu-items/:menuItemId/history", async (req, res, next) => {
  if (!/^[1-9]\d*$/.test(req.params.menuItemId)) {
    return res.status(400).json({
      success: false,
      message: "Invalid menu item ID."
    });
  }

  try {
    const result = await pool.query(
      `SELECT
         r.id AS recipe_id,
         r.version,
         r.is_active,
         r.created_at,
         COALESCE(
           json_agg(
             json_build_object(
               'ingredientId', i.id,
               'ingredientName', i.name,
               'unit', ri.quantity_unit,
               'inventoryUnit', i.unit,
               'quantity', ri.quantity
             ) ORDER BY i.name
           ) FILTER (WHERE ri.id IS NOT NULL),
           '[]'::json
         ) AS ingredients
       FROM recipes r
       LEFT JOIN recipe_ingredients ri ON ri.recipe_id = r.id
       LEFT JOIN ingredients i ON i.id = ri.ingredient_id
       WHERE r.menu_item_id = $1
       GROUP BY r.id
       ORDER BY r.version DESC`,
      [req.params.menuItemId]
    );

    res.json({ success: true, history: result.rows });
  } catch (error) {
    next(error);
  }
});

// DEACTIVATE RECIPE WITHOUT DELETING HISTORY
router.delete(
  "/menu-items/:menuItemId",
  requireRole("owner"),
  async (req, res, next) => {
    if (!/^[1-9]\d*$/.test(req.params.menuItemId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid menu item ID."
      });
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const menu = await client.query(
        "SELECT id, name FROM menu_items WHERE id = $1 FOR UPDATE",
        [req.params.menuItemId]
      );

      if (!menu.rowCount) {
        await client.query("ROLLBACK");
        return res.status(404).json({
          success: false,
          message: "Menu item not found."
        });
      }

      const result = await client.query(
        `UPDATE recipes SET is_active = FALSE
         WHERE menu_item_id = $1 AND is_active = TRUE
         RETURNING version`,
        [req.params.menuItemId]
      );

      if (!result.rowCount) {
        await client.query("ROLLBACK");
        return res.status(404).json({
          success: false,
          message: "No active recipe found."
        });
      }

      await audit(
        client,
        req.user.id,
        "RECIPE_DEACTIVATED",
        `Deactivated recipe for ${menu.rows[0].name}`
      );

      await client.query("COMMIT");

      res.json({
        success: true,
        message: "Recipe deactivated. History retained."
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      next(error);
    } finally {
      client.release();
    }
  }
);

module.exports = router;
