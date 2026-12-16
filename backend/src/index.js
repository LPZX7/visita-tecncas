require('dotenv').config();
const path = require('path');
const fs = require('fs');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const routes = require('./routes');
const { initDb } = require('./lib/db');
const { syncMilvusChamados, syncMilvusClientes, verifyNextMilvusRequest } = require('./lib/milvusSync');
const { saveMilvusSyncRun } = require('./lib/db');
const { randomUUID } = require('crypto');

const isProduction = process.env.NODE_ENV === 'production';
if (isProduction && (!process.env.JWT_SECRET || process.env.JWT_SECRET === 'change-me-in-production')) {
  throw new Error('JWT_SECRET forte é obrigatório em produção.');
}
if (!process.env.JWT_SECRET) {
  console.warn('[aviso] JWT_SECRET não definido no .env — usando um valor padrão inseguro. Configure JWT_SECRET antes de ir para produção.');
}

const allowedOrigins = (process.env.CORS_ORIGIN || 'http://localhost:5183,http://localhost:3000')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

const app = express();
app.set('trust proxy', 1);
app.use(helmet({
  // The public TV agenda is intentionally embedded by the Milvus dashboard
  // and TV-mode hosts. Keep framing protections on every other page.
  xFrameOptions: false,
  crossOriginResourcePolicy: false,
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
      imgSrc: ["'self'", 'data:', 'https:'],
      connectSrc: ["'self'", 'https://viacep.com.br'],
      frameSrc: ['https://www.google.com'],
      frameAncestors: [
        (req) => req.path === '/agenda/tv' || req.path === '/agenda/tv/'
          ? "'self' https://app.milvus.com.br https://modotv.milvus.com.br"
          : "'self'"
      ]
    }
  }
}));
app.use((req, res, next) => {
  if (req.path !== '/agenda/tv' && req.path !== '/agenda/tv/') {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  }
  next();
});
app.use(express.json({ limit: '1mb' }));

app.get('/health', (req, res) => res.json({ ok: true }));

app.use('/api', (req, res, next) => {
  const selfOrigin = `${req.protocol}://${req.get('host')}`;
  cors({
    origin(origin, callback) {
      if (!origin || origin === selfOrigin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      callback(new Error('Origem não permitida pelo CORS'));
    }
  })(req, res, next);
}, routes);

const frontendDist = path.resolve(__dirname, '../../frontend/dist');
if (fs.existsSync(frontendDist)) {
  app.use(express.static(frontendDist));
  app.get(/.*/, (req, res) => {
    res.sendFile(path.join(frontendDist, 'index.html'));
  });
}

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Erro interno do servidor' });
});

const port = process.env.PORT || 4100;

(async () => {
  try {
    await initDb();
    app.listen(port, () => {
      console.log(`Backend running on http://localhost:${port}`);
    });

    if (process.env.MILVUS_API_TOKEN) {
      const runMilvusSync = async () => {
        const run = { id: randomUUID(), iniciado_em: new Date().toISOString(), status: 'executando' };
        try {
          await saveMilvusSyncRun(run);
          const r = await syncMilvusChamados();
          await saveMilvusSyncRun({ ...run, status: 'sucesso', terminado_em: new Date().toISOString(), resultado: r });
            if (r.novos > 0 || r.importados_automaticamente > 0) {
              console.log(`[milvus] ${r.novos} novo(s), ${r.importados_automaticamente} importado(s) automaticamente e ${r.aguardando_revisao} aguardando revisão.`);
            }
        } catch (err) {
          console.error('[milvus] Falha na sincronização:', err.message);
          await saveMilvusSyncRun({ ...run, status: 'falha', terminado_em: new Date().toISOString(), erro: 'Falha na consulta ou importação do Milvus.' }).catch(() => {});
        }
      };

      const runMilvusClientSync = async () => {
        try {
          const r = await syncMilvusClientes();
          console.log(`[milvus-clientes] ${r.encontrados} recebido(s), ${r.novos} criado(s), ${r.atualizados} atualizado(s), ${r.ignorados} ignorado(s), ${r.localizacoes} com localização, ${r.filiais_novas} endereço(s) criado(s) e ${r.filiais_atualizadas} atualizado(s).`);
        } catch (err) {
          console.error('[milvus-clientes] Falha na sincronização:', err.message);
        }
      };

      let syncTicks = 0;
      let working = false;
      const runAutomaticCycle = async () => {
        if (working) return;
        working = true;
        try {
          syncTicks++;
          if (syncTicks % 3 === 0) await verifyNextMilvusRequest();
          else await runMilvusSync();
        } catch (err) {
          console.error('[milvus] Falha na verificação automática:', err.message);
        } finally {
          working = false;
        }
      };
      runMilvusClientSync().then(runAutomaticCycle);
      setInterval(runAutomaticCycle, 75 * 1000);
      setInterval(runMilvusClientSync, 6 * 60 * 60 * 1000);
    }

  } catch (err) {
    console.error('Falha ao inicializar o banco de dados:', err);
    process.exit(1);
  }
})();
