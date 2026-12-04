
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

// GET SALES REPORT
router.get("/sales", async (req, res, next) => {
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
    // SALES SUMMARY
    // Gross sales are based on served orders.
    // Refunds do not erase the original sale.
    const summaryResult = await pool.query(
      `SELECT
         COUNT(*)::int AS total_orders,

         COUNT(*) FILTER (
           WHERE preparation_status = 'served'
         )::int AS served_orders,

         COUNT(*) FILTER (
           WHERE preparation_status = 'cancelled'
         )::int AS cancelled_orders,

         COUNT(*) FILTER (
           WHERE preparation_status NOT IN ('served', 'cancelled')
         )::int AS unfinished_orders,

         COALESCE(
           SUM(total_amount) FILTER (
             WHERE preparation_status = 'served'
           ), 0
         ) AS gross_sales

       FROM orders
       WHERE (created_at AT TIME ZONE 'Asia/Manila')::date >= $1::date
         AND (created_at AT TIME ZONE 'Asia/Manila')::date < $2::date`,
      [startDate, endDate]
    );

    // PAYMENTS COLLECTED AND REFUNDS
    // Only completed payments count.
    // Voided payments are excluded.
    // Refunds are deducted from completed payments.
    // Payments count even if the order is not yet served.
    const paymentsResult = await pool.query(
      `SELECT
         COALESCE(SUM(p.amount), 0) AS total_payments,

         COALESCE(
           SUM(COALESCE(r.refunded_total, 0)), 0
         ) AS refunds_issued,

         COALESCE(
           SUM(p.amount - COALESCE(r.refunded_total, 0)), 0
         ) AS payments_collected

       FROM payments p

       JOIN orders o
         ON o.id = p.order_id

       LEFT JOIN (
         SELECT
           payment_id,
           SUM(amount) AS refunded_total
         FROM payment_refunds
         GROUP BY payment_id
       ) r ON r.payment_id = p.id

       WHERE p.payment_status = 'completed'
         AND (o.created_at AT TIME ZONE 'Asia/Manila')::date >= $1::date
         AND (o.created_at AT TIME ZONE 'Asia/Manila')::date < $2::date`,
      [startDate, endDate]
    );

    // SALES BREAKDOWN BY ORDER SOURCE
    // Separates Dine-in, Takeout, and Grab.
    const sourceResult = await pool.query(
      `SELECT
         order_source,

         COUNT(*)::int AS total_orders,

         COUNT(*) FILTER (
           WHERE preparation_status = 'served'
         )::int AS served_orders,

         COALESCE(
           SUM(total_amount) FILTER (
             WHERE preparation_status = 'served'
           ), 0
         ) AS gross_sales

       FROM orders
       WHERE (created_at AT TIME ZONE 'Asia/Manila')::date >= $1::date
         AND (created_at AT TIME ZONE 'Asia/Manila')::date < $2::date
       GROUP BY order_source
       ORDER BY order_source`,
      [startDate, endDate]
    );

    // DAILY SALES BREAKDOWN
    const dailyResult = await pool.query(
      `SELECT
         (created_at AT TIME ZONE 'Asia/Manila')::date AS sales_date,

         COUNT(*) FILTER (
           WHERE preparation_status = 'served'
         )::int AS served_orders,

         COALESCE(
           SUM(total_amount) FILTER (
             WHERE preparation_status = 'served'
           ), 0
         ) AS gross_sales,

         COUNT(*) FILTER (
           WHERE preparation_status = 'cancelled'
         )::int AS cancelled_orders

       FROM orders
       WHERE (created_at AT TIME ZONE 'Asia/Manila')::date >= $1::date
         AND (created_at AT TIME ZONE 'Asia/Manila')::date < $2::date
       GROUP BY sales_date
       ORDER BY sales_date`,
      [startDate, endDate]
    );

    // PRODUCT SALES, INCLUDING ZERO-SALE PRODUCTS
    const productsResult = await pool.query(
      `SELECT
         mi.id AS menu_item_id,
         mi.name AS product_name,
         mi.is_available,
         COALESCE(s.quantity_sold, 0)::int AS quantity_sold,
         COALESCE(s.product_revenue, 0) AS product_revenue

       FROM menu_items mi

       LEFT JOIN (
         SELECT
           oi.menu_item_id,
           SUM(oi.quantity)::int AS quantity_sold,
           SUM(oi.subtotal) AS product_revenue

         FROM order_items oi

         JOIN orders o
           ON o.id = oi.order_id

         WHERE o.preparation_status = 'served'
           AND (o.created_at AT TIME ZONE 'Asia/Manila')::date >= $1::date
           AND (o.created_at AT TIME ZONE 'Asia/Manila')::date < $2::date

         GROUP BY oi.menu_item_id
       ) s ON s.menu_item_id = mi.id

       ORDER BY quantity_sold DESC, mi.name ASC`,
      [startDate, endDate]
    );

    const products = productsResult.rows;

    const bestPerforming = products
      .filter(item => Number(item.quantity_sold) > 0)
      .slice()
      .sort((a, b) =>
        Number(b.quantity_sold) - Number(a.quantity_sold)
      );

    const leastPerforming = products
      .slice()
      .sort((a, b) =>
        Number(a.quantity_sold) - Number(b.quantity_sold)
      );

    res.json({
      success: true,
      period,
      startDate,
      endDate,

      summary: {
        ...summaryResult.rows[0],
        total_payments: paymentsResult.rows[0].total_payments,
        refunds_issued: paymentsResult.rows[0].refunds_issued,
        payments_collected: paymentsResult.rows[0].payments_collected
      },

      sourceBreakdown: sourceResult.rows,
      dailyBreakdown: dailyResult.rows,
      products,
      bestPerforming,
      leastPerforming
    });

  } catch (error) {
    next(error);
  }
});

module.exports = router;
