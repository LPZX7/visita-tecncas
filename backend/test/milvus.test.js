const test = require('node:test');
const assert = require('node:assert/strict');
const {
  atualizarResponsavelChamado,
  buscarChamadoPorCodigo,
  buscarClientePorDocumento,
  listarChamadosVisitaTecnica,
  criarChamado,
  finalizarChamado
} = require('../src/lib/milvus');

test('confirma quando o ticket está ausente no Milvus sem confundir uma resposta inválida', async (t) => {
  const previousToken = process.env.MILVUS_API_TOKEN;
  process.env.MILVUS_API_TOKEN = 'token-de-teste';
  let response = { lista: [] };
  t.mock.method(global, 'fetch', async () => Response.json(response));
  try {
    assert.equal(await buscarChamadoPorCodigo('7591'), null);
    response = { status_code: 500 };
    await assert.rejects(buscarChamadoPorCodigo('7591'), /recusou a consulta/);
    response = {};
    await assert.rejects(buscarChamadoPorCodigo('7591'), /lista inválida/);
  } finally {
    if (previousToken === undefined) delete process.env.MILVUS_API_TOKEN;
    else process.env.MILVUS_API_TOKEN = previousToken;
  }
});

test('prioriza a categoria de braço e percorre páginas respeitando o limite do Milvus', async (t) => {
  const previousToken = process.env.MILVUS_API_TOKEN;
  process.env.MILVUS_API_TOKEN = 'token-de-teste';
  const filters = [];
  t.mock.method(global, 'fetch', async (url, options) => {
    filters.push({ url, filter: JSON.parse(options.body).filtro_body });
    return Response.json({ meta: { paginate: { last_page: 2 } }, lista: [{ codigo: 7602 }] });
  });
  try {
    const tickets = await listarChamadosVisitaTecnica({ categoria: 1, pagina: 1 });
    assert.equal(tickets[0].codigo, 7602);
    assert.equal(filters[0].filter.categoria_secundaria, 'Braço da catraca Solto/Danificado');
    await listarChamadosVisitaTecnica({ categoria: 2, pagina: 1 });
    await listarChamadosVisitaTecnica({ categoria: 0, pagina: 1 });
    await listarChamadosVisitaTecnica({ categoria: 1, pagina: 2 });
    assert.equal(filters[1].filter.categoria_secundaria, 'Visita Tecnica Mirontec');
    assert.equal(filters[2].filter.categoria_primaria, 'Catraca');
    assert.match(filters[3].url, /pagina=2/);
  } finally {
    if (previousToken === undefined) delete process.env.MILVUS_API_TOKEN;
    else process.env.MILVUS_API_TOKEN = previousToken;
  }
});

test('localiza a empresa pelo CNPJ exato e retorna o token do cliente', async (t) => {
  const previousToken = process.env.MILVUS_API_TOKEN;
  process.env.MILVUS_API_TOKEN = 'token-de-teste';
  t.mock.method(global, 'fetch', async (url) => {
    assert.match(url, /documento=12345678000195/);
    return Response.json({ lista: [
      { cnpj_cpf: '99999999000199', token: 'outro' },
      { cnpj_cpf: '12.345.678/0001-95', token: 'cliente-correto' }
    ] });
  });
  try {
    const client = await buscarClientePorDocumento('12.345.678/0001-95');
    assert.equal(client.token, 'cliente-correto');
  } finally {
    if (previousToken === undefined) delete process.env.MILVUS_API_TOKEN;
    else process.env.MILVUS_API_TOKEN = previousToken;
  }
});

test('encerra o ticket com os serviços realizados em uma única chamada', async (t) => {
  const previousToken = process.env.MILVUS_API_TOKEN;
  process.env.MILVUS_API_TOKEN = 'token-de-teste';
  const calls = [];
  t.mock.method(global, 'fetch', async (url, options) => {
    calls.push({ url, method: options.method, body: JSON.parse(options.body) });
    return Response.json({ status_code: 200 });
  });
  try {
    await finalizarChamado({ ticketCodigo: '6407', servicoRealizado: 'Cabo substituído e teste aprovado.' });
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/chamado\/finalizar$/);
    assert.equal(calls[0].method, 'PUT');
    assert.deepEqual(calls[0].body, {
      chamado_codigo: '6407',
      chamado_servico_realizado: 'Cabo substituído e teste aprovado.'
    });
    await assert.rejects(finalizarChamado({ ticketCodigo: '6407', servicoRealizado: ' ' }));
    assert.equal(calls.length, 1);
  } finally {
    if (previousToken === undefined) delete process.env.MILVUS_API_TOKEN;
    else process.env.MILVUS_API_TOKEN = previousToken;
  }
});

test('rejeita encerramento recusado pelo Milvus', async (t) => {
  const previousToken = process.env.MILVUS_API_TOKEN;
  process.env.MILVUS_API_TOKEN = 'token-de-teste';
  t.mock.method(global, 'fetch', async () => Response.json({ status_code: 422 }));
  try {
    await assert.rejects(finalizarChamado({ ticketCodigo: '6407', servicoRealizado: 'Teste realizado.' }), /recusou/);
  } finally {
    if (previousToken === undefined) delete process.env.MILVUS_API_TOKEN;
    else process.env.MILVUS_API_TOKEN = previousToken;
  }
});

test('cria o chamado com o e-mail exato do responsável no Milvus', async (t) => {
  const previousToken = process.env.MILVUS_API_TOKEN;
  process.env.MILVUS_API_TOKEN = 'token-de-teste';
  let sentBody;
  t.mock.method(global, 'fetch', async (_url, options) => {
    sentBody = JSON.parse(options.body);
    return new Response('"6408"', { status: 200 });
  });

  try {
    const codigo = await criarChamado({
      clienteToken: 'cliente-1',
      assunto: 'Visita',
      descricao: 'Teste',
      email: 'cliente@example.com',
      tecnicoEmail: 'felipe@mirontec.com.br'
    });
    assert.equal(codigo, '6408');
    assert.equal(sentBody.chamado_tecnico, 'felipe@mirontec.com.br');
  } finally {
    if (previousToken === undefined) delete process.env.MILVUS_API_TOKEN;
    else process.env.MILVUS_API_TOKEN = previousToken;
  }
});

test('resolve o id do ticket antes de trocar o responsável', async (t) => {
  const previousToken = process.env.MILVUS_API_TOKEN;
  process.env.MILVUS_API_TOKEN = 'token-de-teste';
  const calls = [];
  t.mock.method(global, 'fetch', async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    if (url.includes('/chamado/listagem')) {
      return Response.json({ lista: [{ id: 99123, codigo: 6407 }] });
    }
    return new Response('123', { status: 200 });
  });

  try {
    await atualizarResponsavelChamado({
      ticketCodigo: '6407',
      tecnicoNome: 'Felipe Matias Miron'
    });
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].body, {
      chamado_ids: '99123',
      chamado_tecnico: 'Felipe Matias Miron'
    });
  } finally {
    if (previousToken === undefined) delete process.env.MILVUS_API_TOKEN;
    else process.env.MILVUS_API_TOKEN = previousToken;
  }
});
