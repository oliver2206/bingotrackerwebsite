import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';

type WinPattern =
  | 'standard'
  | 'four_corners'
  | 'postage_stamp'
  | 'small_diamond'
  | 'plus_sign'
  | 'x_pattern'
  | 'letter_t'
  | 'letter_l'
  | 'letter_m'
  | 'letter_n'
  | 'letter_h'
  | 'letter_u'
  | 'letter_z'
  | 'outer_frame'
  | 'blackout';

interface BingoCard {
  id: string;
  serial?: string;
  name: string;
  grid: (number | null)[][];
}

interface AdminAuthRecord {
  username: string;
  salt: string;
  passwordHash: string;
}

interface ServerStore {
  cards: BingoCard[];
  calledNumbers: number[];
  winPattern: WinPattern;
  adminAuth: AdminAuthRecord | null;
}

interface PublicGameState {
  cards: BingoCard[];
  calledNumbers: number[];
  winPattern: WinPattern;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(__dirname, '.data');
const DATA_FILE = path.resolve(DATA_DIR, 'bingo-state.json');

const COLUMN_RANGES: Record<number, { min: number; max: number }> = {
  0: { min: 1, max: 15 },
  1: { min: 16, max: 30 },
  2: { min: 31, max: 45 },
  3: { min: 46, max: 60 },
  4: { min: 61, max: 75 },
};

const VALID_PATTERNS: WinPattern[] = [
  'standard',
  'four_corners',
  'postage_stamp',
  'small_diamond',
  'plus_sign',
  'x_pattern',
  'letter_t',
  'letter_l',
  'letter_m',
  'letter_n',
  'letter_h',
  'letter_u',
  'letter_z',
  'outer_frame',
  'blackout',
];

const SESSION_SECRET =
  process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim().length > 0
    ? process.env.SESSION_SECRET.trim()
    : crypto.randomBytes(32).toString('hex');

function shuffle<T>(arr: T[]): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function generateRandomGrid(): (number | null)[][] {
  const columns: number[][] = [];
  for (let col = 0; col < 5; col++) {
    const { min, max } = COLUMN_RANGES[col];
    const pool: number[] = [];
    for (let n = min; n <= max; n++) {
      pool.push(n);
    }
    columns.push(shuffle(pool).slice(0, 5));
  }

  return Array.from({ length: 5 }, (_, row) =>
    Array.from({ length: 5 }, (_, col) => {
      if (row === 2 && col === 2) return null;
      return columns[col][row];
    })
  );
}

function createStarterCards(): BingoCard[] {
  return generateBulkCards(6000, 1);
}

function generateBulkCards(count: number, startIndex: number): BingoCard[] {
  const safeCount = Math.max(1, Math.min(10000, Math.floor(count)));
  const batchId = Date.now().toString(36);
  const out: BingoCard[] = [];

  for (let i = 0; i < safeCount; i++) {
    const num = startIndex + i;
    const padded = String(num).padStart(4, '0');
    out.push({
      id: `card-${batchId}-${i}`,
      serial: `SN-${padded}`,
      name: `Card #${padded}`,
      grid: generateRandomGrid(),
    });
  }

  return out;
}

function validateCardGrid(grid: unknown): grid is (number | null)[][] {
  if (!Array.isArray(grid) || grid.length !== 5) return false;
  const seen = new Set<number>();

  for (let r = 0; r < 5; r++) {
    const row = grid[r];
    if (!Array.isArray(row) || row.length !== 5) return false;
    for (let c = 0; c < 5; c++) {
      if (r === 2 && c === 2) {
        if (row[c] !== null) return false;
        continue;
      }
      const val = row[c];
      const { min, max } = COLUMN_RANGES[c];
      if (typeof val !== 'number' || !Number.isInteger(val) || val < min || val > max) {
        return false;
      }
      if (seen.has(val)) return false;
      seen.add(val);
    }
  }
  return true;
}

function loadStore(): ServerStore {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, 'utf8');
      const parsed = JSON.parse(raw) as Partial<ServerStore>;
      if (Array.isArray(parsed.cards)) {
        const isLegacy3Starter =
          parsed.cards.length === 3 &&
          parsed.cards.every((c) => typeof c.id === 'string' && c.id.startsWith('card-starter-'));
        const isPrev50Starter =
          parsed.cards.length === 50 &&
          parsed.cards[0]?.name === 'Card #001' &&
          parsed.cards[49]?.name === 'Card #050';

        const normalizedCards = (
          isLegacy3Starter || isPrev50Starter ? createStarterCards() : parsed.cards
        ).map((c, idx) => ({
          ...c,
          serial:
            typeof c.serial === 'string' && c.serial.trim().length > 0
              ? c.serial
              : `SN-${String(idx + 1).padStart(4, '0')}`,
        }));

        return {
          cards: normalizedCards,
          calledNumbers: Array.isArray(parsed.calledNumbers)
            ? parsed.calledNumbers.filter((n) => Number.isInteger(n) && n >= 1 && n <= 75)
            : [],
          winPattern:
            parsed.winPattern && VALID_PATTERNS.includes(parsed.winPattern)
              ? parsed.winPattern
              : 'standard',
          adminAuth: parsed.adminAuth ?? null,
        };
      }
    }
  } catch {
    // Fallback to starter store
  }

  return {
    cards: createStarterCards(),
    calledNumbers: [],
    winPattern: 'standard',
    adminAuth: null,
  };
}

let store: ServerStore = loadStore();

function persistStore(): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const tmpFile = `${DATA_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(store), 'utf8');
    fs.renameSync(tmpFile, DATA_FILE);
  } catch {
    // Keep operating in memory if disk write fails
  }
}

function getPublicState(): PublicGameState {
  return {
    cards: store.cards,
    calledNumbers: store.calledNumbers,
    winPattern: store.winPattern,
  };
}

// SSE connected clients
const sseClients = new Set<Response>();

function broadcastState(): void {
  const payload = `event: state\ndata: ${JSON.stringify(getPublicState())}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function broadcastCalls(): void {
  const payload = `event: calls\ndata: ${JSON.stringify({
    calledNumbers: store.calledNumbers,
    winPattern: store.winPattern,
  })}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

// Password hashing & token helpers
function hashPassword(password: string, salt: string): string {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function constantTimeStringMatch(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function signToken(username: string): string {
  const payloadObj = {
    sub: username,
    iat: Date.now(),
    exp: Date.now() + 12 * 60 * 60 * 1000, // 12 hours
  };
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyToken(token: string): { sub: string } | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(payload)
    .digest('base64url');
  if (!constantTimeStringMatch(sig, expectedSig)) return null;

  try {
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      sub?: string;
      exp?: number;
    };
    if (!decoded.sub || typeof decoded.exp !== 'number' || Date.now() > decoded.exp) {
      return null;
    }
    return { sub: decoded.sub };
  } catch {
    return null;
  }
}

function getEnvAdminPasscode(): string | null {
  const raw = process.env.ADMIN_PASSCODE;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.trim();
  }
  return null;
}

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Admin authentication required.' });
    return;
  }
  const token = authHeader.slice(7).trim();
  const verified = verifyToken(token);
  if (!verified) {
    res.status(401).json({ error: 'Invalid or expired admin session.' });
    return;
  }
  next();
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '5mb' }));

  // Auth status
  app.get('/api/auth/status', (_req: Request, res: Response) => {
    const envPasscode = getEnvAdminPasscode();
    const envPasscodeConfigured = envPasscode !== null;
    const setupRequired = !envPasscodeConfigured && store.adminAuth === null;
    res.json({
      setupRequired,
      envPasscodeConfigured,
    });
  });

  // One-time first-run admin setup
  app.post('/api/auth/setup', (req: Request, res: Response) => {
    if (getEnvAdminPasscode() !== null || store.adminAuth !== null) {
      res.status(409).json({ error: 'Admin login is already configured.' });
      return;
    }

    const { username, password } = req.body as { username?: unknown; password?: unknown };
    if (typeof username !== 'string' || username.trim().length < 2 || username.trim().length > 40) {
      res.status(400).json({ error: 'Username must be 2–40 characters.' });
      return;
    }
    if (typeof password !== 'string' || password.length < 4 || password.length > 100) {
      res.status(400).json({ error: 'Password must be at least 4 characters.' });
      return;
    }

    const cleanUser = username.trim();
    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = hashPassword(password, salt);

    store.adminAuth = {
      username: cleanUser,
      salt,
      passwordHash,
    };
    persistStore();

    const token = signToken(cleanUser);
    res.json({ token, username: cleanUser });
  });

  // Admin login
  app.post('/api/auth/login', (req: Request, res: Response) => {
    const { username, password } = req.body as { username?: unknown; password?: unknown };
    if (typeof username !== 'string' || typeof password !== 'string') {
      res.status(400).json({ error: 'Username and password are required.' });
      return;
    }

    const cleanUser = username.trim();
    const envPasscode = getEnvAdminPasscode();

    if (envPasscode !== null) {
      const expectedUser = store.adminAuth?.username ?? 'admin';
      if (
        !constantTimeStringMatch(cleanUser, expectedUser) ||
        !constantTimeStringMatch(password, envPasscode)
      ) {
        res.status(401).json({ error: 'Invalid admin username or password.' });
        return;
      }
      const token = signToken(cleanUser);
      res.json({ token, username: cleanUser });
      return;
    }

    if (!store.adminAuth) {
      res.status(409).json({ error: 'Admin account has not been set up yet.' });
      return;
    }

    const attemptedHash = hashPassword(password, store.adminAuth.salt);
    if (
      !constantTimeStringMatch(cleanUser, store.adminAuth.username) ||
      !constantTimeStringMatch(attemptedHash, store.adminAuth.passwordHash)
    ) {
      res.status(401).json({ error: 'Invalid admin username or password.' });
      return;
    }

    const token = signToken(store.adminAuth.username);
    res.json({ token, username: store.adminAuth.username });
  });

  // Update admin credentials (requires active admin session)
  app.post('/api/auth/credentials', requireAdmin, (req: Request, res: Response) => {
    if (getEnvAdminPasscode() !== null) {
      res.status(400).json({
        error: 'Admin passcode is managed by environment secrets and cannot be changed here.',
      });
      return;
    }

    const { username, password } = req.body as { username?: unknown; password?: unknown };
    if (typeof username !== 'string' || username.trim().length < 2 || username.trim().length > 40) {
      res.status(400).json({ error: 'Username must be 2–40 characters.' });
      return;
    }
    if (typeof password !== 'string' || password.length < 4 || password.length > 100) {
      res.status(400).json({ error: 'Password must be at least 4 characters.' });
      return;
    }

    const cleanUser = username.trim();
    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = hashPassword(password, salt);

    store.adminAuth = {
      username: cleanUser,
      salt,
      passwordHash,
    };
    persistStore();

    const token = signToken(cleanUser);
    res.json({ token, username: cleanUser });
  });

  // Public state & real-time SSE stream for Home Bingo Cards
  app.get('/api/state', (_req: Request, res: Response) => {
    res.json(getPublicState());
  });

  app.get('/api/events', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    res.write(`event: state\ndata: ${JSON.stringify(getPublicState())}\n\n`);
    sseClients.add(res);

    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(keepAlive);
        sseClients.delete(res);
      }
    }, 25000);

    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
  });

  // Admin mutation endpoints (protected)
  app.post('/api/call/toggle', requireAdmin, (req: Request, res: Response) => {
    const { num } = req.body as { num?: unknown };
    if (typeof num !== 'number' || !Number.isInteger(num) || num < 1 || num > 75) {
      res.status(400).json({ error: 'Number must be an integer between 1 and 75.' });
      return;
    }

    if (store.calledNumbers.includes(num)) {
      store.calledNumbers = store.calledNumbers.filter((n) => n !== num);
    } else {
      store.calledNumbers = [...store.calledNumbers, num];
    }

    persistStore();
    broadcastCalls();
    res.json({ calledNumbers: store.calledNumbers, winPattern: store.winPattern });
  });

  app.post('/api/call/draw', requireAdmin, (_req: Request, res: Response) => {
    const calledSet = new Set(store.calledNumbers);
    const available: number[] = [];
    for (let n = 1; n <= 75; n++) {
      if (!calledSet.has(n)) available.push(n);
    }
    if (available.length > 0) {
      const picked = available[Math.floor(Math.random() * available.length)];
      store.calledNumbers = [...store.calledNumbers, picked];
      persistStore();
      broadcastCalls();
    }
    res.json({ calledNumbers: store.calledNumbers, winPattern: store.winPattern });
  });

  app.post('/api/call/undo', requireAdmin, (_req: Request, res: Response) => {
    if (store.calledNumbers.length > 0) {
      store.calledNumbers = store.calledNumbers.slice(0, -1);
      persistStore();
      broadcastCalls();
    }
    res.json({ calledNumbers: store.calledNumbers, winPattern: store.winPattern });
  });

  app.post('/api/call/clear', requireAdmin, (_req: Request, res: Response) => {
    store.calledNumbers = [];
    persistStore();
    broadcastCalls();
    res.json({ calledNumbers: store.calledNumbers, winPattern: store.winPattern });
  });

  app.post('/api/pattern', requireAdmin, (req: Request, res: Response) => {
    const { winPattern } = req.body as { winPattern?: unknown };
    if (typeof winPattern !== 'string' || !VALID_PATTERNS.includes(winPattern as WinPattern)) {
      res.status(400).json({ error: 'Invalid win pattern.' });
      return;
    }
    store.winPattern = winPattern as WinPattern;
    persistStore();
    broadcastCalls();
    res.json({ calledNumbers: store.calledNumbers, winPattern: store.winPattern });
  });

  app.post('/api/cards', requireAdmin, (req: Request, res: Response) => {
    const { name, serial, grid } = req.body as {
      name?: unknown;
      serial?: unknown;
      grid?: unknown;
    };
    if (typeof name !== 'string' || name.trim().length === 0 || name.trim().length > 60) {
      res.status(400).json({ error: 'Card name must be 1–60 characters.' });
      return;
    }
    if (
      serial !== undefined &&
      (typeof serial !== 'string' || serial.trim().length > 30)
    ) {
      res.status(400).json({ error: 'Serial number must be 30 characters or fewer.' });
      return;
    }
    if (!validateCardGrid(grid)) {
      res.status(400).json({ error: 'Invalid 5x5 Bingo card numbers.' });
      return;
    }

    const nextSerialNum = store.cards.length + 1;
    const cleanSerial =
      typeof serial === 'string' && serial.trim().length > 0
        ? serial.trim()
        : `SN-${String(nextSerialNum).padStart(4, '0')}`;
    const newCard: BingoCard = {
      id: `card-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      serial: cleanSerial,
      name: name.trim(),
      grid,
    };
    store.cards = [...store.cards, newCard];
    persistStore();
    broadcastState();
    res.json(getPublicState());
  });

  app.put('/api/cards/:id', requireAdmin, (req: Request, res: Response) => {
    const id = req.params.id;
    const { name, serial, grid } = req.body as {
      name?: unknown;
      serial?: unknown;
      grid?: unknown;
    };
    if (typeof name !== 'string' || name.trim().length === 0 || name.trim().length > 60) {
      res.status(400).json({ error: 'Card name must be 1–60 characters.' });
      return;
    }
    if (
      serial !== undefined &&
      (typeof serial !== 'string' || serial.trim().length === 0 || serial.trim().length > 30)
    ) {
      res.status(400).json({ error: 'Serial number must be 1–30 characters.' });
      return;
    }
    if (!validateCardGrid(grid)) {
      res.status(400).json({ error: 'Invalid 5x5 Bingo card numbers.' });
      return;
    }

    const exists = store.cards.some((c) => c.id === id);
    if (!exists) {
      res.status(404).json({ error: 'Card not found.' });
      return;
    }

    store.cards = store.cards.map((c) =>
      c.id === id
        ? {
            ...c,
            name: name.trim(),
            serial:
              typeof serial === 'string' && serial.trim().length > 0
                ? serial.trim()
                : c.serial,
            grid,
          }
        : c
    );
    persistStore();
    broadcastState();
    res.json(getPublicState());
  });

  app.post('/api/cards/:id/randomize', requireAdmin, (req: Request, res: Response) => {
    const id = req.params.id;
    const exists = store.cards.some((c) => c.id === id);
    if (!exists) {
      res.status(404).json({ error: 'Card not found.' });
      return;
    }

    store.cards = store.cards.map((c) =>
      c.id === id ? { ...c, grid: generateRandomGrid() } : c
    );
    persistStore();
    broadcastState();
    res.json(getPublicState());
  });

  app.post('/api/cards/:id/duplicate', requireAdmin, (req: Request, res: Response) => {
    const id = req.params.id;
    const target = store.cards.find((c) => c.id === id);
    if (!target) {
      res.status(404).json({ error: 'Card not found.' });
      return;
    }

    const nextSerialNum = store.cards.length + 1;
    const copy: BingoCard = {
      id: `card-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      serial: `SN-${String(nextSerialNum).padStart(4, '0')}`,
      name: `${target.name} (Copy)`,
      grid: target.grid.map((row) => [...row]),
    };
    store.cards = [...store.cards, copy];
    persistStore();
    broadcastState();
    res.json(getPublicState());
  });

  app.delete('/api/cards', requireAdmin, (_req: Request, res: Response) => {
    store.cards = [];
    persistStore();
    broadcastState();
    res.json(getPublicState());
  });

  app.delete('/api/cards/:id', requireAdmin, (req: Request, res: Response) => {
    const id = req.params.id;
    store.cards = store.cards.filter((c) => c.id !== id);
    persistStore();
    broadcastState();
    res.json(getPublicState());
  });

  app.post('/api/cards/bulk', requireAdmin, (req: Request, res: Response) => {
    const { mode, count } = req.body as { mode?: unknown; count?: unknown };
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 10000) {
      res.status(400).json({ error: 'Count must be between 1 and 10,000.' });
      return;
    }
    if (mode !== 'append' && mode !== 'replace') {
      res.status(400).json({ error: 'Mode must be append or replace.' });
      return;
    }

    if (mode === 'replace') {
      store.cards = generateBulkCards(count, 1);
    } else {
      const nextIndex = store.cards.length + 1;
      const maxAllowed = Math.max(0, 10000 - store.cards.length);
      if (maxAllowed === 0) {
        res.status(400).json({ error: 'Maximum of 10,000 cards reached.' });
        return;
      }
      store.cards = [...store.cards, ...generateBulkCards(Math.min(count, maxAllowed), nextIndex)];
    }

    persistStore();
    broadcastState();
    res.json(getPublicState());
  });

  app.post('/api/cards/import', requireAdmin, (req: Request, res: Response) => {
    const { mode, cards: rawCards } = req.body as {
      mode?: unknown;
      cards?: unknown;
    };

    if (mode !== 'append' && mode !== 'replace') {
      res.status(400).json({ error: 'Mode must be append or replace.' });
      return;
    }

    if (!Array.isArray(rawCards) || rawCards.length === 0 || rawCards.length > 10000) {
      res.status(400).json({ error: 'Import must include between 1 and 10,000 cards.' });
      return;
    }

    const batchId = Date.now().toString(36);
    const startOffset = mode === 'append' ? store.cards.length : 0;
    const validCards: BingoCard[] = [];

    for (let i = 0; i < rawCards.length; i++) {
      const item = rawCards[i] as { name?: unknown; serial?: unknown; grid?: unknown };
      if (!item || !validateCardGrid(item.grid)) {
        res.status(400).json({ error: `Imported card at index ${i} has an invalid 5x5 grid.` });
        return;
      }

      const num = startOffset + validCards.length + 1;
      const padded = String(num).padStart(4, '0');
      const cleanName =
        typeof item.name === 'string' && item.name.trim().length > 0 && item.name.trim().length <= 60
          ? item.name.trim()
          : `Card #${padded}`;
      const cleanSerial =
        typeof item.serial === 'string' &&
        item.serial.trim().length > 0 &&
        item.serial.trim().length <= 30
          ? item.serial.trim()
          : `SN-${padded}`;

      validCards.push({
        id: `pdf-${batchId}-${i}`,
        serial: cleanSerial,
        name: cleanName,
        grid: item.grid,
      });
    }

    if (mode === 'replace') {
      store.cards = validCards;
    } else {
      const maxAllowed = Math.max(0, 10000 - store.cards.length);
      if (maxAllowed === 0) {
        res.status(400).json({ error: 'Maximum of 10,000 cards reached.' });
        return;
      }
      store.cards = [...store.cards, ...validCards.slice(0, maxAllowed)];
    }

    persistStore();
    broadcastState();
    res.json(getPublicState());
  });

  app.post('/api/cards/reset-starter', requireAdmin, (_req: Request, res: Response) => {
    store.cards = createStarterCards();
    persistStore();
    broadcastState();
    res.json(getPublicState());
  });

  // Vite dev middleware or static dist serving
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  const PORT = Number(process.env.PORT) || 3000;
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Bingo Card Checker running on http://localhost:${PORT}`);
  });
}

startServer();
