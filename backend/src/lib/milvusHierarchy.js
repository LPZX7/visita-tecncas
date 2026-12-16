function ticketParentCode(ticket = {}) {
  const fields = ['numero_ticket_pai', 'ticket_pai_numero', 'numero_chamado_pai', 'chamado_pai_codigo',
    'codigo_chamado_pai', 'codigo_ticket_pai', 'ticket_pai_codigo', 'numero_chamado_pai',
    'chamado_pai', 'ticket_pai', 'parent_ticket_code', 'parent_code'];
  for (const field of fields) {
    const value = ticket[field];
    if (typeof value === 'object' && value) {
      const code = value.codigo ?? value.numero ?? value.code;
      if (/^\d+$/.test(String(code || ''))) return String(code);
    } else if (typeof value !== 'boolean' && !(field === 'ticket_pai' && [0, 1, '0', '1'].includes(value))
      && /^\d+$/.test(String(value || '')) && String(value) !== String(ticket.codigo)) {
      return String(value);
    }
  }
  const child = ticket.is_filho ?? ticket.is_ticket_filho ?? ticket.ticket_filho ?? ticket.chamado_filho;
  const parent = ticket.ticket_pai_id ?? ticket.chamado_pai_id ?? ticket.parent_id;
  if ([true, 1, '1', 'sim', 'true'].includes(typeof child === 'string' ? child.toLowerCase() : child)) {
    return parent && String(parent) !== '0' ? `id:${parent}` : 'principal não informado';
  }
  return null;
}

module.exports = { ticketParentCode };
