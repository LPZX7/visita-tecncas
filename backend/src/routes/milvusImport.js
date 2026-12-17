const express = require('express');
const { randomUUID } = require('crypto');
const db = require('../lib/db');
const { verifyToken, requireRole } = require('../lib/auth');
const { syncMilvusChamados } = require('../lib/milvusSync');
const { importMilvusPendingTicket } = require('../lib/milvusImportService');
const { autoImportMilvusPendentes } = require('../lib/milvusImportService');
const { buscarChamadoPorCodigo } = require('../lib/milvus');
const { ticketParentCode } = require('../lib/milvusHierarchy');
const { getMilvusCompletion } = require('../lib/milvusTicketStatus');

const router = express.Router();
router.use(verifyToken);
router.use(requireRole('analista', 'gestor'));

router.get('/', async (req, res, next) => {
  try {
    const status = req.query.status || 'pendente';
    const pendentes = await db.getMilvusPendentes(status === 'todos' ? undefined : status);
    res.json(pendentes);
  } catch (err) {
    next(err);
  }
});

router.get('/historico', async (req, res, next) => {
  try {
    res.json(await db.getMilvusSyncRuns());
  } catch (err) {
    next(err);
  }
});

router.post('/sync', async (req, res, next) => {
  const run = { id: randomUUID(), iniciado_em: new Date().toISOString(), status: 'executando' };
  try {
    await db.saveMilvusSyncRun(run);
    const result = await syncMilvusChamados();
    await db.saveMilvusSyncRun({ ...run, terminado_em: new Date().toISOString(), status: 'sucesso', resultado: result });
    res.json(result);
  } catch (err) {
    await db.saveMilvusSyncRun({ ...run, terminado_em: new Date().toISOString(), status: 'falha', erro: 'Falha na consulta ou importação do Milvus.' }).catch(() => {});
    res.status(err.expose ? err.statusCode || 502 : 502).json({ error: err.expose ? err.message : 'Não foi possível sincronizar o Milvus. Consulte o histórico de integração.' });
  }
});

router.post('/importar-codigo/:codigo', requireRole('gestor'), async (req, res, next) => {
  try {
    const codigo = String(req.params.codigo || '').trim();
    if (!/^\d+$/.test(codigo)) {
      return res.status(400).json({ error: 'Informe um número de chamado Milvus válido.' });
    }

    const requests = await db.getRequests();
    const existingRequest = requests.find((request) => String(request.milvus_codigo || '') === codigo);
    if (existingRequest) return res.json({ status: 'importado', request_id: existingRequest.id });

    let pendente = (await db.getMilvusPendentes()).find((ticket) => String(ticket.milvus_codigo) === codigo);
    if (pendente && pendente.status === 'importado') {
      return res.json({ status: 'importado', request_id: pendente.request_id || null });
    }

    if (!await db.reserveMilvusConsulta()) {
      return res.status(429).json({ error: 'A consulta automática está em andamento. Tente novamente depois.' });
    }

    const ticket = await buscarChamadoPorCodigo(codigo);
    if (!ticket) return res.status(404).json({ error: `O chamado #${codigo} não foi localizado no Milvus.` });
    if (ticketParentCode(ticket)) {
      return res.status(409).json({ error: `O chamado #${codigo} é filho do chamado #${ticketParentCode(ticket)}. Importe o principal.` });
    }

    const completion = getMilvusCompletion(ticket.status ?? ticket.chamado_status ?? ticket.situacao);
    if (completion === true) {
      return res.status(409).json({ error: `O chamado #${codigo} já está finalizado no Milvus.` });
    }

    if (!pendente) {
      pendente = await db.createMilvusPendente({
        milvus_codigo: codigo,
        milvus_id: ticket.id ? String(ticket.id) : null,
        assunto: ticket.assunto || null,
        descricao: ticket.descricao || ticket.descricao_html || null,
        cliente_nome: ticket.cliente || ticket.contato || null,
        cliente_email: ticket.email_conferencia || null,
        cliente_telefone: ticket.telefone || null,
        cliente_contato: ticket.contato || null,
        raw_json: JSON.stringify(ticket)
      });
    } else if (pendente.status !== 'pendente') {
      return res.status(409).json({ error: `O chamado #${codigo} já foi processado com status ${pendente.status}.` });
    }

    const imported = await autoImportMilvusPendentes({ onlyCodes: [codigo] });
    const latest = (await db.getMilvusPendentes()).find((item) => String(item.milvus_codigo) === codigo);
    const request = (await db.getRequests()).find((item) => String(item.milvus_codigo || '') === codigo);
    if (request) return res.status(201).json({ status: 'importado', request_id: request.id });

    res.status(202).json({
      status: latest?.status || 'pendente',
      mensagem: latest?.auto_observacao || 'O chamado ficou aguardando revisão para concluir a importação.',
      importados: imported.importados
    });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/importar', async (req, res, next) => {
  try {
    const pendente = await db.getMilvusPendenteById(req.params.id);
    if (!pendente) {
      return res.status(404).json({ error: 'Ticket não encontrado' });
    }
    if (pendente.status !== 'pendente') {
      return res.status(409).json({ error: 'Este ticket já foi processado' });
    }

    const importingUser = await db.getUserById(req.user.sub);
    const result = await importMilvusPendingTicket({
      pendente,
      mapping: req.body,
      actorUser: importingUser,
      automatic: false
    });
    res.status(201).json({
      ...result.request,
      orcamento_id: result.budget.id,
      motivo_identificado: result.analysis.motivo_troca,
      pecas_identificadas: result.analysis.matchedParts.map((part) => part.nome),
      plano_tecnico: result.analysis.plano_tecnico
    });
  } catch (err) {
    if (err.expose) return res.status(err.statusCode || 400).json({ error: err.message });
    next(err);
  }
});

router.post('/:id/ignorar', async (req, res, next) => {
  try {
    const pendente = await db.getMilvusPendenteById(req.params.id);
    if (!pendente) {
      return res.status(404).json({ error: 'Ticket não encontrado' });
    }
    if (pendente.status !== 'pendente') {
      return res.status(409).json({ error: 'Este ticket já foi processado' });
    }
    const updated = await db.updateMilvusPendente(pendente.id, { status: 'ignorado' });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
