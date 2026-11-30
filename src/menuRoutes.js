
const express = require("express");
const { z } = require("zod");
const { pool, query } = require("./db");
const { requireAuth, requireRole } = require("./auth");

const router = express.Router();

// All menu management requires an authenticated owner or employee.
router.use(requireAuth);

const categorySchema = z.object({
  name: z.string().trim().min(2).max(100)
});

// GET ALL CATEGORIES
router.get("/categories", async (req, res, next) => {
  try {
    const result = await query(
      `SELECT id, name, created_at
       FROM menu_categories
       ORDER BY name ASC`
    );

    res.json({
      success: true,
      categories: result.rows
    });
  } catch (error) {
    next(error);
  }
});

// CREATE CATEGORY
router.post(
  "/categories",
  requireRole("owner"),
  async (req, res, next) => {
    const validation = categorySchema.safeParse(req.body);

    if (!validation.success) {
      return res.status(400).json({
        success: false,
        message: "Please provide a valid category name."
      });
    }

    try {
      const result = await query(
        `INSERT INTO menu_categories (name)
         VALUES ($1)
         RETURNING id, name, created_at`,
        [validation.data.name]
      );

      await query(
        `INSERT INTO audit_logs (user_id, action, description)
         VALUES ($1, $2, $3)`,
        [
          req.user.id,
          "MENU_CATEGORY_CREATED",
          `Created category: ${validation.data.name}`
        ]
      );

      res.status(201).json({
        success: true,
        message: "Category created successfully.",
        category: result.rows[0]
      });
    } catch (error) {
      if (error.code === "23505") {
        return res.status(409).json({
          success: false,
          message: "A category with that name already exists."
        });
      }

      next(error);
    }
  }
);

// RENAME CATEGORY
router.patch(
  "/categories/:id",
  requireRole("owner"),
  async (req, res, next) => {
    if (!/^[1-9]\d*$/.test(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid category ID."
      });
    }

    const validation = categorySchema.safeParse(req.body);

    if (!validation.success) {
      return res.status(400).json({
        success: false,
        message: "Please provide a valid category name."
      });
    }

    try {
      const result = await query(
        `UPDATE menu_categories
         SET name = $1
         WHERE id = $2
         RETURNING id, name, created_at`,
        [validation.data.name, req.params.id]
      );

      if (result.rowCount === 0) {
        return res.status(404).json({
          success: false,
          message: "Category not found."
        });
      }

      await query(
        `INSERT INTO audit_logs (user_id, action, description)
         VALUES ($1, $2, $3)`,
        [
          req.user.id,
          "MENU_CATEGORY_UPDATED",
          `Renamed category to: ${validation.data.name}`
        ]
      );

      res.json({
        success: true,
        message: "Category updated successfully.",
        category: result.rows[0]
      });
    } catch (error) {
      if (error.code === "23505") {
        return res.status(409).json({
          success: false,
          message: "A category with that name already exists."
        });
      }

      next(error);
    }
  }
);

// DELETE CATEGORY
router.delete(
  "/categories/:id",
  requireRole("owner"),
  async (req, res, next) => {
    if (!/^[1-9]\d*$/.test(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid category ID."
      });
    }

    try {
      const result = await query(
        `DELETE FROM menu_categories
         WHERE id = $1
           AND NOT EXISTS (
             SELECT 1
             FROM menu_items
             WHERE category_id = menu_categories.id
           )
         RETURNING id, name`,
        [req.params.id]
      );

      if (result.rowCount === 0) {
        const existing = await query(
          `SELECT id
           FROM menu_categories
           WHERE id = $1`,
          [req.params.id]
        );

        if (existing.rowCount === 0) {
          return res.status(404).json({
            success: false,
            message: "Category not found."
          });
        }

        return res.status(409).json({
          success: false,
          message: "This category contains menu items and cannot be deleted."
        });
      }

      await query(
        `INSERT INTO audit_logs (user_id, action, description)
         VALUES ($1, $2, $3)`,
        [
          req.user.id,
          "MENU_CATEGORY_DELETED",
          `Deleted category: ${result.rows[0].name}`
        ]
      );

      res.json({
        success: true,
        message: "Category deleted successfully."
      });
    } catch (error) {
      next(error);
    }
  }
);

module.exports = router;
