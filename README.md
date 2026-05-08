# CartGuardian v1.0.0 — Production Plugin

AI-powered cart abandonment recovery SaaS. Multi-agent system with email login, per-client dashboards, and real-time interventions.

## Quick Start

```bash
# 1. Install
npm install

# 2. Database
createdb cartguardian
psql -U postgres -d cartguardian -f db/schema.sql

# 3. Configure
cp .env.example .env
# Edit .env — set DB_PASSWORD, JWT_SECRET, SMTP creds, Gemini API key

# 4. Start
node server.js
```

## Auth Flow

1. Client registers at `http://localhost:3000`
2. OTP sent to their email
3. They enter OTP → verified → JWT cookie set
4. Dashboard shows their API key and ready-to-paste script tag
5. They add the script tag to their store

## Plugin Installation (for store owners)

```html
<script
  src="https://your-server.com/plugin/tracker.js"
  data-server="wss://your-server.com"
  data-api-key="YOUR_API_KEY_FROM_DASHBOARD">
</script>
```

## File Structure

```
cartguardian/
├── agents/          # 4 AI agents
├── config/          # Mailer config
├── db/              # Schema + seed
├── middleware/      # JWT auth + validation
├── plugin/          # tracker.js (injectable)
├── public/          # login.html + dashboard.html
├── routes/          # auth + tenant API routes
├── test/            # mock-store for testing
└── server.js        # Main entry point
```

## Environment Variables

See `.env.example` for all required variables. Key ones:
- `JWT_SECRET` — long random string (min 32 chars)
- `DB_PASSWORD` — your PostgreSQL password
- `GEMINI_API_KEY` — from aistudio.google.com
- `SMTP_*` — email config for OTP delivery

## Production Checklist

- [ ] Set `NODE_ENV=production`
- [ ] Set `COOKIE_SECURE=true` (HTTPS required)
- [ ] Use a strong `JWT_SECRET`
- [ ] Set `APP_URL` to your real domain
- [ ] Configure SMTP for email delivery
