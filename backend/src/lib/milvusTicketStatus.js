function getMilvusCompletion(status) {
  const id = typeof status === 'object' && status ? status.id : null;
  const label = typeof status === 'object' && status ? status.text : status;
  const normalized = String(label ?? '').trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (String(id) === '4' || ['finalizado', 'finalizada', 'concluido', 'concluida', '4'].includes(normalized)) return true;
  if ([1, 2, 3, 5, 6, 7, 11].includes(Number(id))
    || ['a fazer', 'agatendimento', 'ag atendimento', 'atendendo', 'pausado', 'conferencia', 'agendado', 'expirado', 'agsolucao', 'ag. solucao'].includes(normalized)
    || ['1', '2', '3', '5', '6', '7', '11'].includes(normalized)) return false;
  return null;
}

module.exports = { getMilvusCompletion };
