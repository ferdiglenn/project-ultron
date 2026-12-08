
const express = require("express");
const crypto = require("crypto");
const { z } = require("zod");
const { pool } = require("./db");
const { requireAuth } = require("./auth");

const router = express.Router();

router.use(requireAuth);

const RICE_KG_PER_CUP = 0.200;

function generateOrderNumber() {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const suffix = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `UL-${date}-${suffix}`;
}

function toCentavos(value) {
  const [whole, decimal = ""] = String(value).split(".");
  return Number(whole) * 100 + Number((decimal + "00").slice(0, 2));
}

const orderSchema = z.object({
  orderType: z.enum(["regular", "bulk"]),
  orderSource: z.enum(["dine_in", "takeout", "grab"]),
  grabOrderNumber: z.string().trim().min(1).max(100).optional(),
  orderNotes: z.string().trim().max(1000).optional(),
  items: z.array(
    z.object({
      menuItemId: z.union([
        z.string().regex(/^[1-9]\d*$/),
        z.number().int().positive()
      ]),
      quantity: z.number().int().positive().max(9999),
      modifications: z.string().trim().max(500).optional()
    })
  ).min(1).max(50)
}).refine(
  data => data.orderSource !== "grab" || Boolean(data.grabOrderNumber),
  { message: "A Grab order number is required for Grab orders." }
).refine(
  data => data.orderSource === "grab" || !data.grabOrderNumber,
  { message: "Only Grab orders can have a Grab order number." }
).refine(data => {
  const ids = data.items.map(item => String(item.menuItemId));
  return new Set(ids).size === ids.length;
}, {
  message: "Each menu item should appear only once. Combine its quantities instead."
});

async function audit(client, userId, action, description) {
  await client.query(
    `INSERT INTO audit_logs (user_id, action, description)
     VALUES ($1, $2, $3)`,
    [userId, action, description]
  );
}

// AUTOMATIC RECIPE-BASED INVENTORY CONSUMPTION
async function consumeOrderIngredients(client, order, userId) {
  const orderItemsResult = await client.query(
    `SELECT id, menu_item_id, item_name, quantity
     FROM order_items
     WHERE order_id = $1
     ORDER BY id`,
    [order.id]
  );

  const orderItems = orderItemsResult.rows;

  if (!orderItems.length) {
    throw new Error("This order has no items to process.");
  }

  const menuItemIds = [
    ...new Set(orderItems.map(item => String(item.menu_item_id)))
  ];

  if (menuItemIds.some(id => id === "null" || id === "undefined")) {
    throw new Error("An order item is missing its menu item reference.");
  }

  const menuResult = await client.query(
    `SELECT id
     FROM menu_items
     WHERE id = ANY($1::bigint[])
     ORDER BY id
     FOR UPDATE`,
    [menuItemIds]
  );

  if (menuResult.rowCount !== menuItemIds.length) {
    throw new Error("One or more menu items could not be found.");
  }

  const recipesResult = await client.query(
    `SELECT id, menu_item_id
     FROM recipes
     WHERE menu_item_id = ANY($1::bigint[])
       AND is_active = TRUE
     ORDER BY menu_item_id, id
     FOR UPDATE`,
    [menuItemIds]
  );

  const recipeMap = new Map();

  for (const recipe of recipesResult.rows) {
    const key = String(recipe.menu_item_id);

    if (recipeMap.has(key)) {
      throw new Error(
        "A menu item has multiple active recipes. Please correct its recipe first."
      );
    }

    recipeMap.set(key, recipe);
  }

  for (const item of orderItems) {
    if (!recipeMap.has(String(item.menu_item_id))) {
      throw new Error(
        `No active recipe exists for ${item.item_name}. Create its recipe before serving this order.`
      );
    }
  }

  // READ RECIPE LINES AND CONVERT RECIPE UNITS TO INVENTORY UNITS
  const recipeLinesResult = await client.query(
    `SELECT
       ri.ingredient_id,
       i.name AS ingredient_name,
       i.unit AS inventory_unit,
       ri.quantity,
       ri.quantity_unit,
       oi.quantity AS order_quantity
     FROM order_items oi
     JOIN recipes r
       ON r.menu_item_id = oi.menu_item_id
       AND r.is_active = TRUE
     JOIN recipe_ingredients ri
       ON ri.recipe_id = r.id
     JOIN ingredients i
       ON i.id = ri.ingredient_id
     WHERE oi.order_id = $1
     ORDER BY ri.ingredient_id`,
    [order.id]
  );

  if (!recipeLinesResult.rowCount) {
    throw new Error("No recipe ingredients were found for this order.");
  }

  // AGGREGATE REQUIREMENTS AFTER UNIT CONVERSION
  const requirementMap = new Map();

  for (const line of recipeLinesResult.rows) {
    const ingredientId = String(line.ingredient_id);
    const ingredientName = line.ingredient_name;
    const ingredientUnit = String(line.inventory_unit).trim();
    const recipeUnit = String(line.quantity_unit).trim();

    const quantity = Number(line.quantity);
    const orderQuantity = Number(line.order_quantity);

    if (
      !Number.isFinite(quantity) ||
      !Number.isFinite(orderQuantity) ||
      quantity <= 0 ||
      orderQuantity <= 0
    ) {
      throw new Error(
        `Invalid recipe measurement for ${ingredientName}.`
      );
    }

    let quantityInInventoryUnit;

    const isRice = ingredientName.trim().toLowerCase() === "rice";

    if (isRice) {
      if (ingredientUnit.toLowerCase() !== "kg") {
        throw new Error(
          "Rice inventory must use kg before cup-based recipes can be served."
        );
      }

      if (recipeUnit.toLowerCase() === "cup") {
        quantityInInventoryUnit = quantity * RICE_KG_PER_CUP;
      } else if (recipeUnit.toLowerCase() === "kg") {
        quantityInInventoryUnit = quantity;
      } else {
        throw new Error(
          `Invalid recipe measurement for Rice. Use kg or cup.`
        );
      }
    } else {
      if (recipeUnit !== ingredientUnit) {
        throw new Error(
          `Invalid recipe measurement for ${ingredientName}. Its recipe unit must match its inventory unit (${ingredientUnit}).`
        );
      }

      quantityInInventoryUnit = quantity;
    }

    const totalRequired = quantityInInventoryUnit * orderQuantity;

    const existing = requirementMap.get(ingredientId);

    if (existing) {
      existing.requiredQuantity += totalRequired;
    } else {
      requirementMap.set(ingredientId, {
        ingredient_id: line.ingredient_id,
        ingredient_name: ingredientName,
        unit: ingredientUnit,
        requiredQuantity: totalRequired
      });
    }
  }

  const requirements = [...requirementMap.values()].map(item => ({
    ...item,
    required_quantity: Number(item.requiredQuantity.toFixed(3))
  }));

  if (requirements.some(item =>
    !Number.isFinite(item.required_quantity) ||
    item.required_quantity <= 0
  )) {
    throw new Error("Invalid calculated ingredient requirements.");
  }

  const ingredientIds = requirements.map(
    item => String(item.ingredient_id)
  );

  // LOCK INGREDIENTS IN CONSISTENT ORDER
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

  // PROCESS EXPIRED BATCHES BEFORE CONSUMING INGREDIENTS
  const expiredBatchesResult = await client.query(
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

  for (const batch of expiredBatchesResult.rows) {
    const expiredQuantity = Number(batch.remaining_quantity);
    const ingredient = ingredientMap.get(String(batch.ingredient_id));

    if (!ingredient || expiredQuantity <= 0) continue;

    if (Number(ingredient.current_stock) < expiredQuantity) {
      throw new Error(
        `Inventory mismatch detected for ${ingredient.name}. Please review its stock records before serving this order.`
      );
    }

    await client.query(
      `UPDATE ingredient_batches
       SET remaining_quantity = 0
       WHERE id = $1`,
      [batch.id]
    );

    const stockResult = await client.query(
      `UPDATE ingredients
       SET current_stock = current_stock - $1
       WHERE id = $2
         AND current_stock >= $1
       RETURNING current_stock`,
      [expiredQuantity, batch.ingredient_id]
    );

    if (!stockResult.rowCount) {
      throw new Error(
        `Automatic spoilage deduction failed for ${ingredient.name}.`
      );
    }

    ingredient.current_stock = stockResult.rows[0].current_stock;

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
        expiredQuantity,
        batch.id,
        "Automatic expiration spoilage",
        "Remaining quantity automatically removed because its batch expired."
      ]
    );

    await audit(
      client,
      userId,
      "AUTOMATIC_BATCH_SPOILAGE",
      `Automatically spoiled ${expiredQuantity} ${ingredient.unit} of ${ingredient.name} from expired batch ${batch.id}.`
    );
  }

  // CHECK AVAILABLE STOCK AFTER EXPIRED BATCHES ARE REMOVED
  for (const requirement of requirements) {
    const ingredient = ingredientMap.get(
      String(requirement.ingredient_id)
    );

    if (!ingredient) {
      throw new Error(
        `Ingredient ${requirement.ingredient_name} could not be found.`
      );
    }

    if (
      Number(ingredient.current_stock) <
      Number(requirement.required_quantity)
    ) {
      throw new Error(
        `Insufficient ${ingredient.name}. Available: ${ingredient.current_stock} ${ingredient.unit}; required: ${requirement.required_quantity} ${ingredient.unit}.`
      );
    }
  }

  // FIFO BATCH CONSUMPTION
  for (const requirement of requirements) {
    const ingredient = ingredientMap.get(
      String(requirement.ingredient_id)
    );

    const batchesResult = await client.query(
      `SELECT id, remaining_quantity
       FROM ingredient_batches
       WHERE ingredient_id = $1
         AND remaining_quantity > 0
         AND (
           expiration_date IS NULL
           OR expiration_date >= (NOW() AT TIME ZONE 'Asia/Manila')::date
         )
       ORDER BY received_at ASC, id ASC
       FOR UPDATE`,
      [requirement.ingredient_id]
    );

    let remainingToConsume = requirement.required_quantity;

    for (const batch of batchesResult.rows) {
      if (remainingToConsume <= 0) break;

      const available = Number(batch.remaining_quantity);
      const deduction = Math.min(available, remainingToConsume);

      await client.query(
        `UPDATE ingredient_batches
         SET remaining_quantity = remaining_quantity - $1
         WHERE id = $2`,
        [deduction, batch.id]
      );

      await client.query(
        `INSERT INTO inventory_movements (
           ingredient_id,
           recorded_by,
           movement_type,
           direction,
           quantity,
           batch_id,
           reference_type,
           reference_id,
           reason,
           notes
         )
         VALUES ($1, $2, 'sale_usage', 'out', $3, $4, 'order', $5, $6, $7)`,
        [
          requirement.ingredient_id,
          userId,
          deduction,
          batch.id,
          order.id,
          `Automatic ingredient consumption for order ${order.order_number}`,
          "Deducted from the oldest available ingredient batch."
        ]
      );

      remainingToConsume = Number(
        (remainingToConsume - deduction).toFixed(3)
      );
    }

    // REMAINING QUANTITY MAY BELONG TO LEGACY UNTRACKED STOCK
    if (remainingToConsume > 0) {
      await client.query(
        `INSERT INTO inventory_movements (
           ingredient_id,
           recorded_by,
           movement_type,
           direction,
           quantity,
           reference_type,
           reference_id,
           reason,
           notes
         )
         VALUES ($1, $2, 'sale_usage', 'out', $3, 'order', $4, $5, $6)`,
        [
          requirement.ingredient_id,
          userId,
          remainingToConsume,
          order.id,
          `Automatic ingredient consumption for order ${order.order_number}`,
          "Deducted from legacy stock without batch tracking."
        ]
      );
    }

    const stockResult = await client.query(
      `UPDATE ingredients
       SET current_stock = current_stock - $1
       WHERE id = $2
         AND current_stock >= $1
       RETURNING current_stock`,
      [
        requirement.required_quantity,
        requirement.ingredient_id
      ]
    );

    if (!stockResult.rowCount) {
      throw new Error(
        `Stock deduction failed for ${ingredient.name}.`
      );
    }
  }

  await audit(
    client,
    userId,
    "ORDER_INVENTORY_CONSUMED",
    `Automatically deducted recipe ingredients using FIFO batches for order ${order.order_number}`
  );
}

// GET ALL ORDERS
router.get("/", async (req, res, next) => {
  try {
    const result = await pool.query(`
      SELECT
        o.id,
        o.order_number,
        o.order_type,
        o.order_source,
        o.grab_order_number,
        o.preparation_status,
        o.payment_status,
        o.total_amount,
        o.order_notes,
        o.created_at,
        COUNT(oi.id)::int AS item_count,
        COALESCE(SUM(oi.quantity), 0)::int AS total_quantity
      FROM orders o
      LEFT JOIN order_items oi ON oi.order_id = o.id
      GROUP BY o.id
      ORDER BY o.created_at DESC, o.id DESC
    `);

    res.json({
      success: true,
      orders: result.rows
    });
  } catch (error) {
    next(error);
  }
});

// GET ONE ORDER WITH ITS ITEMS
router.get("/:id", async (req, res, next) => {
  if (!/^[1-9]\d*$/.test(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid order ID."
    });
  }

  try {
    const orderResult = await pool.query(
      `SELECT *
       FROM orders
       WHERE id = $1`,
      [req.params.id]
    );

    if (!orderResult.rowCount) {
      return res.status(404).json({
        success: false,
        message: "Order not found."
      });
    }

    const itemsResult = await pool.query(
      `SELECT
         id,
         menu_item_id,
         item_name,
         quantity,
         unit_price,
         subtotal,
         modifications
       FROM order_items
       WHERE order_id = $1
       ORDER BY id`,
      [req.params.id]
    );

    res.json({
      success: true,
      order: {
        ...orderResult.rows[0],
        items: itemsResult.rows
      }
    });
  } catch (error) {
    next(error);
  }
});

// CREATE ORDER
router.post("/", async (req, res, next) => {
  const validation = orderSchema.safeParse(req.body);

  if (!validation.success) {
    return res.status(400).json({
      success: false,
      message: "Please provide valid order information."
    });
  }

  const data = validation.data;
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const ids = data.items.map(item => String(item.menuItemId));

    const menuResult = await client.query(
      `SELECT id, name, price, is_available
       FROM menu_items
       WHERE id = ANY($1::bigint[])
       ORDER BY id
       FOR UPDATE`,
      [ids]
    );

    if (menuResult.rowCount !== ids.length) {
      await client.query("ROLLBACK");

      return res.status(400).json({
        success: false,
        message: "One or more selected menu items do not exist."
      });
    }

    const menuMap = new Map(
      menuResult.rows.map(item => [String(item.id), item])
    );

    for (const item of data.items) {
      const menuItem = menuMap.get(String(item.menuItemId));

      if (!menuItem.is_available) {
        await client.query("ROLLBACK");

        return res.status(409).json({
          success: false,
          message: `${menuItem.name} is currently unavailable.`
        });
      }
    }

    let totalCentavos = 0;

    const orderLines = data.items.map(item => {
      const menuItem = menuMap.get(String(item.menuItemId));
      const unitPrice = toCentavos(menuItem.price);
      const subtotal = unitPrice * item.quantity;

      totalCentavos += subtotal;

      return {
        menuItemId: menuItem.id,
        itemName: menuItem.name,
        quantity: item.quantity,
        unitPrice: (unitPrice / 100).toFixed(2),
        subtotal: (subtotal / 100).toFixed(2),
        modifications: item.modifications || null
      };
    });

    const totalAmount = (totalCentavos / 100).toFixed(2);
    const orderNumber = generateOrderNumber();

    const orderResult = await client.query(
      `INSERT INTO orders (
         order_number,
         created_by,
         order_type,
         order_source,
         grab_order_number,
         total_amount,
         order_notes
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [
        orderNumber,
        req.user.id,
        data.orderType,
        data.orderSource,
        data.grabOrderNumber || null,
        totalAmount,
        data.orderNotes || null
      ]
    );

    const order = orderResult.rows[0];

    for (const item of orderLines) {
      await client.query(
        `INSERT INTO order_items (
           order_id,
           menu_item_id,
           item_name,
           quantity,
           unit_price,
           subtotal,
           modifications
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          order.id,
          item.menuItemId,
          item.itemName,
          item.quantity,
          item.unitPrice,
          item.subtotal,
          item.modifications
        ]
      );
    }

    await audit(
      client,
      req.user.id,
      "ORDER_CREATED",
      `Created ${data.orderSource} order ${order.order_number} with total amount PHP ${totalAmount}`
    );

    await client.query("COMMIT");

    res.status(201).json({
      success: true,
      message: "Order created successfully.",
      order: {
        ...order,
        items: orderLines
      }
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});

    if (error.code === "23505") {
      return res.status(409).json({
        success: false,
        message: "This order number already exists. Please try again."
      });
    }

    next(error);
  } finally {
    client.release();
  }
});

// UPDATE PREPARATION STATUS
router.patch("/:id/status", async (req, res, next) => {
  if (!/^[1-9]\d*$/.test(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid order ID."
    });
  }

  const statusSchema = z.object({
    status: z.enum(["pending", "preparing", "served", "cancelled"]),
    cancellationReason: z.string().trim().min(1).max(500).optional()
  });

  const validation = statusSchema.safeParse(req.body);

  if (!validation.success) {
    return res.status(400).json({
      success: false,
      message: "Please provide a valid preparation status."
    });
  }

  const { status, cancellationReason } = validation.data;

  if (status === "cancelled" && !cancellationReason) {
    return res.status(400).json({
      success: false,
      message: "A cancellation reason is required."
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const existing = await client.query(
      `SELECT id, order_number, preparation_status, payment_status
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [req.params.id]
    );

    if (!existing.rowCount) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        success: false,
        message: "Order not found."
      });
    }

    const order = existing.rows[0];

    if (
      order.preparation_status === "served" ||
      order.preparation_status === "cancelled"
    ) {
      await client.query("ROLLBACK");

      return res.status(409).json({
        success: false,
        message: "This order has already reached a final preparation status."
      });
    }

    if (status === "cancelled" && order.payment_status === "paid") {
      await client.query("ROLLBACK");

      return res.status(409).json({
        success: false,
        message: "A paid order cannot be cancelled through this function. It requires a separate payment void/refund process."
      });
    }

    if (status === "served") {
      await consumeOrderIngredients(client, order, req.user.id);
    }

    const updated = await client.query(
      `UPDATE orders
       SET preparation_status = $1::varchar(20),
           cancellation_reason = $2,
           served_at = CASE
             WHEN $1::varchar(20) = 'served' THEN NOW()
             ELSE served_at
           END
       WHERE id = $3
       RETURNING *`,
      [
        status,
        status === "cancelled" ? cancellationReason : null,
        req.params.id
      ]
    );

    await audit(
      client,
      req.user.id,
      status === "cancelled" ? "ORDER_CANCELLED" : "ORDER_STATUS_UPDATED",
      `Order ${order.order_number} status changed to ${status}`
    );

    await client.query("COMMIT");

    res.json({
      success: true,
      message: status === "served"
        ? "Order served and recipe ingredients deducted successfully."
        : `Order status updated to ${status}.`,
      order: updated.rows[0]
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});

    if (
      error.message &&
      (
        error.message.startsWith("No active recipe") ||
        error.message.startsWith("An order item") ||
        error.message.startsWith("A menu item") ||
        error.message.startsWith("Insufficient") ||
        error.message.startsWith("Ingredient") ||
        error.message.startsWith("This order") ||
        error.message.startsWith("No recipe") ||
        error.message.startsWith("Stock deduction") ||
        error.message.startsWith("Automatic spoilage") ||
        error.message.startsWith("Inventory mismatch") ||
        error.message.startsWith("Invalid recipe measurement") ||
        error.message.startsWith("Rice inventory")
      )
    ) {
      return res.status(409).json({
        success: false,
        message: error.message
      });
    }

    next(error);
  } finally {
    client.release();
  }
});

module.exports = router;
