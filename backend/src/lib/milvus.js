const BASE_URL = 'https://apiintegracao.milvus.com.br/api';
const CATEGORIA_VISITA_TECNICA = 'Visita Tecnica Mirontec';
const CATEGORIA_PRIMARIA_VISITA_TECNICA = 'Catraca';
const CATEGORIA_BRACO_CATRACA = 'Braço da catraca Solto/Danificado';

function getToken() {
  return process.env.MILVUS_API_TOKEN;
}

const ticketScopes = [
  { categoria_primaria: CATEGORIA_PRIMARIA_VISITA_TECNICA, status: 'Todos' },
  { categoria_secundaria: CATEGORIA_BRACO_CATRACA, status: 'Todos' },
  { categoria_secundaria: CATEGORIA_VISITA_TECNICA, status: 'Todos' }
];
const nextTicketPages = ticketScopes.map(() => 1);
let nextTicketScope = 1;
let nextListRequestAt = 0;

function reserveMilvusListRequest() {
  if (Date.now() < nextListRequestAt) return false;
  nextListRequestAt = Date.now() + 65000;
  return true;
}

async function listarChamadosVisitaTecnica() {
  const token = getToken();
  if (!token) {
    console.warn('[milvus] MILVUS_API_TOKEN não configurado — sincronização ignorada');
    return [];
  }

  if (!reserveMilvusListRequest()) {
    const error = new Error('Aguarde um minuto antes de sincronizar novamente com o Milvus.');
    error.statusCode = 429;
    error.expose = true;
    throw error;
  }
  const scope = nextTicketScope;
  const page = nextTicketPages[scope];
  // A API documenta um intervalo superior a um minuto entre listagens.
  const res = await fetch(`${BASE_URL}/chamado/listagem?total_registros=200&pagina=${page}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: token },
    body: JSON.stringify({ filtro_body: ticketScopes[scope] })
  });
  if (!res.ok) {
    const error = new Error(res.status === 429
      ? 'O Milvus limitou a consulta. Aguarde um minuto e tente novamente.'
      : `Milvus listagem falhou (${res.status}).`);
    error.statusCode = res.status === 429 ? 429 : 502;
    error.expose = true;
    throw error;
  }
  const data = await res.json();
  if (data.status_code && Number(data.status_code) >= 400) {
    throw new Error(`Milvus listagem recusada (${data.status_code}).`);
  }
  const lastPage = Math.max(1, Number(data.meta?.paginate?.last_page) || 1);
  nextTicketPages[scope] = page < lastPage ? page + 1 : 1;
  nextTicketScope = (scope + 1) % ticketScopes.length;
  return Object.assign(Array.isArray(data.lista) ? data.lista : [], {
    consulta: { categoria: ticketScopes[scope], pagina: page, ultima_pagina: lastPage }
  });
}

async function listarClientes() {
  const token = getToken();
  if (!token) return [];

  const res = await fetch(`${BASE_URL}/cliente/busca?status=3`, {
    headers: { Authorization: token }
  });

  if (!res.ok) {
    throw new Error(`Milvus listarClientes falhou (${res.status})`);
  }

  const data = await res.json();
  return Array.isArray(data.lista) ? data.lista : [];
}

const CATEGORIA_ID_VISITA_TECNICA = 689813;

function onlyDigits(str) {
  return (str || '').replace(/\D/g, '');
}

async function buscarClientePorDocumento(cnpjCpf) {
  const token = getToken();
  if (!token || !cnpjCpf) return null;

  const documento = onlyDigits(cnpjCpf);
  if (!documento) return null;
  const res = await fetch(`${BASE_URL}/cliente/busca?documento=${documento}&status=3`, {
    headers: { Authorization: token }
  });

  if (!res.ok) throw new Error(`Milvus buscarClientePorDocumento falhou (${res.status})`);
  const data = await res.json();
  return (Array.isArray(data.lista) ? data.lista : []).find((client) => (
    onlyDigits(String(client.cnpj_cpf || client.cliente_documento || client.documento || client.cnpj || '')) === documento
    && Boolean(client.token || client.cliente_token)
  )) || null;
}

async function criarChamado({ clienteToken, assunto, descricao, email, telefone, contato, tecnicoEmail }) {
  const token = getToken();
  if (!token) return null;

  const res = await fetch(`${BASE_URL}/chamado/criar`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: token },
    body: JSON.stringify({
      cliente_id: clienteToken,
      chamado_assunto: assunto,
      chamado_descricao: descricao,
      chamado_email: email || 'contato@mirontec.com.br',
      chamado_telefone: telefone || '',
      chamado_contato: contato || 'Sistema Mirontec',
      ...(tecnicoEmail ? { chamado_tecnico: tecnicoEmail } : {}),
      chamado_categoria_primaria: CATEGORIA_PRIMARIA_VISITA_TECNICA,
      chamado_categoria_secundaria: CATEGORIA_VISITA_TECNICA,
      categoria_id: CATEGORIA_ID_VISITA_TECNICA
    })
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Milvus criarChamado falhou (${res.status}): ${text.slice(0, 200)}`);
  }
  const code = text.trim().replace(/^"|"$/g, '');
  if (!/^\d+$/.test(code)) throw new Error('Milvus não retornou um número de chamado válido.');
  return code;
}

async function buscarChamadoPorCodigo(ticketCodigo) {
  const token = getToken();
  if (!token || !ticketCodigo) return null;

  const res = await fetch(`${BASE_URL}/chamado/listagem?total_registros=50`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: token },
    body: JSON.stringify({ filtro_body: { codigo: String(ticketCodigo), status: 'Todos' } })
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Milvus buscarChamadoPorCodigo falhou (${res.status}): ${text.slice(0, 200)}`);
  }
  const data = await res.json();
  return (data.lista || []).find((ticket) => String(ticket.codigo) === String(ticketCodigo)) || null;
}

async function atualizarResponsavelChamado({ ticketCodigo, ticketId, tecnicoNome }) {
  const token = getToken();
  if (!token || !ticketCodigo) return;

  const resolvedTicketId = ticketId || (await buscarChamadoPorCodigo(ticketCodigo))?.id;
  if (!resolvedTicketId) {
    throw new Error(`O ticket #${ticketCodigo} não foi localizado no Milvus para atualizar o responsável.`);
  }

  const res = await fetch(`${BASE_URL}/chamado/atualizar`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: token },
    body: JSON.stringify({
      chamado_ids: String(resolvedTicketId),
      chamado_tecnico: tecnicoNome || ''
    })
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Milvus atualizarResponsavelChamado falhou (${res.status}): ${text.slice(0, 200)}`);
  }
  return String(resolvedTicketId);
}

async function criarAcompanhamento({ ticketCodigo, descricao, privado = false }) {
  const token = getToken();
  if (!token || !ticketCodigo) return;

  const res = await fetch(`${BASE_URL}/chamado/acompanhamento/criar`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: token },
    body: JSON.stringify({
      acompanhamento_ticket: String(ticketCodigo),
      acompanhamento_descricao: descricao,
      acompanhamento_privado: privado
    })
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Milvus criarAcompanhamento falhou (${res.status}): ${text.slice(0, 200)}`);
  }
}

async function finalizarChamado({ ticketCodigo, servicoRealizado }) {
  const token = getToken();
  if (!token || !ticketCodigo || !String(servicoRealizado || '').trim()) {
    throw new Error('Token, código do chamado e serviços realizados são obrigatórios.');
  }

  const res = await fetch(`${BASE_URL}/chamado/finalizar`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: token },
    body: JSON.stringify({
      chamado_codigo: String(ticketCodigo),
      chamado_servico_realizado: servicoRealizado || ''
    })
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Milvus finalizarChamado falhou (${res.status}): ${text.slice(0, 200)}`);
  }
  const body = await res.text();
  try {
    const data = JSON.parse(body);
    if (data.status_code && Number(data.status_code) >= 400) {
      throw new Error(`Milvus recusou o encerramento (${data.status_code}).`);
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

module.exports = {
  reserveMilvusListRequest,
  listarChamadosVisitaTecnica,
  listarClientes,
  buscarClientePorDocumento,
  buscarChamadoPorCodigo,
  criarChamado,
  atualizarResponsavelChamado,
  criarAcompanhamento,
  finalizarChamado,
  CATEGORIA_VISITA_TECNICA
};
