
const express = require("express");
const { z } = require("zod");
const { pool } = require("./db");
const { requireAuth } = require("./auth");

const router = express.Router();

router.use(requireAuth);

// VALIDATION
const paymentSchema = z.object({
  orderId: z.union([
    z.number().int().positive(),
    z.string().regex(/^[1-9]\d*$/)
  ]).transform(String),

  amount: z.union([
    z.number().finite(),
    z.string().trim()
  ]).transform(String).refine(
    value =>
      /^\d+(\.\d{1,2})?$/.test(value) &&
      Number(value) > 0,
    "Payment amount must be positive and have no more than two decimal places."
  ),

  paymentMethod: z.enum(["cash", "e_wallet"]),

  idempotencyKey: z.string().trim().min(16).max(100)
});

const voidSchema = z.object({
  reason: z.string().trim().min(1).max(500)
});

function toCentavos(value) {
  const [whole, decimal = ""] = String(value).split(".");
  return Number(whole) * 100 +
    Number((decimal + "00").slice(0, 2));
}

async function audit(client, userId, action, description) {
  await client.query(
    `INSERT INTO audit_logs (user_id, action, description)
     VALUES ($1, $2, $3)`,
    [userId, action, description]
  );
}

// RECALCULATE ORDER PAYMENT STATUS
async function updateOrderPaymentStatus(client, orderId) {
  // Lock the order separately before calculating payments.
  const orderResult = await client.query(
    `SELECT id, total_amount
     FROM orders
     WHERE id = $1
     FOR UPDATE`,
    [orderId]
  );

  if (!orderResult.rowCount) {
    throw new Error("Order not found while updating payment status.");
  }

  const paidResult = await client.query(
    `SELECT COALESCE(SUM(amount), 0) AS amount_paid
     FROM payments
     WHERE order_id = $1
       AND payment_status = 'completed'`,
    [orderId]
  );

  const totalCentavos = toCentavos(
    orderResult.rows[0].total_amount
  );

  const paidCentavos = toCentavos(
    paidResult.rows[0].amount_paid
  );

  let paymentStatus = "unpaid";

  if (paidCentavos >= totalCentavos) {
    paymentStatus = "paid";
  } else if (paidCentavos > 0) {
    paymentStatus = "partially_paid";
  }

  const updated = await client.query(
    `UPDATE orders
     SET payment_status = $1,
         paid_at = CASE
           WHEN $1 = 'paid' THEN COALESCE(paid_at, NOW())
           ELSE NULL
         END
     WHERE id = $2
     RETURNING payment_status, paid_at, total_amount`,
    [paymentStatus, orderId]
  );

  return {
    ...updated.rows[0],
    amount_paid: paidResult.rows[0].amount_paid,
    outstanding_balance: (
      (totalCentavos - paidCentavos) / 100
    ).toFixed(2)
  };
}

// GET ALL PAYMENTS
router.get("/", async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT
         p.id,
         p.order_id,
         o.order_number,
         p.amount,
         p.payment_method,
         p.payment_status,
         p.paid_at,
         p.void_reason,
         p.voided_at,
         u.full_name AS recorded_by_name
       FROM payments p
       JOIN orders o ON o.id = p.order_id
       LEFT JOIN users u ON u.id = p.recorded_by
       ORDER BY p.paid_at DESC, p.id DESC`
    );

    res.json({
      success: true,
      payments: result.rows
    });
  } catch (error) {
    next(error);
  }
});

// GET PAYMENTS FOR ONE ORDER
router.get("/order/:orderId", async (req, res, next) => {
  if (!/^[1-9]\d*$/.test(req.params.orderId)) {
    return res.status(400).json({
      success: false,
      message: "Invalid order ID."
    });
  }

  try {
    const orderResult = await pool.query(
      `SELECT
         id,
         order_number,
         total_amount,
         payment_status,
         paid_at
       FROM orders
       WHERE id = $1`,
      [req.params.orderId]
    );

    if (!orderResult.rowCount) {
      return res.status(404).json({
        success: false,
        message: "Order not found."
      });
    }

    const paymentResult = await pool.query(
      `SELECT
         p.id,
         p.amount,
         p.payment_method,
         p.payment_status,
         p.paid_at,
         p.void_reason,
         p.voided_at,
         u.full_name AS recorded_by_name
       FROM payments p
       LEFT JOIN users u ON u.id = p.recorded_by
       WHERE p.order_id = $1
       ORDER BY p.paid_at DESC, p.id DESC`,
      [req.params.orderId]
    );

    const paidResult = await pool.query(
      `SELECT COALESCE(SUM(amount), 0) AS amount_paid
       FROM payments
       WHERE order_id = $1
         AND payment_status = 'completed'`,
      [req.params.orderId]
    );

    const order = orderResult.rows[0];
    const amountPaid = paidResult.rows[0].amount_paid;

    const totalCentavos = toCentavos(order.total_amount);
    const paidCentavos = toCentavos(amountPaid);

    res.json({
      success: true,
      order: {
        ...order,
        amount_paid: amountPaid,
        outstanding_balance: (
          (totalCentavos - paidCentavos) / 100
        ).toFixed(2)
      },
      payments: paymentResult.rows
    });
  } catch (error) {
    next(error);
  }
});

// RECORD A PAYMENT
router.post("/", async (req, res, next) => {
  const validation = paymentSchema.safeParse(req.body);

  if (!validation.success) {
    return res.status(400).json({
      success: false,
      message: "Please provide valid payment information."
    });
  }

  const data = validation.data;
  const amountCentavos = toCentavos(data.amount);

  let client;

  try {
    client = await pool.connect();
    await client.query("BEGIN");

    // Check whether this request was already processed.
    const previous = await client.query(
      `SELECT *
       FROM payments
       WHERE idempotency_key = $1`,
      [data.idempotencyKey]
    );

    if (previous.rowCount) {
      const payment = previous.rows[0];

      const sameRequest =
        String(payment.order_id) === data.orderId &&
        toCentavos(payment.amount) === amountCentavos &&
        payment.payment_method === data.paymentMethod;

      await client.query("COMMIT");

      if (!sameRequest) {
        return res.status(409).json({
          success: false,
          message: "This payment request key has already been used for a different payment."
        });
      }

      return res.json({
        success: true,
        message: "This payment request was already processed.",
        payment,
        duplicateRequest: true
      });
    }

    // Lock the order to prevent simultaneous overpayments.
    const orderResult = await client.query(
      `SELECT
         id,
         order_number,
         total_amount,
         payment_status,
         preparation_status
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [data.orderId]
    );

    if (!orderResult.rowCount) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        success: false,
        message: "Order not found."
      });
    }

    const order = orderResult.rows[0];

    if (order.preparation_status === "cancelled") {
      await client.query("ROLLBACK");

      return res.status(409).json({
        success: false,
        message: "Payments cannot be recorded for cancelled orders."
      });
    }

    if (order.payment_status === "voided") {
      await client.query("ROLLBACK");

      return res.status(409).json({
        success: false,
        message: "This order's payment has been voided."
      });
    }

    const paidResult = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS amount_paid
       FROM payments
       WHERE order_id = $1
         AND payment_status = 'completed'`,
      [data.orderId]
    );

    const totalCentavos = toCentavos(order.total_amount);
    const paidCentavos = toCentavos(
      paidResult.rows[0].amount_paid
    );

    const outstandingCentavos = totalCentavos - paidCentavos;

    if (amountCentavos > outstandingCentavos) {
      await client.query("ROLLBACK");

      return res.status(409).json({
        success: false,
        message: "Payment exceeds the outstanding balance.",
        outstandingBalance: (
          outstandingCentavos / 100
        ).toFixed(2)
      });
    }

    const paymentResult = await client.query(
      `INSERT INTO payments (
         order_id,
         recorded_by,
         amount,
         payment_method,
         payment_status,
         idempotency_key
       )
       VALUES ($1, $2, $3, $4, 'completed', $5)
       RETURNING *`,
      [
        data.orderId,
        req.user.id,
        data.amount,
        data.paymentMethod,
        data.idempotencyKey
      ]
    );

    const payment = paymentResult.rows[0];

    const paymentSummary = await updateOrderPaymentStatus(
      client,
      data.orderId
    );

    await audit(
      client,
      req.user.id,
      "PAYMENT_RECORDED",
      `Recorded ${data.paymentMethod} payment of PHP ${data.amount} for order ${order.order_number}`
    );

    await client.query("COMMIT");

    res.status(201).json({
      success: true,
      message: "Payment recorded successfully.",
      payment,
      orderPayment: paymentSummary
    });
  } catch (error) {
    if (client) {
      await client.query("ROLLBACK").catch(() => {});
    }

    if (error.code === "23505") {
      return res.status(409).json({
        success: false,
        message: "This payment request may already have been processed. Please refresh the payment history before trying again."
      });
    }

    next(error);
  } finally {
    if (client) client.release();
  }
});

// VOID A PAYMENT — OWNER ONLY
router.post("/:id/void", async (req, res, next) => {
  if (!/^[1-9]\d*$/.test(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid payment ID."
    });
  }

  if (req.user.role !== "owner") {
    return res.status(403).json({
      success: false,
      message: "Only the owner can void payment records."
    });
  }

  const validation = voidSchema.safeParse(req.body);

  if (!validation.success) {
    return res.status(400).json({
      success: false,
      message: "A valid reason is required to void a payment."
    });
  }

  let client;

  try {
    client = await pool.connect();
    await client.query("BEGIN");

    const paymentResult = await client.query(
      `SELECT *
       FROM payments
       WHERE id = $1
       FOR UPDATE`,
      [req.params.id]
    );

    if (!paymentResult.rowCount) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        success: false,
        message: "Payment not found."
      });
    }

    const payment = paymentResult.rows[0];

    if (payment.payment_status === "voided") {
      await client.query("ROLLBACK");

      return res.status(409).json({
        success: false,
        message: "This payment has already been voided."
      });
    }

    // Lock the associated order.
    const orderResult = await client.query(
      `SELECT id, order_number
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [payment.order_id]
    );

    if (!orderResult.rowCount) {
      throw new Error("Associated order not found.");
    }

    const order = orderResult.rows[0];

    const voidedResult = await client.query(
      `UPDATE payments
       SET payment_status = 'voided',
           void_reason = $1,
           voided_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [validation.data.reason, req.params.id]
    );

    const paymentSummary = await updateOrderPaymentStatus(
      client,
      payment.order_id
    );

    await audit(
      client,
      req.user.id,
      "PAYMENT_VOIDED",
      `Voided payment ${payment.id} for order ${order.order_number}. Reason: ${validation.data.reason}`
    );

    await client.query("COMMIT");

    res.json({
      success: true,
      message: "Payment voided successfully. The original payment record has been preserved.",
      payment: voidedResult.rows[0],
      orderPayment: paymentSummary
    });
  } catch (error) {
    if (client) {
      await client.query("ROLLBACK").catch(() => {});
    }

    next(error);
  } finally {
    if (client) client.release();
  }
});

module.exports = router;
