const test = require('node:test');
const assert = require('node:assert/strict');
const { getMilvusCompletion } = require('../src/lib/milvusTicketStatus');

test('identifica chamados finalizados pelo status retornado pelo Milvus', () => {
  assert.equal(getMilvusCompletion({ id: 4, text: 'Finalizado' }), true);
  assert.equal(getMilvusCompletion({ id: 4, text: 'Atendendo' }), false);
  assert.equal(getMilvusCompletion({ id: 4, text: 'Pausado' }), false);
  assert.equal(getMilvusCompletion('Finalizado'), true);
  assert.equal(getMilvusCompletion({ id: '6', text: 'Agendado' }), false);
  assert.equal(getMilvusCompletion('AgAtendimento'), false);
});

test('preserva o estado anterior quando o status é desconhecido', () => {
  assert.equal(getMilvusCompletion(null), null);
  assert.equal(getMilvusCompletion({ id: null, text: 'Não possui' }), null);
});
