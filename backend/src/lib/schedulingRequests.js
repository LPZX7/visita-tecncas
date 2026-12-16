function isRequestAvailableForScheduling(request, user) {
  return Boolean(request.milvus_codigo && !request.milvus_finalizado && !request.milvus_ticket_pai
    && !request.hora_checkin && !request.hora_checkout && !request.concluded_at
    && ['Aberta', 'Agendada'].includes(request.status)
    && (user.role !== 'tecnico'
      || request.assigned_technician === user.sub
      || (request.status === 'Aberta' && !request.assigned_technician)));
}

function subjectInfo(request) {
  const firstLine = String(request.descricao || '').split(/[\r\n]/)[0].trim();
  const reply = /^(?:(?:re|res|resposta)\s*:\s*)+/i.test(firstLine);
  const subject = firstLine.replace(/^(?:(?:re|res|resposta)\s*:\s*)+/i, '')
    .split(/\s+(?:boa tarde|bom dia|boa noite)[!,.\s]/i)[0]
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/\s+/g, ' ').trim();
  return { reply, subject };
}

function preferOriginalRequests(requests) {
  const originals = new Map();
  for (const request of requests) {
    const { reply, subject } = subjectInfo(request);
    if (!reply && subject.length >= 12 && request.empresa_id) {
      const key = JSON.stringify([request.empresa_id, subject]);
      originals.set(key, (originals.get(key) || 0) + 1);
    }
  }
  return requests.filter((request) => {
    const { reply, subject } = subjectInfo(request);
    if (!reply || subject.length < 12 || !request.empresa_id || request.milvus_ticket_pai) return true;
    return originals.get(JSON.stringify([request.empresa_id, subject])) !== 1;
  });
}

module.exports = { isRequestAvailableForScheduling, preferOriginalRequests };
