import express from "express";

export const app = express();

app.get("/api/health", (_request, response) => {
  response.set("Cache-Control", "no-store");

  response.status(200).json({
    status: "ok",
    service: "ascylla-chat-api"
  });
});