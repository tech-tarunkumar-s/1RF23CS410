import express from "express";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import cors from "cors";

const port = process.env.port || 8000;
const base_host = process.env.base_host || `http://localhost:${port}`;
const default_validity_min = Number(process.env.default_validity_min || 30);
const log_file_path = process.env.log_file_path || path.join("logs", "requests.log");

fs.mkdirSync(path.dirname(log_file_path), { recursive: true });

const write_log = async (record) =>
  fs.promises.appendFile(log_file_path, JSON.stringify(record) + "\n", "utf8");

const logging_middleware = (req, res, next) => {
  const start = Date.now();
  const { method, url } = req;
  const ip = req.ip;
  const ua = req.headers["user-agent"];
  const end = res.end;

  res.end = function (...args) {
    const duration_ms = Date.now() - start;
    write_log({
      ts: new Date(start).toISOString(),
      method,
      path: url,
      status: res.statusCode,
      duration_ms,
      ip,
      ua,
    }).catch(() => {});
    res.end = end;
    res.end(...args);
  };

  next();
};

const store = new Map();
const alnum = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const gen_code = (len = 7) =>
  Array.from(crypto.randomFillSync(new Uint8Array(len)))
    .map((n) => alnum[n % alnum.length])
    .join("");

const valid_shortcode = (s) => /^[A-Za-z0-9]{4,32}$/.test(s);
const now_ms = () => Date.now();
const ms_from_min = (m) => m * 60 * 1000;
const is_expired = (rec) => rec.expires_at !== null && now_ms() > rec.expires_at;

const app = express();
app.use(cors());
app.use(express.json({ limit: "50kb" }));
app.set("trust proxy", true);
app.use(logging_middleware);

// ------------------ CREATE SHORT URL ------------------
app.post("/shorturls", (req, res) => {
  const { url, validity, shortcode } = req.body || {};

  if (!url) return res.status(400).json({ error: "url is required" });

  try {
    new URL(url);
  } catch {
    return res.status(400).json({ error: "invalid url" });
  }

  let minutes = Number.isInteger(validity) ? validity : default_validity_min;
  if (minutes <= 0) minutes = default_validity_min;

  let code = shortcode;
  if (code) {
    if (!valid_shortcode(code)) return res.status(400).json({ error: "invalid shortcode" });
    if (store.has(code)) return res.status(409).json({ error: "shortcode taken" });
  } else {
    do {
      code = gen_code(7);
    } while (store.has(code));
  }

  const created_at = now_ms();
  const expires_at = minutes ? created_at + ms_from_min(minutes) : null;

  const rec = {
    url,
    code,
    created_at,
    expires_at,
    clicks: [],
    active: true,
  };

  store.set(code, rec);

  return res.status(201).json({
    shortLink: `${base_host}/${code}`,
    expiry: expires_at ? new Date(expires_at).toISOString() : null,
  });
});

// ------------------ REDIRECT ------------------
app.get("/:code", (req, res) => {
  const code = req.params.code;
  const rec = store.get(code);

  if (!rec || !rec.active) return res.status(404).json({ error: "not found" });
  if (is_expired(rec)) {
    rec.active = false;
    return res.status(410).json({ error: "expired" });
  }

  rec.clicks.push({
    ts: new Date().toISOString(),
    referrer: req.get("Referrer") || null,
    ip: req.ip,
  });

  return res.redirect(302, rec.url);
});

// ------------------ GET SHORT URL STATS ------------------
app.get("/shorturls/:code", (req, res) => {
  const rec = store.get(req.params.code);
  if (!rec) return res.status(404).json({ error: "not found" });

  const expired = is_expired(rec);

  return res.json({
    code: rec.code,
    shortLink: `${base_host}/${rec.code}`,
    original_url: rec.url,
    created_at: new Date(rec.created_at).toISOString(),
    expires_at: rec.expires_at ? new Date(rec.expires_at).toISOString() : null,
    clicks: rec.clicks.length,
    click_details: rec.clicks, // timestamp, referrer, ip
    active: rec.active && !expired,
    expired,
  });
});

// ------------------ DELETE ------------------
app.delete("/shorturls/:code", (req, res) => {
  const rec = store.get(req.params.code);
  if (!rec) return res.status(404).json({ error: "not found" });
  rec.active = false;
  return res.json({ ok: true, code: rec.code });
});

app.get("/health", (_req, res) => res.json({ ok: true }));

app.listen(port, () => {
  console.log(`Server running at ${base_host}`);
  write_log({
    ts: new Date().toISOString(),
    event: "server_started",
    port,
    base_host,
  }).catch(() => {});
});
