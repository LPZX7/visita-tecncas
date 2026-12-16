const test = require('node:test');
const assert = require('node:assert/strict');
const { isRequestAvailableForScheduling } = require('../src/lib/schedulingRequests');

const open = { milvus_codigo: '7602', status: 'Aberta', milvus_status_confirmado: false };
const manager = { role: 'gestor', sub: 'g1' };

test('mostra chamados abertos enquanto aguarda verificação do Milvus', () => {
  assert.equal(isRequestAvailableForScheduling(open, manager), true);
  assert.equal(isRequestAvailableForScheduling({ ...open, milvus_status_confirmado: true }, manager), true);
});

test('exclui chamados finalizados, iniciados ou sem vínculo', () => {
  for (const patch of [{ milvus_finalizado: true }, { status: 'Concluída' },
    { hora_checkin: '2026-12-16' }, { milvus_codigo: null }, { concluded_at: '2026-12-16' }]) {
    assert.equal(isRequestAvailableForScheduling({ ...open, ...patch }, manager), false);
  }
});

test('técnico vê chamados livres ou atribuídos a ele', () => {
  const tech = { role: 'tecnico', sub: 't1' };
  assert.equal(isRequestAvailableForScheduling(open, tech), true);
  assert.equal(isRequestAvailableForScheduling({ ...open, assigned_technician: 't1' }, tech), true);
  assert.equal(isRequestAvailableForScheduling({ ...open, assigned_technician: 't2' }, tech), false);
});
