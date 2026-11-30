
const express = require("express");
const { z } = require("zod");
const { pool, query } = require("./db");
const { requireAuth } = require("./auth");

const router = express.Router();

router.use(requireAuth);

// VALIDATION
const quantitySchema = z.union([
  z.number().finite().positive().max(999999999),
  z.string()
    .trim()
    .regex(/^\d+(\.\d{1,3})?$/)
    .transform(Number)
    .pipe(z.number().positive().max(999999999))
]);

const unitCostSchema = z.union([
  z.number().finite().min(0).max(999999999),
  z.string()
    .trim()
    .regex(/^\d+(\.\d{1,2})?$/)
    .transform(Number)
]);

const expirationDateSchema = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const [year, month, day] = value.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));

    return (
      date.getUTCFullYear() === year &&
      date.getUTCMonth() === month - 1 &&
      date.getUTCDate() === day
    );
  });

const movementSchema = z.object({
  ingredientId: z.union([
    z.number().int().positive(),
    z.string().regex(/^[1-9]\d*$/)
  ]),

  movementType: z.enum([
    "opening_stock",
    "purchase",
    "sale_usage",
    "spoilage",
    "adjustment"
  ]),

  quantity: quantitySchema,
  direction: z.enum(["in", "out"]).optional(),
  unitCost: unitCostSchema.optional(),
  expirationDate: expirationDateSchema.optional(),
  reason: z.string().trim().max(500).optional(),
  notes: z.string().trim().max(1000).optional()
});

// GET INVENTORY SUMMARY
router.get("/", async (req, res, next) => {
  try {
    const result = await query(
      `SELECT
         id,
         name,
         unit,
         current_stock,
         minimum_stock,
         (current_stock <= minimum_stock) AS needs_restock
       FROM ingredients
       ORDER BY name ASC`
    );

    res.json({
      success: true,
      inventory: result.rows
    });
  } catch (error) {
    next(error);
  }
});

// GET INVENTORY MOVEMENT HISTORY
router.get("/movements", async (req, res, next) => {
  try {
    const result = await query(
      `SELECT
         im.id,
         im.ingredient_id,
         i.name AS ingredient_name,
         i.unit,
         im.movement_type,
         im.direction,
         im.quantity,
         im.unit_cost,
         im.reference_type,
         im.reference_id,
         im.batch_id,
         im.reason,
         im.notes,
         im.created_at,
         u.full_name AS recorded_by_name
       FROM inventory_movements im
       JOIN ingredients i ON i.id = im.ingredient_id
       LEFT JOIN users u ON u.id = im.recorded_by
       ORDER BY im.created_at DESC, im.id DESC`
    );

    res.json({
      success: true,
      movements: result.rows
    });
  } catch (error) {
    next(error);
  }
});

// GET INGREDIENT BATCHES
router.get("/batches", async (req, res, next) => {
  try {
    const result = await query(
      `SELECT
         b.id,
         b.ingredient_id,
         i.name AS ingredient_name,
         i.unit,
         b.received_quantity,
         b.remaining_quantity,
         b.unit_cost,
         b.received_at,
         b.expiration_date,
         b.recorded_by,
         u.full_name AS recorded_by_name,
         CASE
           WHEN b.expiration_date IS NOT NULL
             AND b.expiration_date < CURRENT_DATE
             AND b.remaining_quantity > 0
           THEN TRUE
           ELSE FALSE
         END AS is_expired
       FROM ingredient_batches b
       JOIN ingredients i ON i.id = b.ingredient_id
       LEFT JOIN users u ON u.id = b.recorded_by
       ORDER BY b.received_at DESC, b.id DESC`
    );

    res.json({
      success: true,
      batches: result.rows
    });
  } catch (error) {
    next(error);
  }
});

// RECORD INVENTORY MOVEMENT
router.post("/movements", async (req, res, next) => {
  const validation = movementSchema.safeParse(req.body);

  if (!validation.success) {
    return res.status(400).json({
      success: false,
      message: "Please provide valid inventory movement information."
    });
  }

  const data = validation.data;
  const isOwner = req.user.role === "owner";

  if (
    ["opening_stock", "adjustment"].includes(data.movementType) &&
    !isOwner
  ) {
    return res.status(403).json({
      success: false,
      message: "Only the owner can record opening stock or make stock adjustments."
    });
  }

  if (
    data.expirationDate &&
    data.movementType !== "purchase"
  ) {
    return res.status(400).json({
      success: false,
      message: "Expiration dates can only be assigned to purchases."
    });
  }

  let direction;

  if (
    data.movementType === "opening_stock" ||
    data.movementType === "purchase"
  ) {
    direction = "in";
  } else if (
    data.movementType === "sale_usage" ||
    data.movementType === "spoilage"
  ) {
    direction = "out";
  } else {
    direction = data.direction;
  }

  if (!direction) {
    return res.status(400).json({
      success: false,
      message: "Please specify the direction of the adjustment."
    });
  }

  if (
    data.movementType === "purchase" &&
    data.unitCost === undefined
  ) {
    return res.status(400).json({
      success: false,
      message: "Please provide the purchase unit cost."
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    // Lock ingredient to prevent concurrent stock changes.
    const ingredientResult = await client.query(
      `SELECT id, name, unit, current_stock
       FROM ingredients
       WHERE id = $1
       FOR UPDATE`,
      [data.ingredientId]
    );

    if (ingredientResult.rowCount === 0) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        success: false,
        message: "Ingredient not found."
      });
    }

    const ingredient = ingredientResult.rows[0];

    // Opening stock must be the first recorded movement.
    if (data.movementType === "opening_stock") {
      const previousMovement = await client.query(
        `SELECT id
         FROM inventory_movements
         WHERE ingredient_id = $1
         LIMIT 1`,
        [data.ingredientId]
      );

      if (
        previousMovement.rowCount > 0 ||
        Number(ingredient.current_stock) !== 0
      ) {
        await client.query("ROLLBACK");

        return res.status(409).json({
          success: false,
          message: "Opening stock can only be recorded once, before other stock movements."
        });
      }
    }

    // Prevent inventory from becoming negative.
    if (
      direction === "out" &&
      Number(ingredient.current_stock) < Number(data.quantity)
    ) {
      await client.query("ROLLBACK");

      return res.status(409).json({
        success: false,
        message: "Insufficient stock for this movement.",
        currentStock: ingredient.current_stock,
        requestedQuantity: data.quantity
      });
    }

    // For outgoing movements, reduce tracked batches FIFO.
    // Any remaining quantity is treated as older, untracked stock.
    if (direction === "out") {
      const batchesResult = await client.query(
        `SELECT id, remaining_quantity
         FROM ingredient_batches
         WHERE ingredient_id = $1
           AND remaining_quantity > 0
         ORDER BY received_at ASC, id ASC
         FOR UPDATE`,
        [data.ingredientId]
      );

      let remainingToDeduct = Number(data.quantity);

      for (const batch of batchesResult.rows) {
        if (remainingToDeduct <= 0) break;

        const available = Number(batch.remaining_quantity);
        const deduction = Math.min(available, remainingToDeduct);

        await client.query(
          `UPDATE ingredient_batches
           SET remaining_quantity = remaining_quantity - $1
           WHERE id = $2`,
          [deduction, batch.id]
        );

        remainingToDeduct = Number(
          (remainingToDeduct - deduction).toFixed(3)
        );
      }
    }

    // Update aggregate ingredient stock.
    const stockResult = await client.query(
      direction === "in"
        ? `UPDATE ingredients
           SET current_stock = current_stock + $1
           WHERE id = $2
           RETURNING current_stock`
        : `UPDATE ingredients
           SET current_stock = current_stock - $1
           WHERE id = $2
             AND current_stock >= $1
           RETURNING current_stock`,
      [data.quantity, data.ingredientId]
    );

    if (stockResult.rowCount === 0) {
      throw new Error("Stock update failed. Please try again.");
    }

    // Create a batch for new purchases and opening stock.
    let batchId = null;

    if (
      data.movementType === "purchase" ||
      data.movementType === "opening_stock"
    ) {
      const batchResult = await client.query(
        `INSERT INTO ingredient_batches (
           ingredient_id,
           received_quantity,
           remaining_quantity,
           unit_cost,
           expiration_date,
           recorded_by
         )
         VALUES ($1, $2, $2, $3, $4, $5)
         RETURNING id`,
        [
          data.ingredientId,
          data.quantity,
          data.movementType === "purchase"
            ? data.unitCost ?? null
            : null,
          data.expirationDate || null,
          req.user.id
        ]
      );

      batchId = batchResult.rows[0].id;
    }

    // Record inventory movement.
    const movementResult = await client.query(
      `INSERT INTO inventory_movements (
         ingredient_id,
         recorded_by,
         movement_type,
         direction,
         quantity,
         unit_cost,
         batch_id,
         reason,
         notes
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING *`,
      [
        data.ingredientId,
        req.user.id,
        data.movementType,
        direction,
        data.quantity,
        data.movementType === "purchase"
          ? data.unitCost ?? null
          : null,
        batchId,
        data.reason || null,
        data.notes || null
      ]
    );

    // Record action in audit log.
    await client.query(
      `INSERT INTO audit_logs (
         user_id,
         action,
         description
       )
       VALUES ($1, $2, $3)`,
      [
        req.user.id,
        "INVENTORY_MOVEMENT_RECORDED",
        `${data.movementType}: ${data.quantity} ${ingredient.unit} of ${ingredient.name} (${direction})`
      ]
    );

    await client.query("COMMIT");

    res.status(201).json({
      success: true,
      message: "Inventory movement recorded successfully.",
      movement: movementResult.rows[0],
      batchId,
      newStock: stockResult.rows[0].current_stock
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    next(error);
  } finally {
    client.release();
  }
});

module.exports = router;
