function isRequestAvailableForScheduling(request, user) {
  return Boolean(request.milvus_codigo && !request.milvus_finalizado && !request.milvus_ticket_pai
    && !request.hora_checkin && !request.hora_checkout && !request.concluded_at
    && ['Aberta', 'Agendada'].includes(request.status)
    && (user.role !== 'tecnico'
      || request.assigned_technician === user.sub
      || (request.status === 'Aberta' && !request.assigned_technician)));
}

module.exports = { isRequestAvailableForScheduling };
