-- Twiggy schema (PostgreSQL / Neon). Idempotent: safe to run on every deploy.
CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, city TEXT NOT NULL, cuisine TEXT NOT NULL, description TEXT,
  lat DOUBLE PRECISION NOT NULL, lng DOUBLE PRECISION NOT NULL, rating DOUBLE PRECISION NOT NULL,
  open_hours TEXT, is_open BOOLEAN NOT NULL, price_band INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS dishes (
  id TEXT PRIMARY KEY, restaurant_id TEXT NOT NULL REFERENCES restaurants(id), name TEXT NOT NULL, veg_type TEXT NOT NULL CHECK (veg_type IN ('veg','egg','nonveg')),
  jain_friendly BOOLEAN NOT NULL, spice_level INTEGER NOT NULL, allergens JSONB NOT NULL DEFAULT '[]', price INTEGER NOT NULL CHECK (price > 0),
  prep_minutes INTEGER NOT NULL CHECK (prep_minutes > 0), rating DOUBLE PRECISION);
CREATE INDEX IF NOT EXISTS dishes_restaurant_idx ON dishes(restaurant_id);
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY, email TEXT UNIQUE, password_hash TEXT, token_hash TEXT NOT NULL UNIQUE,
  diet TEXT NOT NULL, allergens JSONB NOT NULL DEFAULT '[]', city TEXT NOT NULL, budget INTEGER NOT NULL DEFAULT 500,
  address TEXT, lat DOUBLE PRECISION, lng DOUBLE PRECISION, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS carts (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, dish_id TEXT NOT NULL REFERENCES dishes(id),
  qty INTEGER NOT NULL CHECK (qty BETWEEN 1 AND 20), pos BIGSERIAL, PRIMARY KEY (user_id, dish_id));
CREATE TABLE IF NOT EXISTS orders (
  id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, restaurant_id TEXT NOT NULL, restaurant_name TEXT NOT NULL,
  address TEXT, items JSONB NOT NULL, total INTEGER NOT NULL, prep_minutes INTEGER NOT NULL, eta_minutes INTEGER NOT NULL,
  placed_at TIMESTAMPTZ NOT NULL, cancelled_at TIMESTAMPTZ);
CREATE INDEX IF NOT EXISTS orders_user_idx ON orders(user_id);
CREATE TABLE IF NOT EXISTS confirmations (
  id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, cart_hash TEXT NOT NULL, total INTEGER NOT NULL, budget INTEGER NOT NULL,
  over_budget BOOLEAN NOT NULL, needs_reconfirm BOOLEAN NOT NULL, used BOOLEAN NOT NULL DEFAULT FALSE, superseded BOOLEAN NOT NULL DEFAULT FALSE,
  order_id INTEGER, challenge TEXT, challenge_at TIMESTAMPTZ, expires_at TIMESTAMPTZ NOT NULL);
CREATE INDEX IF NOT EXISTS confirmations_user_idx ON confirmations(user_id);
CREATE TABLE IF NOT EXISTS user_locks (key TEXT PRIMARY KEY, holder TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (key TEXT PRIMARY KEY, state JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS rate_limits (key TEXT PRIMARY KEY, window_start TIMESTAMPTZ NOT NULL, n INTEGER NOT NULL);
