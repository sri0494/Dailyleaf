'use strict';

const express    = require('express');
const session    = require('express-session');
const PgSession  = require('connect-pg-simple')(session);
const { Pool }   = require('pg');
const bcrypt     = require('bcryptjs');
const path       = require('path');
const fs         = require('fs');

// Auto-detect whether HTML files are in public/ or root (flat deploy)
const PUBLIC_DIR = fs.existsSync(path.join(__dirname, 'public', 'index.html'))
  ? path.join(__dirname, 'public')
  : __dirname;
console.log('Serving static from:', PUBLIC_DIR);

const app  = express();
const PORT = process.env.PORT || 3000;

// ─── Database pool ────────────────────────────────────────────────────────────
// IMPORTANT: Use the External Database URL from your Render PostgreSQL dashboard.
// Internal URLs (dpg-xxx-a, no domain suffix) only resolve inside Render's private
// network and can fail during cold-starts / cross-region deploys.
// → Render dashboard → PostgreSQL service → Connections → External Database URL
// → Paste it into the web service's Environment tab as DATABASE_URL
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
  connectionTimeoutMillis: 10000,
  idleTimeoutMillis:       30000,
  max: 5
});

// Print a masked URL on startup so you can see exactly what value is being used.
const dbUrl = process.env.DATABASE_URL || '';
if (!dbUrl) {
  console.error('\u2717 DATABASE_URL is not set.');
  console.error('  → Render dashboard → PostgreSQL → Connections → External Database URL');
  console.error('  → Paste it into Web Service → Environment → DATABASE_URL');
  process.exit(1);
}
const maskedUrl = dbUrl.replace(/:([^@]+)@/, ':****@');
console.log('Connecting to:', maskedUrl);

// Verify the connection on startup so bad URLs give a clear error immediately.
pool.connect()
  .then(client => { client.release(); console.log('\u2713 Database connected'); })
  .catch(err => {
    console.error('\u2717 Database connection failed:', err.message);
    console.error('  Current DATABASE_URL:', maskedUrl);
    console.error('  Make sure you used the External Database URL (full hostname with domain).');
    console.error('  Example: postgresql://user:pass@dpg-xxx.oregon-postgres.render.com/dayleaf');
    process.exit(1);
  });

// ─── SQL helpers ──────────────────────────────────────────────────────────────
const TASK_COLS = `
  t.id,
  t.list_id        AS "listId",
  t.title,
  t.notes,
  t.due::text      AS due,
  SUBSTRING(t.due_time::text, 1, 5) AS "dueTime",
  t.priority,
  t.starred,
  t.recurrence,
  t.completed,
  t.completed_at   AS "completedAt",
  t.reminder_notified AS "reminderNotified",
  t.created_at     AS "createdAt",
  COALESCE(
    json_agg(
      json_build_object('id', s.id, 'text', s.text, 'done', s.done, 'position', s.position)
      ORDER BY s.position, s.created_at
    ) FILTER (WHERE s.id IS NOT NULL),
    '[]'::json
  ) AS subtasks`;

async function getAllTasks(userId) {
  const r = await pool.query(
    `SELECT ${TASK_COLS}
     FROM tasks t LEFT JOIN subtasks s ON s.task_id = t.id
     WHERE t.user_id = $1 GROUP BY t.id ORDER BY t.created_at DESC`,
    [userId]
  );
  return r.rows;
}

async function getAllLists(userId) {
  const r = await pool.query(
    'SELECT id, name, color, position FROM user_lists WHERE user_id = $1 ORDER BY position, id',
    [userId]
  );
  return r.rows;
}

function advanceDate(dateStr, recurrence) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  if (recurrence === 'daily')   dt.setDate(dt.getDate() + 1);
  else if (recurrence === 'weekly')  dt.setDate(dt.getDate() + 7);
  else if (recurrence === 'monthly') dt.setMonth(dt.getMonth() + 1);
  const yy = dt.getFullYear();
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

// ─── Init DB ──────────────────────────────────────────────────────────────────
async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id            SERIAL PRIMARY KEY,
      username      VARCHAR(50)  UNIQUE NOT NULL,
      email         VARCHAR(255) UNIQUE NOT NULL,
      password_hash VARCHAR(255) NOT NULL,
      created_at    TIMESTAMPTZ  DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS user_lists (
      id         SERIAL PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name       VARCHAR(100) NOT NULL,
      color      VARCHAR(20)  NOT NULL DEFAULT '#3654A6',
      position   INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id                SERIAL PRIMARY KEY,
      user_id           INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      list_id           INTEGER NOT NULL REFERENCES user_lists(id) ON DELETE CASCADE,
      title             VARCHAR(500) NOT NULL,
      notes             TEXT NOT NULL DEFAULT '',
      due               DATE,
      due_time          TIME,
      priority          VARCHAR(10)  NOT NULL DEFAULT 'none',
      starred           BOOLEAN NOT NULL DEFAULT FALSE,
      recurrence        VARCHAR(20)  NOT NULL DEFAULT 'none',
      completed         BOOLEAN NOT NULL DEFAULT FALSE,
      completed_at      TIMESTAMPTZ,
      reminder_notified BOOLEAN NOT NULL DEFAULT FALSE,
      created_at        TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS subtasks (
      id         SERIAL PRIMARY KEY,
      task_id    INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      text       VARCHAR(500) NOT NULL,
      done       BOOLEAN NOT NULL DEFAULT FALSE,
      position   INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  console.log('✓ Database tables ready');
}

// ─── Middleware ───────────────────────────────────────────────────────────────
app.use(express.json());

app.use(session({
  store: new PgSession({
    pool,
    createTableIfMissing: true,
    // Log session-store errors without crashing the process.
    errorLog: (err) => console.error('Session store error:', err.message)
  }),
  secret: process.env.SESSION_SECRET || 'dev-secret-please-change',
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge:   7 * 24 * 60 * 60 * 1000, // 7 days
    httpOnly: true,
    secure:   process.env.NODE_ENV === 'production',
    sameSite: 'lax'
  }
}));

app.use(express.static(PUBLIC_DIR));

// Auth guard
const auth = (req, res, next) =>
  req.session.userId ? next() : res.status(401).json({ error: 'Unauthorized' });

// ─── Auth routes ──────────────────────────────────────────────────────────────

app.post('/api/auth/register', async (req, res) => {
  const { username, email, password } = req.body || {};
  if (!username?.trim() || !email?.trim() || !password)
    return res.status(400).json({ error: 'Username, email and password are required' });
  if (password.length < 6)
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  try {
    const hash = await bcrypt.hash(password, 12);
    const u = await pool.query(
      'INSERT INTO users (username, email, password_hash) VALUES ($1,$2,$3) RETURNING id, username, email',
      [username.trim(), email.trim().toLowerCase(), hash]
    );
    const user = u.rows[0];
    // Seed default lists
    await pool.query(
      'INSERT INTO user_lists (user_id,name,color,position) VALUES ($1,$2,$3,0),($1,$4,$5,1)',
      [user.id, 'Work', '#3654A6', 'Personal', '#4C7A5C']
    );
    req.session.userId   = user.id;
    req.session.username = user.username;
    res.status(201).json({ user: { id: user.id, username: user.username, email: user.email } });
  } catch (err) {
    if (err.code === '23505') {
      const field = err.detail?.includes('username') ? 'Username' : 'Email';
      return res.status(409).json({ error: `${field} is already taken` });
    }
    console.error('Register:', err.message);
    res.status(500).json({ error: 'Registration failed' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password)
    return res.status(400).json({ error: 'Email and password are required' });
  try {
    const r = await pool.query('SELECT * FROM users WHERE email = $1', [email.trim().toLowerCase()]);
    const user = r.rows[0];
    if (!user || !(await bcrypt.compare(password, user.password_hash)))
      return res.status(401).json({ error: 'Invalid email or password' });
    req.session.userId   = user.id;
    req.session.username = user.username;
    res.json({ user: { id: user.id, username: user.username, email: user.email } });
  } catch (err) {
    console.error('Login:', err.message);
    res.status(500).json({ error: 'Login failed' });
  }
});

app.post('/api/auth/logout', (req, res) => {
  req.session.destroy(() => { res.clearCookie('connect.sid'); res.json({ ok: true }); });
});

app.get('/api/auth/me', auth, (req, res) => {
  res.json({ user: { id: req.session.userId, username: req.session.username } });
});

// ─── Data (full load) ─────────────────────────────────────────────────────────

app.get('/api/data', auth, async (req, res) => {
  try {
    const [lists, tasks] = await Promise.all([
      getAllLists(req.session.userId),
      getAllTasks(req.session.userId)
    ]);
    res.json({ lists, tasks });
  } catch (err) {
    console.error('Data load:', err.message);
    res.status(500).json({ error: 'Failed to load data' });
  }
});

// ─── Lists ────────────────────────────────────────────────────────────────────

app.post('/api/lists', auth, async (req, res) => {
  const { name, color } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'Name is required' });
  try {
    const pos = await pool.query(
      'SELECT COALESCE(MAX(position),-1)+1 AS n FROM user_lists WHERE user_id=$1',
      [req.session.userId]
    );
    await pool.query(
      'INSERT INTO user_lists (user_id,name,color,position) VALUES ($1,$2,$3,$4)',
      [req.session.userId, name.trim(), color || '#3654A6', pos.rows[0].n]
    );
    res.status(201).json({ lists: await getAllLists(req.session.userId) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to create list' });
  }
});

app.delete('/api/lists/:id', auth, async (req, res) => {
  try {
    const count = await pool.query(
      'SELECT COUNT(*) AS n FROM user_lists WHERE user_id=$1', [req.session.userId]
    );
    if (Number(count.rows[0].n) <= 1)
      return res.status(400).json({ error: 'Cannot delete the last list' });
    const r = await pool.query(
      'DELETE FROM user_lists WHERE id=$1 AND user_id=$2 RETURNING id',
      [req.params.id, req.session.userId]
    );
    if (!r.rowCount) return res.status(404).json({ error: 'List not found' });
    const [lists, tasks] = await Promise.all([
      getAllLists(req.session.userId),
      getAllTasks(req.session.userId)
    ]);
    res.json({ lists, tasks });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete list' });
  }
});

// ─── Tasks ────────────────────────────────────────────────────────────────────

app.post('/api/tasks', auth, async (req, res) => {
  const { listId, title, due, dueTime, priority } = req.body || {};
  if (!title?.trim()) return res.status(400).json({ error: 'Title is required' });
  if (!listId)        return res.status(400).json({ error: 'listId is required' });
  try {
    await pool.query(
      'INSERT INTO tasks (user_id,list_id,title,due,due_time,priority) VALUES ($1,$2,$3,$4,$5,$6)',
      [req.session.userId, listId, title.trim(), due || null, dueTime || null, priority || 'none']
    );
    res.status(201).json({ tasks: await getAllTasks(req.session.userId) });
  } catch (err) {
    console.error('Create task:', err.message);
    res.status(500).json({ error: 'Failed to create task' });
  }
});

app.put('/api/tasks/:id', auth, async (req, res) => {
  const t = req.body || {};
  if (!t.title?.trim()) return res.status(400).json({ error: 'Title is required' });
  try {
    // Fetch current state to detect recurrence trigger
    const curr = await pool.query(
      'SELECT completed, recurrence, due FROM tasks WHERE id=$1 AND user_id=$2',
      [req.params.id, req.session.userId]
    );
    if (!curr.rowCount) return res.status(404).json({ error: 'Task not found' });
    const prev = curr.rows[0];
    const isNewlyCompleted = Boolean(t.completed) && !prev.completed;

    await pool.query(
      `UPDATE tasks SET
         title=$3, notes=$4, list_id=$5,
         due=$6, due_time=$7, priority=$8, starred=$9,
         recurrence=$10, completed=$11,
         completed_at = CASE
           WHEN $11 AND NOT completed THEN NOW()
           WHEN NOT $11              THEN NULL
           ELSE completed_at END,
         reminder_notified=$12
       WHERE id=$1 AND user_id=$2`,
      [
        req.params.id, req.session.userId,
        t.title.trim(), t.notes || '',
        t.listId, t.due || null, t.dueTime || null,
        t.priority || 'none', Boolean(t.starred),
        t.recurrence || 'none', Boolean(t.completed),
        Boolean(t.reminderNotified)
      ]
    );

    // Create next occurrence for recurring tasks
    if (isNewlyCompleted && prev.recurrence && prev.recurrence !== 'none' && prev.due) {
      const rawDue    = prev.due instanceof Date ? prev.due.toISOString().slice(0, 10) : String(prev.due);
      const nextDue   = advanceDate(rawDue, prev.recurrence);
      const newTask   = await pool.query(
        `INSERT INTO tasks (user_id,list_id,title,notes,due,due_time,priority,starred,recurrence)
         SELECT user_id,list_id,title,notes,$2::date,due_time,priority,starred,recurrence
         FROM tasks WHERE id=$1 RETURNING id`,
        [req.params.id, nextDue]
      );
      if (newTask.rowCount) {
        await pool.query(
          'INSERT INTO subtasks (task_id,text,position) SELECT $1,text,position FROM subtasks WHERE task_id=$2',
          [newTask.rows[0].id, req.params.id]
        );
      }
    }

    res.json({ tasks: await getAllTasks(req.session.userId) });
  } catch (err) {
    console.error('Update task:', err.message);
    res.status(500).json({ error: 'Failed to update task' });
  }
});

app.delete('/api/tasks/:id', auth, async (req, res) => {
  try {
    const r = await pool.query(
      'DELETE FROM tasks WHERE id=$1 AND user_id=$2 RETURNING id',
      [req.params.id, req.session.userId]
    );
    if (!r.rowCount) return res.status(404).json({ error: 'Task not found' });
    res.json({ tasks: await getAllTasks(req.session.userId) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete task' });
  }
});

// ─── Subtasks ─────────────────────────────────────────────────────────────────

app.post('/api/subtasks', auth, async (req, res) => {
  const { taskId, text } = req.body || {};
  if (!taskId || !text?.trim()) return res.status(400).json({ error: 'taskId and text required' });
  try {
    const check = await pool.query(
      'SELECT id FROM tasks WHERE id=$1 AND user_id=$2', [taskId, req.session.userId]
    );
    if (!check.rowCount) return res.status(404).json({ error: 'Task not found' });
    const pos = await pool.query(
      'SELECT COALESCE(MAX(position),-1)+1 AS n FROM subtasks WHERE task_id=$1', [taskId]
    );
    await pool.query(
      'INSERT INTO subtasks (task_id,text,position) VALUES ($1,$2,$3)',
      [taskId, text.trim(), pos.rows[0].n]
    );
    res.status(201).json({ tasks: await getAllTasks(req.session.userId) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to add subtask' });
  }
});

app.put('/api/subtasks/:id', auth, async (req, res) => {
  const { text, done } = req.body || {};
  try {
    const r = await pool.query(
      `UPDATE subtasks st
         SET text = COALESCE($3::text,    st.text),
             done = COALESCE($4::boolean, st.done)
       FROM tasks t
       WHERE st.id=$1 AND st.task_id=t.id AND t.user_id=$2`,
      [req.params.id, req.session.userId, text ?? null, done ?? null]
    );
    if (!r.rowCount) return res.status(404).json({ error: 'Subtask not found' });
    res.json({ tasks: await getAllTasks(req.session.userId) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update subtask' });
  }
});

app.delete('/api/subtasks/:id', auth, async (req, res) => {
  try {
    const r = await pool.query(
      `DELETE FROM subtasks st USING tasks t
       WHERE st.id=$1 AND st.task_id=t.id AND t.user_id=$2`,
      [req.params.id, req.session.userId]
    );
    if (!r.rowCount) return res.status(404).json({ error: 'Subtask not found' });
    res.json({ tasks: await getAllTasks(req.session.userId) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete subtask' });
  }
});

// ─── Catchall → index (SPA fallback) ─────────────────────────────────────────
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// ─── Start ────────────────────────────────────────────────────────────────────
initDB().then(() => {
  app.listen(PORT, () => console.log(`🌿 DayLeaf → http://localhost:${PORT}`));
}).catch(err => {
  console.error('DB init failed:', err.message);
  process.exit(1);
});
