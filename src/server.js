
require("dotenv").config();

const express = require("express");
const helmet = require("helmet");
const cors = require("cors");
const { query, closeDatabase } = require("./db");

const app = express();

// Basic application settings
app.disable("x-powered-by");
app.use(helmet());
app.use(express.json({ limit: "1mb" }));

// Allow requests from our configured frontend
app.use(
  cors({
    origin: process.env.APP_ORIGIN || "http://localhost:3000",
    credentials: true
  })
);

// API test route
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

// Supabase database connection test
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

// Handle unknown routes
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: "The requested resource was not found."
  });
});

// General error handler
app.use((err, req, res, next) => {
  console.error(err);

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
