const test = require('node:test');
const assert = require('node:assert/strict');
const { preferOriginalRequests, verifiedDuplicatePairs } = require('../src/lib/schedulingRequests');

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

test('só autoriza limpeza com vínculo explícito e resposta correspondente', () => {
  const parent = { id: 'p', milvus_codigo: '7442', empresa_id: 'd', status: 'Aberta', milvus_status_confirmado: true, descricao: 'Cancelamento e retirada | Catracas' };
  const child = { id: 'c', milvus_codigo: '7591', empresa_id: 'd', status: 'Aberta', descricao: 'RES: Cancelamento e retirada | Catracas Boa tarde!' };
  assert.deepEqual(verifiedDuplicatePairs([parent, child]), []);
  assert.equal(verifiedDuplicatePairs([parent, { ...child, milvus_ticket_pai: '7442' }]).length, 1);
  assert.deepEqual(verifiedDuplicatePairs([parent, { ...child, milvus_ticket_pai: '7442', hora_checkin: '2026-12-16' }]), []);
});
