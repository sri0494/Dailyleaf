# DayLeaf v2 — Dynamic (Node.js + PostgreSQL on Render)

A full-stack to-do list and schedule planner. This version uses a real PostgreSQL database so your tasks are stored in the cloud, accessible from any device, and tied to your user account.

## What's different from the static version

| Static (GitHub Pages) | Dynamic (Render) |
|---|---|
| `localStorage` — browser-only | PostgreSQL — any device, any browser |
| No user accounts | Username + email + password auth |
| No sync | Data syncs across devices via the API |
| Free forever (GitHub Pages) | Free tier on Render (see limits below) |

## Stack

- **Backend** — Node.js, Express
- **Database** — PostgreSQL (Render free tier)
- **Auth** — Sessions via `express-session` + `connect-pg-simple`
- **Passwords** — Hashed with `bcryptjs` (12 rounds)
- **Frontend** — Vanilla HTML/CSS/JS, no build step

## File structure

```
server.js             → Express server (all API routes)
package.json
render.yaml           → One-click Render Blueprint
.env.example          → Copy to .env for local dev
public/
  index.html          → Main planner app
  dashboard.html      → Progress / analytics page
  login.html          → Auth page (login + register)
  style.css           → Shared design tokens
```

## Deploy to Render (recommended — one click)

1. Push this folder to a GitHub repository.
2. Go to [render.com](https://render.com) → **New → Blueprint**.
3. Connect your GitHub repo.
4. Render reads `render.yaml` and automatically creates:
   - A free **Web Service** running `node server.js`
   - A free **PostgreSQL** database
   - Injects `DATABASE_URL` and a random `SESSION_SECRET` automatically
5. Click **Apply**. Wait ~3 minutes for the build and DB initialization.
6. Visit the URL Render gives you → you'll see the login page.

> **Render free tier limits** — Web service spins down after 15 minutes of inactivity; the next request takes ~30 seconds to wake up. Free PostgreSQL expires after **90 days** (you must recreate it, but you can export your data first using the "Export backup" button in Settings).

## Deploy manually (without the Blueprint)

1. Push to GitHub.
2. Render → **New → Web Service** → connect repo → set:
   - **Build Command:** `npm install`
   - **Start Command:** `node server.js`
3. Render → **New → PostgreSQL** → create a free instance.
4. In the web service's **Environment** tab, add:
   - `DATABASE_URL` → paste the **Internal Database URL** from your PostgreSQL instance
   - `SESSION_SECRET` → any long random string (e.g. run `openssl rand -hex 32`)
   - `NODE_ENV` → `production`
5. Deploy.

## Local development

```bash
# 1. Install dependencies
npm install

# 2. Copy env template
cp .env.example .env
# Edit .env — set DATABASE_URL to your local PostgreSQL instance

# 3. Start dev server (auto-restarts on changes)
npm run dev

# 4. Open http://localhost:3000
```

You need a local PostgreSQL instance running. Tables are created automatically on first start.

## API reference

All endpoints require the user to be logged in (session cookie), except the auth endpoints.

| Method | Path | Description |
|---|---|---|
| POST | `/api/auth/register` | Create account |
| POST | `/api/auth/login` | Log in |
| POST | `/api/auth/logout` | Log out |
| GET  | `/api/auth/me` | Current user (auth check) |
| GET  | `/api/data` | All lists + tasks (initial load) |
| POST | `/api/lists` | Create list |
| DELETE | `/api/lists/:id` | Delete list (cascades tasks) |
| POST | `/api/tasks` | Create task |
| PUT  | `/api/tasks/:id` | Update task (handles recurrence on complete) |
| DELETE | `/api/tasks/:id` | Delete task |
| POST | `/api/subtasks` | Add subtask |
| PUT  | `/api/subtasks/:id` | Update subtask (text or done) |
| DELETE | `/api/subtasks/:id` | Delete subtask |
