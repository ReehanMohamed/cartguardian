-- CartGuardian Production Schema v1.0
-- Run: psql -U postgres -d cartguardian -f db/schema.sql

-- ── Extensions ───────────────────────────────────────────────────
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ── Users ─────────────────────────────────────────────────────────
-- Each row = one login account (store owner / team member)
CREATE TABLE IF NOT EXISTS users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         VARCHAR(255) NOT NULL UNIQUE,
  name          VARCHAR(255),
  role          VARCHAR(50)  NOT NULL DEFAULT 'owner'
                CHECK (role IN ('owner','admin','viewer')),
  email_verified BOOLEAN     NOT NULL DEFAULT false,
  is_active     BOOLEAN      NOT NULL DEFAULT true,
  last_login_at TIMESTAMPTZ,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- ── OTP Tokens ────────────────────────────────────────────────────
-- Used for email login (magic OTP) and email verification
CREATE TABLE IF NOT EXISTS otp_tokens (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       UUID         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token         VARCHAR(10)  NOT NULL,
  type          VARCHAR(30)  NOT NULL CHECK (type IN ('login','verify_email','password_reset')),
  expires_at    TIMESTAMPTZ  NOT NULL,
  used_at       TIMESTAMPTZ,
  ip_address    INET,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- ── Tenants ───────────────────────────────────────────────────────
-- Each row = one client store using CartGuardian
CREATE TABLE IF NOT EXISTS tenants (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name                VARCHAR(255) NOT NULL,
  domain              VARCHAR(255),
  brand_tone          VARCHAR(50)  NOT NULL DEFAULT 'friendly'
                      CHECK (brand_tone IN ('friendly','professional','urgent','luxury')),
  max_discount        INTEGER      NOT NULL DEFAULT 15 CHECK (max_discount BETWEEN 0 AND 50),
  allow_discounts     BOOLEAN      NOT NULL DEFAULT true,
  human_review_above  DECIMAL(10,2) NOT NULL DEFAULT 500.00,
  risk_threshold      INTEGER      NOT NULL DEFAULT 40 CHECK (risk_threshold BETWEEN 10 AND 100),
  sms_enabled         BOOLEAN      NOT NULL DEFAULT false,
  email_enabled       BOOLEAN      NOT NULL DEFAULT false,
  sms_delay_min       INTEGER      NOT NULL DEFAULT 8,
  email_delay_min     INTEGER      NOT NULL DEFAULT 60,
  plan                VARCHAR(50)  NOT NULL DEFAULT 'beta'
                      CHECK (plan IN ('beta','starter','growth','enterprise')),
  api_key             VARCHAR(64)  NOT NULL UNIQUE DEFAULT encode(gen_random_bytes(32), 'hex'),
  is_active           BOOLEAN      NOT NULL DEFAULT true,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- ── Tenant Members ────────────────────────────────────────────────
-- Links users to tenants (one user can manage multiple stores)
CREATE TABLE IF NOT EXISTS tenant_members (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id     UUID NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
  role        VARCHAR(50) NOT NULL DEFAULT 'owner'
              CHECK (role IN ('owner','admin','viewer')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, user_id)
);

-- ── Sessions ──────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS sessions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID         NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id      VARCHAR(255) NOT NULL,
  status          VARCHAR(50)  NOT NULL DEFAULT 'active'
                  CHECK (status IN ('active','abandoned','recovered')),
  customer_email  VARCHAR(255),
  customer_phone  VARCHAR(50),
  cart_value      DECIMAL(10,2) NOT NULL DEFAULT 0,
  cart_items      JSONB        NOT NULL DEFAULT '[]',
  page_url        TEXT,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, session_id)
);

-- ── Events ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS events (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID         NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id  VARCHAR(255) NOT NULL,
  type        VARCHAR(100) NOT NULL,
  data        JSONB        NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- ── Interventions ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS interventions (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID         NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id    VARCHAR(255) NOT NULL,
  type          VARCHAR(100) NOT NULL,
  message       TEXT,
  offer_code    VARCHAR(50),
  offer_value   DECIMAL(10,2),
  status        VARCHAR(50)  NOT NULL DEFAULT 'sent'
                CHECK (status IN ('sent','converted','dismissed')),
  approved_by   UUID         REFERENCES users(id),
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  converted_at  TIMESTAMPTZ
);

-- ── Recovery Messages ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS recovery_messages (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID         NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id    VARCHAR(255) NOT NULL,
  channel       VARCHAR(50)  NOT NULL CHECK (channel IN ('sms','whatsapp','email')),
  message       TEXT,
  sent_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  opened_at     TIMESTAMPTZ,
  clicked_at    TIMESTAMPTZ,
  converted_at  TIMESTAMPTZ
);

-- ── Holdout Groups ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS holdout_groups (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID         NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id  VARCHAR(255) NOT NULL,
  group_type  VARCHAR(20)  NOT NULL CHECK (group_type IN ('control','treatment')),
  recovered   BOOLEAN      NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, session_id)
);

-- ── Indexes ───────────────────────────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_users_email          ON users(email);
CREATE INDEX IF NOT EXISTS idx_otp_user_type        ON otp_tokens(user_id, type);
CREATE INDEX IF NOT EXISTS idx_otp_token            ON otp_tokens(token);
CREATE INDEX IF NOT EXISTS idx_tenant_members_user  ON tenant_members(user_id);
CREATE INDEX IF NOT EXISTS idx_tenant_members_tenant ON tenant_members(tenant_id);
CREATE INDEX IF NOT EXISTS idx_sessions_tenant      ON sessions(tenant_id);
CREATE INDEX IF NOT EXISTS idx_sessions_status      ON sessions(status);
CREATE INDEX IF NOT EXISTS idx_sessions_updated     ON sessions(updated_at);
CREATE INDEX IF NOT EXISTS idx_events_session       ON events(session_id);
CREATE INDEX IF NOT EXISTS idx_events_tenant        ON events(tenant_id);
CREATE INDEX IF NOT EXISTS idx_interventions_sess   ON interventions(session_id);
CREATE INDEX IF NOT EXISTS idx_holdout_tenant       ON holdout_groups(tenant_id);
CREATE INDEX IF NOT EXISTS idx_recovery_session     ON recovery_messages(session_id);

SELECT 'CartGuardian production schema ready.' AS status;
