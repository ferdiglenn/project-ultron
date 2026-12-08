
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

  paymentMethod: z.enum([
    "cash",
    "e_wallet",
    "debit_card",
    "credit_card"
  ]),

  cardLast4: z.string()
    .regex(/^\d{4}$/)
    .optional()
    .nullable(),

  idempotencyKey: z.string().trim().min(16).max(100)
}).superRefine((data, ctx) => {
  const isCard = [
    "debit_card",
    "credit_card"
  ].includes(data.paymentMethod);

  if (isCard && !data.cardLast4) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["cardLast4"],
      message: "Card payments require the last four digits."
    });
  }

  if (!isCard && data.cardLast4 != null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["cardLast4"],
      message: "Card details are only accepted for card payments."
    });
  }
});

const voidSchema = z.object({
  reason: z.string().trim().min(1).max(500)
});

const refundSchema = z.object({
  amount: z.union([
    z.number().finite(),
    z.string().trim()
  ]).transform(String).refine(
    value =>
      /^\d+(\.\d{1,2})?$/.test(value) &&
      Number(value) > 0,
    "Refund amount must be positive and have no more than two decimal places."
  ),

  reason: z.string().trim().min(1).max(500),

  idempotencyKey: z.string().trim().min(16).max(100)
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

// GET NET PAYMENTS FOR AN ORDER
// Completed payments less refunds.
async function getNetPaid(client, orderId) {
  const result = await client.query(
    `SELECT
       COALESCE(
         SUM(p.amount - COALESCE(r.refunded_amount, 0)),
         0
       ) AS amount_paid
     FROM payments p
     LEFT JOIN (
       SELECT
         payment_id,
         SUM(amount) AS refunded_amount
       FROM payment_refunds
       GROUP BY payment_id
     ) r ON r.payment_id = p.id
     WHERE p.order_id = $1
       AND p.payment_status = 'completed'`,
    [orderId]
  );

  return result.rows[0].amount_paid;
}

// RECALCULATE ORDER PAYMENT STATUS
async function updateOrderPaymentStatus(client, orderId) {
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

  const amountPaid = await getNetPaid(client, orderId);

  const totalCentavos = toCentavos(
    orderResult.rows[0].total_amount
  );

  const paidCentavos = toCentavos(amountPaid);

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
           WHEN $3 = TRUE THEN COALESCE(paid_at, NOW())
           ELSE NULL
         END
     WHERE id = $2
     RETURNING payment_status, paid_at, total_amount`,
    [
      paymentStatus,
      orderId,
      paymentStatus === "paid"
    ]
  );

  return {
    ...updated.rows[0],
    amount_paid: amountPaid,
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
         p.card_last4,
         p.payment_status,
         p.paid_at,
         p.void_reason,
         p.voided_at,
         u.full_name AS recorded_by_name,
         COALESCE(r.refunded_total, 0) AS refunded_total,
         GREATEST(
           p.amount - COALESCE(r.refunded_total, 0),
           0
         ) AS refundable_balance
       FROM payments p
       JOIN orders o ON o.id = p.order_id
       LEFT JOIN users u ON u.id = p.recorded_by
       LEFT JOIN (
         SELECT
           payment_id,
           SUM(amount) AS refunded_total
         FROM payment_refunds
         GROUP BY payment_id
       ) r ON r.payment_id = p.id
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

// GET PAYMENTS AND REFUNDS FOR ONE ORDER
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
         p.card_last4,
         p.payment_status,
         p.paid_at,
         p.void_reason,
         p.voided_at,
         u.full_name AS recorded_by_name,
         COALESCE(r.refunded_total, 0) AS refunded_total,
         GREATEST(
           p.amount - COALESCE(r.refunded_total, 0),
           0
         ) AS refundable_balance
       FROM payments p
       LEFT JOIN users u ON u.id = p.recorded_by
       LEFT JOIN (
         SELECT
           payment_id,
           SUM(amount) AS refunded_total
         FROM payment_refunds
         GROUP BY payment_id
       ) r ON r.payment_id = p.id
       WHERE p.order_id = $1
       ORDER BY p.paid_at DESC, p.id DESC`,
      [req.params.orderId]
    );

    const refundResult = await pool.query(
      `SELECT
         r.id,
         r.payment_id,
         r.amount,
         r.reason,
         r.refunded_at,
         u.full_name AS recorded_by_name
       FROM payment_refunds r
       JOIN payments p ON p.id = r.payment_id
       LEFT JOIN users u ON u.id = r.recorded_by
       WHERE p.order_id = $1
       ORDER BY r.refunded_at DESC, r.id DESC`,
      [req.params.orderId]
    );

    const order = orderResult.rows[0];
    const amountPaid = await getNetPaid(
      pool,
      req.params.orderId
    );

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

      payments: paymentResult.rows,
      refunds: refundResult.rows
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

    // CHECK WHETHER THIS REQUEST WAS ALREADY PROCESSED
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
        payment.payment_method === data.paymentMethod &&
        (payment.card_last4 || null) === (data.cardLast4 || null);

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

    // LOCK THE ORDER TO PREVENT SIMULTANEOUS OVERPAYMENTS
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

    const amountPaid = await getNetPaid(
      client,
      data.orderId
    );

    const totalCentavos = toCentavos(order.total_amount);
    const paidCentavos = toCentavos(amountPaid);

    const outstandingCentavos =
      totalCentavos - paidCentavos;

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
         card_last4,
         payment_status,
         idempotency_key
       )
       VALUES ($1, $2, $3, $4, $5, 'completed', $6)
       RETURNING *`,
      [
        data.orderId,
        req.user.id,
        data.amount,
        data.paymentMethod,
        data.cardLast4 || null,
        data.idempotencyKey
      ]
    );

    const payment = paymentResult.rows[0];

    const paymentSummary = await updateOrderPaymentStatus(
      client,
      data.orderId
    );

    const methodDescription = {
      cash: "Cash",
      e_wallet: "E-wallet",
      debit_card: `Debit Card ending in ${data.cardLast4}`,
      credit_card: `Credit Card ending in ${data.cardLast4}`
    }[data.paymentMethod];

    await audit(
      client,
      req.user.id,
      "PAYMENT_RECORDED",
      `Recorded ${methodDescription} payment of PHP ${data.amount} for order ${order.order_number}`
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

// ISSUE A FULL OR PARTIAL REFUND — OWNER ONLY
router.post("/:id/refund", async (req, res, next) => {
  if (!/^[1-9]\d*$/.test(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid payment ID."
    });
  }

  if (req.user.role !== "owner") {
    return res.status(403).json({
      success: false,
      message: "Only the owner can issue refunds."
    });
  }

  const validation = refundSchema.safeParse(req.body);

  if (!validation.success) {
    return res.status(400).json({
      success: false,
      message: "Please provide a valid refund amount, reason, and request key."
    });
  }

  const data = validation.data;
  const refundCentavos = toCentavos(data.amount);

  let client;

  try {
    client = await pool.connect();
    await client.query("BEGIN");

    // CHECK WHETHER THIS REFUND REQUEST WAS ALREADY PROCESSED
    const previous = await client.query(
      `SELECT *
       FROM payment_refunds
       WHERE idempotency_key = $1`,
      [data.idempotencyKey]
    );

    if (previous.rowCount) {
      const refund = previous.rows[0];

      const sameRequest =
        String(refund.payment_id) === String(req.params.id) &&
        toCentavos(refund.amount) === refundCentavos &&
        refund.reason === data.reason;

      await client.query("COMMIT");

      if (!sameRequest) {
        return res.status(409).json({
          success: false,
          message: "This refund request key has already been used for a different refund."
        });
      }

      return res.json({
        success: true,
        message: "This refund request was already processed.",
        refund,
        duplicateRequest: true
      });
    }

    // FIND THE PAYMENT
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

    if (payment.payment_status !== "completed") {
      await client.query("ROLLBACK");

      return res.status(409).json({
        success: false,
        message: "Only completed payments can be refunded."
      });
    }

    // LOCK THE ASSOCIATED ORDER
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

    // CALCULATE THE REMAINING REFUNDABLE AMOUNT
    const refundedResult = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS refunded_total
       FROM payment_refunds
       WHERE payment_id = $1`,
      [payment.id]
    );

    const refundedCentavos = toCentavos(
      refundedResult.rows[0].refunded_total
    );

    const refundableCentavos =
      toCentavos(payment.amount) - refundedCentavos;

    if (refundCentavos > refundableCentavos) {
      await client.query("ROLLBACK");

      return res.status(409).json({
        success: false,
        message: "Refund exceeds the remaining refundable amount.",
        refundableBalance: (
          refundableCentavos / 100
        ).toFixed(2)
      });
    }

    // SAVE THE REFUND
    const refundResult = await client.query(
      `INSERT INTO payment_refunds (
         payment_id,
         recorded_by,
         amount,
         reason,
         idempotency_key
       )
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [
        payment.id,
        req.user.id,
        data.amount,
        data.reason,
        data.idempotencyKey
      ]
    );

    const refund = refundResult.rows[0];

    // RECALCULATE THE ORDER'S NET PAYMENT STATUS
    const paymentSummary = await updateOrderPaymentStatus(
      client,
      payment.order_id
    );

    await audit(
      client,
      req.user.id,
      "PAYMENT_REFUNDED",
      `Refunded PHP ${data.amount} from payment ${payment.id} for order ${order.order_number}. Reason: ${data.reason}`
    );

    await client.query("COMMIT");

    res.status(201).json({
      success: true,
      message: "Refund recorded successfully.",
      refund,
      orderPayment: paymentSummary,
      refundableBalance: (
        (refundableCentavos - refundCentavos) / 100
      ).toFixed(2)
    });
  } catch (error) {
    if (client) {
      await client.query("ROLLBACK").catch(() => {});
    }

    if (error.code === "23505") {
      return res.status(409).json({
        success: false,
        message: "This refund request may already have been processed. Please refresh the payment history before trying again."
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

    // A PAYMENT WITH REFUNDS MUST NOT ALSO BE VOIDED
    const refundCheck = await client.query(
      `SELECT 1
       FROM payment_refunds
       WHERE payment_id = $1
       LIMIT 1`,
      [payment.id]
    );

    if (refundCheck.rowCount) {
      await client.query("ROLLBACK");

      return res.status(409).json({
        success: false,
        message: "A payment with refund records cannot be voided. Refunds and voids must remain separate."
      });
    }

    // LOCK THE ASSOCIATED ORDER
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
