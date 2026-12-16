const test = require('node:test');
const assert = require('node:assert/strict');
const { preferOriginalRequests } = require('../src/lib/schedulingRequests');

test('prioriza o assunto original quando há uma única resposta da mesma empresa', () => {
  const original = { milvus_codigo: '7442', empresa_id: 'duque', descricao: 'Cancelamento e retirada | Catracas\nSolicitação' };
  const reply = { milvus_codigo: '7591', empresa_id: 'duque', descricao: 'RES: Cancelamento e retirada | Catracas Boa tarde! Em complemento' };
  assert.deepEqual(preferOriginalRequests([reply, original]), [original]);
});

test('preserva assuntos semelhantes de empresas distintas e respostas ambíguas', () => {
  const a = { empresa_id: 'a', descricao: 'Visita técnica equipamento' };
  const b = { empresa_id: 'b', descricao: 'RES: Visita técnica equipamento' };
  const c = { empresa_id: 'a', descricao: 'Visita técnica equipamento' };
  const d = { empresa_id: 'a', descricao: 'RES: Visita técnica equipamento' };
  assert.deepEqual(preferOriginalRequests([a, b, c, d]), [a, b, c, d]);
});
