-- Создаются автоматически при первом вызове Cloud Function.
CREATE TABLE IF NOT EXISTS players (id Utf8, profile Utf8, PRIMARY KEY (id));
CREATE TABLE IF NOT EXISTS drops (id Utf8, payload Utf8, PRIMARY KEY (id));
CREATE TABLE IF NOT EXISTS referrals (id Utf8, payload Utf8, PRIMARY KEY (id));
CREATE TABLE IF NOT EXISTS ws_connections (gateway_id Utf8, payload Utf8, PRIMARY KEY (gateway_id));
CREATE TABLE IF NOT EXISTS ws_rooms (code Utf8, payload Utf8, PRIMARY KEY (code));
