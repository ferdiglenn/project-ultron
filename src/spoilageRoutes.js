
const express = require("express");
const crypto = require("crypto");
const { pool } = require("./db");
const { requireAuth } = require("./auth");

const router = express.Router();

async function audit(client, userId, action, description) {
  await client.query(
    `INSERT INTO audit_logs (user_id, action, description)
     VALUES ($1, $2, $3)`,
    [userId, action, description]
  );
}

async function processExpiredBatches(userId) {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const expiredIngredients = await client.query(
      `SELECT DISTINCT ingredient_id
       FROM ingredient_batches
       WHERE expiration_date IS NOT NULL
         AND expiration_date < (NOW() AT TIME ZONE 'Asia/Manila')::date
         AND remaining_quantity > 0
       ORDER BY ingredient_id`
    );

    const ingredientIds = expiredIngredients.rows.map(
      row => String(row.ingredient_id)
    );

    if (!ingredientIds.length) {
      await client.query("COMMIT");

      return {
        success: true,
        message: "No expired ingredient batches need processing.",
        processed_batches: 0,
        spoiled_quantity: "0.000"
      };
    }

    const ingredientsResult = await client.query(
      `SELECT id, name, unit, current_stock
       FROM ingredients
       WHERE id = ANY($1::bigint[])
       ORDER BY id
       FOR UPDATE`,
      [ingredientIds]
    );

    const ingredientMap = new Map(
      ingredientsResult.rows.map(item => [String(item.id), item])
    );

    const batchesResult = await client.query(
      `SELECT id, ingredient_id, remaining_quantity
       FROM ingredient_batches
       WHERE ingredient_id = ANY($1::bigint[])
         AND expiration_date IS NOT NULL
         AND expiration_date < (NOW() AT TIME ZONE 'Asia/Manila')::date
         AND remaining_quantity > 0
       ORDER BY ingredient_id, received_at, id
       FOR UPDATE`,
      [ingredientIds]
    );

    let processedBatches = 0;
    let totalSpoiled = 0;
    const processedItems = [];

    for (const batch of batchesResult.rows) {
      const ingredient = ingredientMap.get(
        String(batch.ingredient_id)
      );

      const quantity = Number(batch.remaining_quantity);

      if (!ingredient || quantity <= 0) continue;

      if (Number(ingredient.current_stock) < quantity) {
        throw new Error(
          `Inventory mismatch for ${ingredient.name}.`
        );
      }

      const batchUpdate = await client.query(
        `UPDATE ingredient_batches
         SET remaining_quantity = 0
         WHERE id = $1
           AND remaining_quantity = $2
         RETURNING id`,
        [batch.id, batch.remaining_quantity]
      );

      if (!batchUpdate.rowCount) {
        throw new Error(`Could not safely process batch ${batch.id}.`);
      }

      const stockUpdate = await client.query(
        `UPDATE ingredients
         SET current_stock = current_stock - $1
         WHERE id = $2
           AND current_stock >= $1
         RETURNING current_stock`,
        [quantity, batch.ingredient_id]
      );

      if (!stockUpdate.rowCount) {
        throw new Error(`Stock deduction failed for ${ingredient.name}.`);
      }

      await client.query(
        `INSERT INTO inventory_movements (
           ingredient_id,
           recorded_by,
           movement_type,
           direction,
           quantity,
           batch_id,
           reason,
           notes
         )
         VALUES ($1, $2, 'spoilage', 'out', $3, $4, $5, $6)`,
        [
          batch.ingredient_id,
          userId,
          quantity,
          batch.id,
          "Automatic expiration spoilage",
          `Automatically spoiled expired batch ${batch.id}.`
        ]
      );

      await audit(
        client,
        userId,
        "AUTOMATIC_BATCH_SPOILAGE",
        `Automatically spoiled ${quantity} ${ingredient.unit} of ${ingredient.name} from expired batch ${batch.id}.`
      );

      processedBatches++;
      totalSpoiled += quantity;

      processedItems.push({
        batch_id: String(batch.id),
        ingredient: ingredient.name,
        quantity: quantity.toFixed(3),
        unit: ingredient.unit
      });
    }

    await client.query("COMMIT");

    return {
      success: true,
      message: "Expired ingredient batches processed successfully.",
      processed_batches: processedBatches,
      spoiled_quantity: totalSpoiled.toFixed(3),
      items: processedItems
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// SCHEDULED JOB ENDPOINT — protected by a separate secret
router.post("/cron", async (req, res, next) => {
  try {
    const expectedSecret = process.env.SPOILAGE_CRON_SECRET;
    const suppliedSecret = req.get("x-cron-secret") || "";
    const systemUserId = process.env.SPOILAGE_CRON_USER_ID;

    if (!expectedSecret || !systemUserId) {
      return res.status(503).json({
        success: false,
        message: "Scheduled spoilage processing is not configured."
      });
    }

    const expected = Buffer.from(expectedSecret);
    const supplied = Buffer.from(suppliedSecret);

    if (
      expected.length !== supplied.length ||
      !crypto.timingSafeEqual(expected, supplied)
    ) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized scheduled request."
      });
    }

    const result = await processExpiredBatches(systemUserId);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// All remaining endpoints require normal authentication.
router.use(requireAuth);

// GET SPOILAGE STATUS
router.get("/", async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT
         COUNT(*) FILTER (
           WHERE expiration_date < (NOW() AT TIME ZONE 'Asia/Manila')::date
             AND remaining_quantity > 0
         )::int AS expired_batches,
         COALESCE(SUM(remaining_quantity) FILTER (
           WHERE expiration_date < (NOW() AT TIME ZONE 'Asia/Manila')::date
             AND remaining_quantity > 0
         ), 0)::numeric(12,3) AS expired_quantity,
         COUNT(*) FILTER (
           WHERE expiration_date >= (NOW() AT TIME ZONE 'Asia/Manila')::date
             AND expiration_date <=
                 (NOW() AT TIME ZONE 'Asia/Manila')::date + 7
             AND remaining_quantity > 0
         )::int AS expiring_soon_batches
       FROM ingredient_batches
       WHERE expiration_date IS NOT NULL`
    );

    res.json({
      success: true,
      spoilage: result.rows[0]
    });
  } catch (error) {
    next(error);
  }
});

// MANUAL PROCESSING — owner/employee login required
router.post("/process", async (req, res, next) => {
  try {
    const result = await processExpiredBatches(req.user.id);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

module.exports = router;
