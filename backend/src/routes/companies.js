const express = require('express');
const db = require('../lib/db');
const { verifyToken, requireRole } = require('../lib/auth');
const { buscarClientePorDocumento } = require('../lib/milvus');

const router = express.Router();
router.use(verifyToken);

router.get('/', async (req, res, next) => {
  try {
    const companies = await db.getCompanies();
    if (req.user.role === 'cliente') {
      return res.json(companies.filter((c) => c.id === req.user.empresa_id));
    }
    if (req.user.role === 'tecnico') {
      const requests = await db.getRequests();
      const companyIds = new Set(requests
        .filter((request) => request.assigned_technician === req.user.sub)
        .map((request) => request.empresa_id));
      return res.json(companies.filter((company) => companyIds.has(company.id)));
    }
    res.json(companies);
  } catch (err) {
    next(err);
  }
});

router.post('/', requireRole('gestor', 'analista'), async (req, res, next) => {
  try {
    const { razao_social, nome_fantasia, cnpj, inscricao_estadual, endereco, telefone, email, responsavel, modelo_cobranca, status = 'ativo' } = req.body;
    if (!razao_social || !cnpj) {
      return res.status(400).json({ error: 'Campos obrigatórios faltando' });
    }
    let company = await db.createCompany({ razao_social, nome_fantasia, cnpj, inscricao_estadual, endereco, telefone, email, responsavel, modelo_cobranca, status });
    let milvusMessage;
    try {
      const client = await buscarClientePorDocumento(cnpj);
      const token = client?.token || client?.cliente_token;
      if (token) {
        company = await db.updateCompany(company.id, { milvus_cliente_token: token });
        milvusMessage = 'Empresa localizada e vinculada ao Milvus.';
      } else {
        milvusMessage = 'Empresa salva. O cadastro correspondente ainda não foi localizado no Milvus.';
      }
    } catch (error) {
      console.error('[milvus] Falha ao localizar empresa:', error.message);
      milvusMessage = 'Empresa salva. Não foi possível consultar o Milvus agora.';
    }
    res.status(201).json({ ...company, milvus_message: milvusMessage });
  } catch (err) {
    next(err);
  }
});

router.put('/:id', requireRole('gestor', 'analista'), async (req, res, next) => {
  try {
    const existing = await db.getCompanyById(req.params.id);
    if (!existing) {
      return res.status(404).json({ error: 'Empresa não encontrada' });
    }
    const { razao_social, nome_fantasia, cnpj, inscricao_estadual, endereco, telefone, email, responsavel, modelo_cobranca, status } = req.body;
    if (!razao_social || !cnpj) {
      return res.status(400).json({ error: 'Campos obrigatórios faltando' });
    }
    const changedDocument = String(existing.cnpj || '').replace(/\D/g, '') !== String(cnpj).replace(/\D/g, '');
    const updated = await db.updateCompany(req.params.id, { razao_social, nome_fantasia, cnpj, inscricao_estadual, endereco, telefone, email, responsavel, modelo_cobranca, status, ...(changedDocument ? { milvus_cliente_token: null } : {}) });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', requireRole('gestor'), async (req, res, next) => {
  try {
    const result = await db.deleteCompany(req.params.id);
    if (result.blocked) {
      return res.status(409).json({ error: 'Não é possível excluir: existem equipamentos, chamados ou regras vinculados a esta empresa' });
    }
    if (!result.deleted) {
      return res.status(404).json({ error: 'Empresa não encontrada' });
    }
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

module.exports = router;
