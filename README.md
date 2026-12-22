# FOG VID 1.0.0

FOG VID is a Node.js + PostgreSQL video-sharing website with email OTP registration, optional Google OAuth, channels, subscriptions, uploads, video/Shorts feeds, likes, comments, playlists, watch history, Watch Later, Creator Studio, reports and an admin reports endpoint. Live streaming is not included.

## Important deployment requirements

This is a working application codebase, but a public production deployment needs external services configured:
1. PostgreSQL database (Render PostgreSQL or Neon).
2. SMTP email provider for registration verification codes.
3. S3-compatible object storage (Cloudflare R2 recommended) for durable video and thumbnail files.
4. Google OAuth credentials for Google sign-in.
5. Microsoft Entra ID OAuth/OIDC integration and a central FOG ID OIDC provider are not wired in this release. The interface labels these as not configured; do not advertise them as active until implemented and tested.

Do not use Render's temporary filesystem for permanent user uploads. Without S3 settings, local uploads are stored in `uploads/` and will be lost on redeploy/restart on typical Render web services. Uploads are buffered in memory; for large-scale production, replace with direct-to-object-storage multipart uploads and background transcoding/CDN delivery.

## Run locally

- Install Node.js 20 or newer.
- Create a PostgreSQL database.
- Copy `.env.example` to `.env` and fill required values.
- `npm install`
- `npm start`
- Open `http://localhost:10000`

For email registration, configure SMTP. The server refuses new email registrations if SMTP is not configured. Google OAuth is enabled only when its client ID, secret and callback URL are configured.

## Render deployment

1. Push this folder to a GitHub repository.
2. In Render choose **New + → Web Service**, connect the repository.
3. Runtime: Node. Build command: `npm install`. Start command: `npm start`.
4. Create a PostgreSQL database in Render or Neon. Copy its **internal** connection string when database is on Render; use the provider's connection string for Neon. Add it as `DATABASE_URL`.
5. Add all required environment variables listed below. Set `BASE_URL` and OAuth callback URL to your actual `https://...onrender.com` address.
6. Deploy and check `https://YOUR-SERVICE.onrender.com/api/health`.

### Required Render environment variables

- `NODE_ENV` = `production`
- `DATABASE_URL` = PostgreSQL connection string
- `SESSION_SECRET` = long random secret (at least 32 random characters)
- `BASE_URL` = full Render URL
- `SMTP_HOST`, `SMTP_PORT` (usually 587), `SMTP_SECURE` (`false` for 587), `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`

### Durable video storage (required before public launch)

Create a Cloudflare R2 bucket and API token with read/write access to that bucket. Configure a public bucket/custom domain for playback, then set:
- `S3_ENDPOINT` = `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`
- `S3_REGION` = `auto`
- `S3_BUCKET` = bucket name
- `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` = R2 credentials
- `S3_PUBLIC_URL` = public base URL for the bucket (no trailing slash)

If R2 is not configured, uploaded files use local storage and are not durable on Render.

### Google login

In Google Cloud Console create an OAuth Client ID (Web application). Add the exact authorized redirect URI:
`https://YOUR-SERVICE.onrender.com/auth/google/callback`
Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_CALLBACK_URL` in Render.

### Microsoft and shared FOG ID

Microsoft login and central FOG ID are not active in this release. To enable them, implement and test an OIDC authorization-code flow against a Microsoft Entra app registration and your actual FOG ID identity provider. Never point the buttons at an unverified login endpoint or collect Microsoft passwords yourself.

## Current limitations (read before calling it production)

- No live streaming.
- No automatic video transcoding, adaptive bitrate, captions generation, or CDN integration.
- Microsoft OAuth and FOG ID SSO are not yet implemented; Google OAuth is optional and implemented.
- No user-facing profile editor, channel banner/avatar upload UI, notification UI, or full moderation console yet.
- Search is basic PostgreSQL text matching; recommendations are newest-first, not ML-ranked.
- Admin endpoints require an account whose `is_admin` field is set by a trusted database administrator. Do not expose admin privileges to users.
- No password reset flow, email change flow, CSRF token framework, account deletion UI, or comprehensive abuse/rate limiting. Add these and conduct a security review before accepting the public.
- The server uses a single-process application and in-memory file buffering. Scale and harden before high traffic.

This project is provided as a deployable foundation, not a claim of parity with YouTube or a security-audited enterprise service.
