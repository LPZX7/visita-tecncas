function getMilvusCompletion(status) {
  const id = typeof status === 'object' && status ? status.id : null;
  const label = typeof status === 'object' && status ? status.text : status;
  const normalized = String(label ?? '').trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const activeLabels = ['a fazer', 'agatendimento', 'ag atendimento', 'atendendo', 'pausado', 'conferencia', 'agendado', 'expirado', 'agsolucao', 'ag. solucao'];
  const completedLabels = ['finalizado', 'finalizada', 'concluido', 'concluida', '4'];
  if (activeLabels.includes(normalized)) return false;
  if (completedLabels.includes(normalized) || String(id) === '4') return true;
  if ([1, 2, 3, 5, 6, 7, 11].includes(Number(id))
    || ['1', '2', '3', '5', '6', '7', '11'].includes(normalized)) return false;
  return null;
}

module.exports = { getMilvusCompletion };
