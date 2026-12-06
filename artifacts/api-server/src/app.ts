import express, { type Express, type Request, type Response } from "express";
import cors from "cors";
import { pinoHttp } from "pino-http";
import router from "./routes";
import { logger } from "./lib/logger";
import { errorHandler } from "./lib/errorHandler";
import { DIAG, diagMiddleware } from "./lib/diag";

const app: Express = express();
app.disable("x-powered-by");
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  next();
});
app.use("/api", (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req: { id: unknown; method: string; url?: string }) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res: { statusCode: number }) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);

// Diagnostics release: expose the Server-Timing header to cross-origin readers
// (the Vercel frontend) only while the flag is on. Otherwise plain CORS.
const allowedOrigins = new Set(["https://riviera-building.vercel.app"]);
for (const value of (process.env.CORS_ALLOWED_ORIGINS ?? "").split(",").map(v=>v.trim()).filter(Boolean)) {
  const origin=new URL(value);
  if(origin.origin!==value || !["http:","https:"].includes(origin.protocol)) throw new Error("Invalid CORS_ALLOWED_ORIGINS entry");
  allowedOrigins.add(value);
}
app.use(cors({
  origin(origin, callback) {
    if(!origin) return callback(null,false);
    const local = process.env.NODE_ENV!=="production" && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
    callback(null,local||allowedOrigins.has(origin));
  },
  ...(DIAG ? {exposedHeaders:["Server-Timing"]}:{}),
}));
// Documents are stored as base64 data URIs (see replit.md), so the JSON body
// limit must accommodate encoded files. 25mb allows ~18MB original files.
app.use("/api/auth/login", express.json({ limit: "8kb" }));
app.use("/api/auth/login", express.urlencoded({ extended: true, limit: "8kb" }));
app.use("/api/documents", express.json({ limit: "25mb" }));
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));

// Request-scoped diagnostics (no-op passthrough when DIAG_PERF is unset).
app.use("/api", diagMiddleware);
app.use("/api", router);

// Centralized error handler — must be registered last, after all routes.
app.use(errorHandler);

export default app;
