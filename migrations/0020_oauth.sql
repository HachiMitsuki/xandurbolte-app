CREATE TABLE oauth_clients (
  id TEXT PRIMARY KEY,
  client_name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  token_endpoint_auth_method TEXT NOT NULL CHECK (token_endpoint_auth_method IN ('none', 'client_secret_post', 'client_secret_basic')),
  secret_hash TEXT CHECK (secret_hash IS NULL OR (length(secret_hash) = 64 AND secret_hash NOT GLOB '*[^0-9a-f]*')),
  registration_ip_hash TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_oauth_clients_ip ON oauth_clients(registration_ip_hash, created_at);
CREATE INDEX idx_oauth_clients_created ON oauth_clients(created_at);

CREATE TABLE oauth_codes (
  code_hash TEXT PRIMARY KEY CHECK (length(code_hash) = 64 AND code_hash NOT GLOB '*[^0-9a-f]*'),
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  resource TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  grant_token_id TEXT,
  reused_at TEXT
);
CREATE INDEX idx_oauth_codes_client ON oauth_codes(client_id);

CREATE TABLE oauth_tokens (
  id TEXT PRIMARY KEY,
  api_key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  access_hash TEXT NOT NULL UNIQUE CHECK (length(access_hash) = 64 AND access_hash NOT GLOB '*[^0-9a-f]*'),
  access_expires_at TEXT NOT NULL,
  refresh_hash TEXT NOT NULL UNIQUE CHECK (length(refresh_hash) = 64 AND refresh_hash NOT GLOB '*[^0-9a-f]*'),
  refresh_expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX idx_oauth_tokens_key ON oauth_tokens(api_key_id);
CREATE INDEX idx_oauth_tokens_client ON oauth_tokens(client_id);

CREATE TABLE oauth_used_refresh (
  refresh_hash TEXT PRIMARY KEY CHECK (length(refresh_hash) = 64 AND refresh_hash NOT GLOB '*[^0-9a-f]*'),
  token_id TEXT NOT NULL REFERENCES oauth_tokens(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);
CREATE INDEX idx_oauth_used_refresh_expires ON oauth_used_refresh(expires_at);
