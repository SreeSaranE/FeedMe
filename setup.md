### 1. Supabase Values (used in root `.env` and `mobile/.env`) - Complete

1. Go to [supabase.com](https://supabase.com) -> **New Project** -> pick **Singapore** region -> set a strong database password (save it).
2. **`SUPABASE_URL` / `EXPO_PUBLIC_SUPABASE_URL`**:
   - Open **Project Settings -> Data API** (or **API**).
   - Copy **Project URL** (`https://<project-ref>.supabase.co`).
3. **`EXPO_PUBLIC_SUPABASE_ANON_KEY`** (`mobile/.env` only):
   - Open **Project Settings -> API Keys** (or **API**).
   - Copy the **`anon` / `publishable`** public key.
4. **`SUPABASE_SERVICE_ROLE_KEY`** (root `.env` / Render only — never put in `mobile/.env`):
   - Same **Project Settings -> API Keys** page.
   - Reveal and copy the **`service_role` / `secret`** key.
5. **`DATABASE_URL`** (Render production only; local Docker auto-configures Postgres):
   - Click **Connect** (top bar) -> select **Transaction pooler** (port `6543`) -> copy the URI:
     `postgresql://postgres.<project-ref>:<YOUR_DB_PASSWORD>@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres`
   - Replace `[YOUR-PASSWORD]` with the database password from step 1 (URL-encode special characters like `@` -> `%40`).
6. Enable Auth providers in **Authentication -> Sign In / Providers**:
   - **Email**: Enabled by default.
     - *(Local dev / Expo Go)*: Toggle **Confirm email** **OFF** and save so sign-up signs in immediately without needing a confirmation link.
   - **Google**: Toggle ON and paste the Web Client ID + Web Client Secret from Step 3 below.
7. Configure Auth redirects in **Authentication -> URL Configuration** *(required if **Confirm email** is left ON)*:
   - **Site URL**: Change from `http://localhost:3000` to `feedme://` (or your web domain if hosting a web frontend).
   - **Redirect URLs**: Add `feedme://**` (and `exp://**` if testing redirects in Expo Go).
   - *(Note: Some email clients prefetch confirmation links and consume the single-use token, causing `otp_expired` on click. If that happens, check **Authentication -> Users** — the account may already be confirmed and ready to sign in.)*

---

### 2. AI API Gateway Values (root `.env` / Render only) - Complete

1. **`AI_BASE_URL`**: Keep `https://api-manager-backend-y7n5.onrender.com/v1`.
2. **`AI_MODEL`**: Keep `fast-model`.
3. **`AI_API_KEY`**:
   - Log in to your Noun-API admin dashboard (`api-manager-backend-y7n5.onrender.com`).
   - Create an Application/Client API key for FeedMe and copy the generated key (`am_...`).

---

### 3. Google OAuth Value (`EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID` in `mobile/.env`) - Complete

*(Optional if you only test Email/Password in Expo Go; required for Google Sign-In.)*

1. Go to [console.cloud.google.com](https://console.cloud.google.com) -> select or create a project.
2. Open **APIs & Services -> OAuth consent screen** -> choose **External** -> fill app name (`FeedMe`) and support email -> save.
3. Open **APIs & Services -> Credentials -> Create Credentials -> OAuth client ID**:
   - **Web application**:
     - Under **Authorized redirect URIs**, add: `https://<your-project-ref>.supabase.co/auth/v1/callback`
     - Create -> copy **Client ID** -> set as `EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID` in `mobile/.env`, and paste both **Client ID** and **Client Secret** into Supabase **Authentication -> Providers -> Google**.
   - **Android** (required for native EAS/dev builds):
     - Package name: `skurd.feedme`
     - SHA-1 fingerprint: run `eas credentials` (or `keytool -list -v -keystore ...` for local debug keystore).

---

### 4. Backend Local & Security Values (root `.env`)

1. **`CRON_SECRET`**: Generate a random 32-byte hex string locally:
   ```bash
   openssl rand -hex 32
   ```
   *(On Render, `render.yaml` auto-generates this via `generateValue: true`.)*
2. **`API_PORT`**: Set `8001` locally if port `8000` is occupied (default `8000`).
3. **`FRONTEND_ORIGINS`**:
   - Local: `http://localhost:8081,http://localhost:3000`
   - Production: Leave empty for mobile-only, or set your future Vercel URL (`https://feedme.vercel.app`).
4. **Local Docker-only defaults** (leave unchanged in root `.env`):
   - `ENVIRONMENT=development`, `DATABASE_SSL=false`, `DATABASE_POOLER=false`, `POSTGRES_USER=feedme`, `POSTGRES_PASSWORD=feedme`, `POSTGRES_DB=feedme`, `MAX_DAILY_AI_SUMMARIES=500`.

---

### 5. Mobile API URL (`EXPO_PUBLIC_API_BASE_URL` in `mobile/.env`)

- **Local physical Android phone** (same Wi-Fi as your PC):
  1. Run `ip -4 addr` on Linux and find your LAN IP (e.g., `192.168.1.42`).
  2. Set `EXPO_PUBLIC_API_BASE_URL=http://192.168.1.42:8001`.
- **Android Emulator**: `http://10.0.2.2:8001`.
- **Production (Render)**: `https://<your-service>.onrender.com`.

---

### 6. Apply & Restart

- **Backend**:
  ```bash
  cp .env.example .env   # fill values above
  sudo docker compose up -d --build
  sudo docker compose exec api python -m app.db.seed
  ```
- **Mobile**:
  ```bash
  cp mobile/.env.example mobile/.env   # fill EXPO_PUBLIC_* values above
  cd mobile && npx expo start -c
  ```