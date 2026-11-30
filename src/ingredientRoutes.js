
const express = require("express");
const { z } = require("zod");
const { pool, query } = require("./db");
const { requireAuth, requireRole } = require("./auth");

const router = express.Router();

router.use(requireAuth);

const quantitySchema = z.union([
  z.number().finite().min(0).max(999999999),
  z.string().trim().regex(/^\d+(\.\d{1,3})?$/)
]).transform(Number);

const ingredientSchema = z.object({
  name: z.string().trim().min(2).max(150),
  unit: z.string().trim().min(1).max(30),
  minimumStock: quantitySchema
});

const updateSchema = ingredientSchema.partial()
  .refine(data => Object.keys(data).length > 0);

// GET INGREDIENTS
// Owners and employees can view ingredients.
router.get("/", async (req, res, next) => {
  try {
    const result = await query(
      `SELECT
         id,
         name,
         unit,
         current_stock,
         minimum_stock,
         (current_stock <= minimum_stock) AS needs_restock,
         created_at
       FROM ingredients
       ORDER BY name ASC`
    );

    res.json({
      success: true,
      ingredients: result.rows
    });
  } catch (error) {
    next(error);
  }
});

// CREATE INGREDIENT
// Only the owner can create ingredients.
router.post("/", requireRole("owner"), async (req, res, next) => {
  const validation = ingredientSchema.safeParse(req.body);

  if (!validation.success) {
    return res.status(400).json({
      success: false,
      message: "Please provide valid ingredient information."
    });
  }

  const data = validation.data;

  try {
    const result = await query(
      `INSERT INTO ingredients (name, unit, minimum_stock)
       VALUES ($1, $2, $3)
       RETURNING id, name, unit, current_stock,
                 minimum_stock, created_at`,
      [data.name, data.unit, data.minimumStock]
    );

    await query(
      `INSERT INTO audit_logs (user_id, action, description)
       VALUES ($1, $2, $3)`,
      [
        req.user.id,
        "INGREDIENT_CREATED",
        `Created ingredient: ${data.name}`
      ]
    );

    res.status(201).json({
      success: true,
      message: "Ingredient created successfully.",
      ingredient: result.rows[0]
    });
  } catch (error) {
    if (error.code === "23505") {
      return res.status(409).json({
        success: false,
        message: "This ingredient already exists."
      });
    }

    next(error);
  }
});

// UPDATE INGREDIENT
// Stock quantity cannot be edited here.
router.patch("/:id", requireRole("owner"), async (req, res, next) => {
  if (!/^[1-9]\d*$/.test(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid ingredient ID."
    });
  }

  const validation = updateSchema.safeParse(req.body);

  if (!validation.success) {
    return res.status(400).json({
      success: false,
      message: "Please provide valid ingredient information."
    });
  }

  const changes = validation.data;

  try {
    const existing = await query(
      `SELECT id, name, unit, minimum_stock
       FROM ingredients
       WHERE id = $1`,
      [req.params.id]
    );

    if (existing.rowCount === 0) {
      return res.status(404).json({
        success: false,
        message: "Ingredient not found."
      });
    }

    const oldIngredient = existing.rows[0];

    const result = await query(
      `UPDATE ingredients
       SET name = $1,
           unit = $2,
           minimum_stock = $3
       WHERE id = $4
       RETURNING id, name, unit, current_stock,
                 minimum_stock, created_at`,
      [
        changes.name ?? oldIngredient.name,
        changes.unit ?? oldIngredient.unit,
        changes.minimumStock ?? oldIngredient.minimum_stock,
        req.params.id
      ]
    );

    await query(
      `INSERT INTO audit_logs (user_id, action, description)
       VALUES ($1, $2, $3)`,
      [
        req.user.id,
        "INGREDIENT_UPDATED",
        `Updated ingredient: ${oldIngredient.name}`
      ]
    );

    res.json({
      success: true,
      message: "Ingredient updated successfully.",
      ingredient: result.rows[0]
    });
  } catch (error) {
    if (error.code === "23505") {
      return res.status(409).json({
        success: false,
        message: "An ingredient with this name already exists."
      });
    }

    next(error);
  }
});

// DELETE INGREDIENT
// Only unused ingredients can be permanently deleted.
router.delete("/:id", requireRole("owner"), async (req, res, next) => {
  if (!/^[1-9]\d*$/.test(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid ingredient ID."
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const existing = await client.query(
      `SELECT id, name, current_stock
       FROM ingredients
       WHERE id = $1
       FOR UPDATE`,
      [req.params.id]
    );

    if (existing.rowCount === 0) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        success: false,
        message: "Ingredient not found."
      });
    }

    const ingredient = existing.rows[0];

    const references = await client.query(
      `SELECT
         EXISTS (
           SELECT 1 FROM recipe_ingredients
           WHERE ingredient_id = $1
         ) AS used_in_recipes,
         EXISTS (
           SELECT 1 FROM inventory_movements
           WHERE ingredient_id = $1
         ) AS has_movements`,
      [req.params.id]
    );

    if (
      references.rows[0].used_in_recipes ||
      references.rows[0].has_movements ||
      Number(ingredient.current_stock) !== 0
    ) {
      await client.query("ROLLBACK");

      return res.status(409).json({
        success: false,
        message: "This ingredient has stock or is linked to recipes or inventory records. It cannot be deleted."
      });
    }

    await client.query(
      "DELETE FROM ingredients WHERE id = $1",
      [req.params.id]
    );

    await client.query(
      `INSERT INTO audit_logs (user_id, action, description)
       VALUES ($1, $2, $3)`,
      [
        req.user.id,
        "INGREDIENT_DELETED",
        `Deleted ingredient: ${ingredient.name}`
      ]
    );

    await client.query("COMMIT");

    res.json({
      success: true,
      message: "Ingredient deleted successfully."
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});

    if (error.code === "23503") {
      return res.status(409).json({
        success: false,
        message: "This ingredient is linked to existing records and cannot be deleted."
      });
    }

    next(error);
  } finally {
    client.release();
  }
});

module.exports = router;
