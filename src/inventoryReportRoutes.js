
const express = require("express");
const { pool } = require("./db");
const { requireAuth } = require("./auth");

const router = express.Router();

router.use(requireAuth);

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) {
    return false;
  }

  const date = new Date(value + "T00:00:00Z");

  return !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value;
}

function getDateRange(period, selectedDate) {
  const start = new Date(selectedDate + "T00:00:00Z");

  if (period === "week") {
    const daysSinceMonday = (start.getUTCDay() + 6) % 7;
    start.setUTCDate(start.getUTCDate() - daysSinceMonday);
  }

  if (period === "month") {
    start.setUTCDate(1);
  }

  const end = new Date(start);

  if (period === "day") {
    end.setUTCDate(end.getUTCDate() + 1);
  } else if (period === "week") {
    end.setUTCDate(end.getUTCDate() + 7);
  } else {
    end.setUTCMonth(end.getUTCMonth() + 1);
  }

  return {
    startDate: start.toISOString().slice(0, 10),
    endDate: end.toISOString().slice(0, 10)
  };
}

// GET INVENTORY REPORT
router.get("/", async (req, res, next) => {
  const period = req.query.period || "day";
  const selectedDate = req.query.date;

  if (!["day", "week", "month"].includes(period)) {
    return res.status(400).json({
      success: false,
      message: "Period must be day, week, or month."
    });
  }

  if (!isValidDate(selectedDate)) {
    return res.status(400).json({
      success: false,
      message: "Please provide a valid date (YYYY-MM-DD)."
    });
  }

  const { startDate, endDate } =
    getDateRange(period, selectedDate);

  try {
    // CURRENT STOCK AND LOW-STOCK SUMMARY
    const stockResult = await pool.query(
      `SELECT
         id,
         name,
         unit,
         current_stock,
         minimum_stock,
         (current_stock <= minimum_stock) AS needs_restock
       FROM ingredients
       ORDER BY
         (current_stock <= minimum_stock) DESC,
         name ASC`
    );

    // MOVEMENT SUMMARY
    const summaryResult = await pool.query(
      `SELECT
         COUNT(*)::int AS total_movements,

         COUNT(*) FILTER (
           WHERE movement_type = 'purchase'
         )::int AS purchase_movements,

         COUNT(*) FILTER (
           WHERE movement_type = 'sale_usage'
         )::int AS usage_movements,

         COUNT(*) FILTER (
           WHERE movement_type = 'spoilage'
         )::int AS spoilage_movements,

         COUNT(*) FILTER (
           WHERE movement_type = 'adjustment'
         )::int AS adjustment_movements,

         COUNT(*) FILTER (
           WHERE movement_type = 'opening_stock'
         )::int AS opening_stock_movements,

         COALESCE(SUM(quantity) FILTER (
           WHERE movement_type = 'purchase'
         ), 0) AS purchased_quantity,

         COALESCE(SUM(quantity * unit_cost) FILTER (
           WHERE movement_type = 'purchase'
         ), 0) AS purchase_cost,

         COALESCE(SUM(quantity) FILTER (
           WHERE movement_type = 'sale_usage'
         ), 0) AS used_quantity,

         COALESCE(SUM(quantity) FILTER (
           WHERE movement_type = 'spoilage'
         ), 0) AS spoiled_quantity

       FROM inventory_movements
       WHERE (created_at AT TIME ZONE 'Asia/Manila')::date >= $1::date
         AND (created_at AT TIME ZONE 'Asia/Manila')::date < $2::date`,
      [startDate, endDate]
    );

    // MOVEMENTS PER INGREDIENT
    const ingredientMovementsResult = await pool.query(
      `SELECT
         i.id AS ingredient_id,
         i.name AS ingredient_name,
         i.unit,

         COALESCE(SUM(im.quantity) FILTER (
           WHERE im.movement_type = 'purchase'
         ), 0) AS purchased_quantity,

         COALESCE(SUM(im.quantity * im.unit_cost) FILTER (
           WHERE im.movement_type = 'purchase'
         ), 0) AS purchase_cost,

         COALESCE(SUM(im.quantity) FILTER (
           WHERE im.movement_type = 'sale_usage'
         ), 0) AS used_quantity,

         COALESCE(SUM(im.quantity) FILTER (
           WHERE im.movement_type = 'spoilage'
         ), 0) AS spoiled_quantity,

         COALESCE(SUM(im.quantity) FILTER (
           WHERE im.movement_type = 'adjustment'
             AND im.direction = 'in'
         ), 0) AS adjustment_in,

         COALESCE(SUM(im.quantity) FILTER (
           WHERE im.movement_type = 'adjustment'
             AND im.direction = 'out'
         ), 0) AS adjustment_out

       FROM ingredients i

       LEFT JOIN inventory_movements im
         ON im.ingredient_id = i.id
         AND (im.created_at AT TIME ZONE 'Asia/Manila')::date >= $1::date
         AND (im.created_at AT TIME ZONE 'Asia/Manila')::date < $2::date

       GROUP BY i.id, i.name, i.unit
       ORDER BY i.name ASC`,
      [startDate, endDate]
    );

    // MOVEMENT HISTORY FOR SELECTED PERIOD
    const historyResult = await pool.query(
      `SELECT
         im.id,
         im.ingredient_id,
         i.name AS ingredient_name,
         i.unit,
         im.movement_type,
         im.direction,
         im.quantity,
         im.unit_cost,
         im.reason,
         im.notes,
         im.created_at,
         u.full_name AS recorded_by_name

       FROM inventory_movements im

       JOIN ingredients i ON i.id = im.ingredient_id
       LEFT JOIN users u ON u.id = im.recorded_by

       WHERE (im.created_at AT TIME ZONE 'Asia/Manila')::date >= $1::date
         AND (im.created_at AT TIME ZONE 'Asia/Manila')::date < $2::date

       ORDER BY im.created_at DESC, im.id DESC`,
      [startDate, endDate]
    );

    const lowStock = stockResult.rows.filter(
      item => item.needs_restock
    );

    res.json({
      success: true,
      period,
      startDate,
      endDate,

      stock: {
        total_ingredients: stockResult.rowCount,
        low_stock_count: lowStock.length,
        ingredients: stockResult.rows,
        low_stock_ingredients: lowStock
      },

      summary: summaryResult.rows[0],

      ingredientMovements: ingredientMovementsResult.rows,

      movementHistory: historyResult.rows
    });

  } catch (error) {
    next(error);
  }
});

module.exports = router;
