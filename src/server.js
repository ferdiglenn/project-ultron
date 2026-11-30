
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
const orderRoutes = require("./orderRoutes");

const app = express();

app.disable("x-powered-by");
app.set("trust proxy", 1);

// Security middleware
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

// Request middleware
app.use(express.json({ limit: "1mb" }));

app.use(
  cors({
    origin: process.env.APP_ORIGIN || "http://localhost:3000",
    credentials: true
  })
);

// Serve frontend files
app.use(express.static(path.join(__dirname, "../public")));

// Root endpoint
app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "Project Ultron API is running."
  });
});

// Application health check
app.get("/api/health", (req, res) => {
  res.status(200).json({
    success: true,
    status: "healthy",
    application: "Project Ultron"
  });
});

// Database health check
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

// Order management
app.use("/api/orders", orderRoutes);

// 404 handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: "The requested resource was not found."
  });
});

// Global error handler
app.use((err, req, res, next) => {
  console.error("Application error:", err.message);

  res.status(500).json({
    success: false,
    message: "An unexpected server error occurred."
  });
});

// Start server
const PORT = process.env.PORT || 3000;

const server = app.listen(PORT, () => {
  console.log(`Project Ultron running on port ${PORT}`);
});

// Graceful shutdown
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
