const test = require('node:test');
const assert = require('node:assert/strict');
const { ticketParentCode } = require('../src/lib/milvusHierarchy');
const { isRequestAvailableForScheduling } = require('../src/lib/schedulingRequests');

test('identifica filho pelo número do pai e preserva o principal', () => {
  assert.equal(ticketParentCode({ codigo: 7603, numero_ticket_pai: 7602 }), '7602');
  assert.equal(ticketParentCode({ codigo: 7602, ticket_pai: true, ticket_filho: false }), null);
  assert.equal(ticketParentCode({ codigo: 7603, chamado_pai: { codigo: 7602 } }), '7602');
  assert.equal(ticketParentCode({ codigo: 7603, is_filho: true, parent_id: 123 }), 'id:123');
  assert.equal(ticketParentCode({ codigo: 7603, is_filho: true }), 'principal não informado');
});

test('somente o principal aberto fica disponível para agendamento', () => {
  const principal = { milvus_codigo: '7602', status: 'Aberta' };
  const user = { role: 'gestor' };
  assert.equal(isRequestAvailableForScheduling(principal, user), true);
  assert.equal(isRequestAvailableForScheduling({ ...principal, milvus_ticket_pai: '7601' }, user), false);
  assert.equal(isRequestAvailableForScheduling({ ...principal, milvus_finalizado: true }, user), false);
});
