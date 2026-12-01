import './config';
import fs from 'fs';
import path from 'path';
import net from 'net';
import http from 'http';
import https from 'https';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { pool } from './db';
import auth from './routes/auth';
import salons from './routes/salons';
import staff from './routes/staff';
import services from './routes/services';
import sales from './routes/sales';
import appointments from './routes/appointments';
import attendance from './routes/attendance';
import clients from './routes/clients';
import dashboard from './routes/dashboard';
import expenses from './routes/expenses';
import inventory from './routes/inventory';
import ledger from './routes/ledger';
import purchases from './routes/purchases';
import reports from './routes/reports';
import salary from './routes/salary';
import maintenance from './routes/maintenance';
import zkteco from './routes/zkteco';
import paymentAccounts from './routes/paymentAccounts';
import { securityLock } from './middleware/securityLock';

export const app = express();
app.use(helmet());
app.use(cors({ origin: process.env.NODE_ENV === 'production' ? process.env.FRONTEND_URL : /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/ }));
app.use(express.json({ limit: '10mb' }));
app.use('/iclock', express.text({ type: '*/*' }));
app.use('/api/zkteco/iclock', express.text({ type: '*/*' }));
app.use(express.text({ type: 'text/plain' }));
// Safe auto-migration on startup to ensure all tables & columns exist
const runMigration = async () => {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS public.payment_accounts (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          salon_id UUID NOT NULL REFERENCES public.salons(id) ON DELETE CASCADE,
          account_name TEXT NOT NULL,
          account_title TEXT,
          account_number TEXT,
          iban TEXT,
          type TEXT DEFAULT 'BANK',
          is_active BOOLEAN DEFAULT true,
          created_at TIMESTAMPTZ DEFAULT now(),
          updated_at TIMESTAMPTZ DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_payment_accounts_salon_id ON public.payment_accounts(salon_id);
      ALTER TABLE public.sales ADD COLUMN IF NOT EXISTS payment_account_id UUID REFERENCES public.payment_accounts(id) ON DELETE SET NULL;
      ALTER TABLE public.sales ADD COLUMN IF NOT EXISTS payment_breakdown TEXT;
      ALTER TABLE public.expenses ADD COLUMN IF NOT EXISTS payment_method TEXT DEFAULT 'CASH';
      ALTER TABLE public.expenses ADD COLUMN IF NOT EXISTS payment_account_id UUID REFERENCES public.payment_accounts(id) ON DELETE SET NULL;
      ALTER TABLE public.expenses ADD COLUMN IF NOT EXISTS payment_breakdown TEXT;
      ALTER TABLE public.salary_deductions ADD COLUMN IF NOT EXISTS payment_method TEXT DEFAULT 'CASH';
      ALTER TABLE public.salary_deductions ADD COLUMN IF NOT EXISTS payment_account_id UUID REFERENCES public.payment_accounts(id) ON DELETE SET NULL;
    `);
    console.log('[DB] Auto-migration check completed.');
    return { ok: true };
  } catch (err: any) {
    console.error('[DB] Auto-migration error:', err.message);
    return { ok: false, error: err.message };
  }
};
runMigration();

app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    const mig = await runMigration();
    res.json({
      status: 'ok',
      version: 'v2-multi-payment',
      environment: process.env.NODE_ENV,
      database: process.env.NODE_ENV === 'production' ? 'configured' : 'thrive_local',
      migration: mig.ok ? 'success' : mig.error
    });
  } catch { res.status(503).json({ status: 'database unavailable' }); }
});
if (process.env.NODE_ENV === 'production') app.use(securityLock);
for (const [name, router] of Object.entries({ 
  auth, salons, staff, services, sales, appointments, attendance, clients, 
  dashboard, expenses, inventory, ledger, purchases, reports, salary, maintenance, zkteco,
  'payment-accounts': paymentAccounts
})) {
  app.use(`/api/${name}`, router);
}
// Direct ADMS route for standalone ZKTeco machines sending directly to /iclock
app.use('/iclock', (req, res, next) => {
  if (process.env.NODE_ENV !== 'production') {
    console.log(`[ZKTeco HTTP] ${req.method} ${req.originalUrl} from ${req.ip}`);
  }
  req.url = '/iclock' + req.url;
  zkteco(req, res, next);
});
app.use((req, res) => {
  if (req.originalUrl.includes('iclock') || req.originalUrl.includes('zkteco')) {
    console.warn(`[ZKTeco 404] ${req.method} ${req.originalUrl} from ${req.ip}`);
  }
  res.status(404).json({ message: 'Endpoint not found' });
});
app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(error.message);
  res.status(500).json({ message: 'Internal server error' });
});
const port = Number(process.env.PORT || 3000);
const localDir = path.resolve(__dirname, '../../.local');
const keyPath = path.join(localDir, 'local-key.pem');
const certPath = path.join(localDir, 'local-cert.pem');

if (process.env.NODE_ENV !== 'production' && fs.existsSync(keyPath) && fs.existsSync(certPath)) {
  const httpServer = http.createServer(app);
  const httpsServer = https.createServer(
    { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) },
    app
  );

  httpsServer.on('tlsClientError', (err, tlsSocket) => {
    console.warn(`[HTTPS tlsClientError] from ${(tlsSocket as any).remoteAddress}: ${err.message}`);
  });
  httpServer.on('clientError', (err, socket) => {
    const rawHex = (err as any).rawPacket ? Buffer.from((err as any).rawPacket).subarray(0, 32).toString('hex') : '';
    console.warn(`[HTTP clientError] from ${(socket as any).remoteAddress}: ${err.message} | hex=${rawHex}`);
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });

  const tcpServer = net.createServer((socket) => {
    const addr = socket.remoteAddress || '';
    if (addr !== '127.0.0.1' && addr !== '::1' && addr !== '::ffff:127.0.0.1') {
      console.log(`[LAN TCP Connect] from ${addr}:${socket.remotePort}`);
    }
    socket.once('data', (chunk) => {
      socket.pause();
      if (chunk[0] === 0x16) {
        httpsServer.emit('connection', socket);
      } else {
        httpServer.emit('connection', socket);
      }
      socket.unshift(chunk);
      socket.resume();
    });
    socket.on('error', () => {});
  });

  tcpServer.listen(port, '0.0.0.0', () => console.log(`API ready at port ${port} (HTTP + HTTPS)`));
} else {
  app.listen(port, '0.0.0.0', () => console.log(`API ready at port ${port}`));
}
export default app;
