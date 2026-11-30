
require("dotenv").config();

const express = require("express");
const helmet = require("helmet");
const cors = require("cors");
const path = require("path");

const { query, closeDatabase } = require("./db");

// Route imports
const authRoutes = require("./authRoutes");
const setupRoutes = require("./setupRoutes");
const employeeRoutes = require("./employeeRoutes");
const menuRoutes = require("./menuRoutes");
const menuItemRoutes = require("./menuItemRoutes");
const ingredientRoutes = require("./ingredientRoutes");
const recipeRoutes = require("./recipeRoutes");
const inventoryRoutes = require("./inventoryRoutes");
const inventoryReportRoutes = require("./inventoryReportRoutes");
const orderRoutes = require("./orderRoutes");
const paymentRoutes = require("./paymentRoutes");
const reportRoutes = require("./reportRoutes");

const app = express();

app.disable("x-powered-by");
app.set("trust proxy", 1);

// SECURITY MIDDLEWARE
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"]
      }
    }
  })
);

// REQUEST MIDDLEWARE
app.use(express.json({ limit: "1mb" }));

app.use(
  cors({
    origin: process.env.APP_ORIGIN || "http://localhost:3000",
    credentials: true
  })
);

// SERVE FRONTEND FILES
app.use(express.static(path.join(__dirname, "../public")));

// ROOT ENDPOINT
app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "Project Ultron API is running."
  });
});

// APPLICATION HEALTH CHECK
app.get("/api/health", (req, res) => {
  res.status(200).json({
    success: true,
    status: "healthy",
    application: "Project Ultron"
  });
});

// DATABASE HEALTH CHECK
app.get("/api/health/database", async (req, res) => {
  try {
    await query("SELECT 1");

    res.status(200).json({
      success: true,
      database: "connected"
    });
  } catch (error) {
    console.error("Database health check failed:", error.message);

    res.status(503).json({
      success: false,
      database: "unavailable",
      message: "Database connection failed."
    });
  }
});

// API ROUTES

// Authentication
app.use("/api/auth", authRoutes);

// Initial setup
app.use("/api/setup", setupRoutes);

// Employee management
app.use("/api/employees", employeeRoutes);

// Menu management
app.use("/api/menu", menuRoutes);
app.use("/api/menu", menuItemRoutes);

// Ingredient management
app.use("/api/ingredients", ingredientRoutes);

// Recipe management
app.use("/api/recipes", recipeRoutes);

// Inventory management
app.use("/api/inventory", inventoryRoutes);
app.use("/api/inventory-reports", inventoryReportRoutes);

// Order management
app.use("/api/orders", orderRoutes);

// Payment management
app.use("/api/payments", paymentRoutes);

// Sales Reports
app.use("/api/reports", reportRoutes);

// 404 HANDLER
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: "The requested resource was not found."
  });
});

// GLOBAL ERROR HANDLER
app.use((err, req, res, next) => {
  console.error("Application error:", err.message);

  res.status(500).json({
    success: false,
    message: "An unexpected server error occurred."
  });
});

// START SERVER
const PORT = process.env.PORT || 3000;

const server = app.listen(PORT, () => {
  console.log(`Project Ultron running on port ${PORT}`);
});

// GRACEFUL SHUTDOWN
async function shutdown(signal) {
  console.log(`${signal} received. Shutting down...`);

  server.close(async () => {
    try {
      await closeDatabase();

      console.log("Database connection closed.");
      process.exit(0);
    } catch (error) {
      console.error("Shutdown error:", error.message);
      process.exit(1);
    }
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
