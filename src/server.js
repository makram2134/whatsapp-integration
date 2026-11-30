import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import { initSocket } from './core/socket.js';
import whatsappRoutes from './routes/whatsapp.routes.js';
import crmRoutes from './routes/crm.routes.js';
import platformRoutes from './routes/platform.routes.js';
import { reconnectSavedSessions, runDueCampaigns } from './services/whatsapp.service.js';
import { runWarmupTick } from './services/warmup.service.js';
import { runGroupCreatorTick } from './services/groupcreator.service.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));
app.use('/uploads', express.static(path.join(process.cwd(), 'data', 'uploads')));

app.get('/health', (req, res) => res.json({ ok: true, service: 'whatsapp-integration', time: new Date().toISOString() }));
app.use('/api/whatsapp', whatsappRoutes);
app.use('/api/crm', crmRoutes);
app.use('/api/platform', platformRoutes);

// Campaign scheduler + warm-up runner + group creator: check every 30s for
// due campaigns (individuals + groups), warm-up exchanges, and due groups.
setInterval(() => { runDueCampaigns().catch(() => {}); runWarmupTick().catch(() => {}); runGroupCreatorTick().catch(() => {}); }, 30000);

const server = http.createServer(app);
initSocket(server, CORS_ORIGIN);

server.listen(PORT, () => {
  console.log(`WhatsApp Integration running on http://localhost:${PORT}`);
  reconnectSavedSessions().then((t) => { if (t.length) console.log('Reconnecting saved sessions:', t.join(', ')); });
});
