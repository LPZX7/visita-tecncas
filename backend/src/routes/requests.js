const crypto = require('crypto');
const express = require('express');
const db = require('../lib/db');
const { verifyToken, requireRole } = require('../lib/auth');
const { sendMail, actionEmailHtml } = require('../lib/mailer');
const { generateVisitReportPdf } = require('../lib/visitReportPdf');
const { generateTermoConclusaoPdf } = require('../lib/termoConclusaoPdf');
const { scopeRequestsForClient, isEquipmentAllowedForClient } = require('../lib/scoping');
const { isRequestAvailableForScheduling, preferOriginalRequests } = require('../lib/schedulingRequests');
const { ensureRequestInMilvus, syncRequestAssigneeToMilvus, syncRequestScheduleToMilvus, syncRequestScheduleRemovalToMilvus, syncRequestCompletionToMilvus, syncRequestDisapprovalToMilvus } = require('../lib/milvusSync');
const { buildAutomaticServiceReport, buildCompletionEmail, buildCompletionSummary } = require('../lib/visitCompletion');
const { isValidEmail, resolveContactEmail } = require('../lib/contact');
const { canManagerCompleteStartedVisit, validateVisitExecution } = require('../lib/visitWorkflow');
const { buildTechnicalPlan } = require('../lib/technicalPlan');
const { normalizeScheduleDays, scheduleDayDateTime, scheduleDayEndDateTime, scheduleDaysEqual } = require('../lib/scheduleDays');
const { validateTechnicianAvailabilityForDays } = require('../lib/technicianAvailability');

const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5183';
const TERMO_VERSAO = '1.0';

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[char]));
}

function currentDateTimeInSaoPaulo() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}T${values.hour}:${values.minute}`;
}

function parseScheduledSlot(value) {
  const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d)$/);
  if (!match) return null;
  const [, year, month, day, hour, minute] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (date.getUTCFullYear() !== Number(year)
    || date.getUTCMonth() !== Number(month) - 1
    || date.getUTCDate() !== Number(day)) return null;
  return { date: `${year}-${month}-${day}`, time: `${hour}:${minute}` };
}

function normalizeAttendedWorkDays(request, input) {
  if (!Array.isArray(input) || input.length === 0) {
    return { error: 'Selecione pelo menos um dia em que o atendimento foi realizado.' };
  }
  if (input.length > 31) return { error: 'Uma visita pode registrar até 31 dias trabalhados.' };

  const scheduled = normalizeScheduleDays(request.dias_visita, request.agendado_para, request.agendado_ate);
  if (scheduled.error) return { error: 'Não foi possível identificar os dias agendados para esta visita.' };
  const scheduledByDate = new Map(scheduled.days.map((day) => [day.date, day]));
  const now = currentDateTimeInSaoPaulo();
  const seen = new Set();
  const days = [];

  for (const entry of input) {
    const date = String(typeof entry === 'string' ? entry : entry?.date || entry?.data || '').trim();
    const day = scheduledByDate.get(date);
    if (!day || seen.has(date)) {
      return { error: 'Selecione datas únicas que façam parte do agendamento.' };
    }
    if (`${day.date}T${day.start}` >= now) {
      return { error: 'Só é possível registrar dias de atendimento que já começaram.' };
    }
    seen.add(date);
    days.push(day);
  }

  return { days: days.sort((a, b) => a.date.localeCompare(b.date)) };
}

function sendMilvusConfirmationEmail(request, company, equipment, signatureUser) {
  const to = request.solicitante_email;
  if (!to) return;
  const portalUrl = `${FRONTEND_URL}/requests`;
  const details = `Chamado Mirontec: #${request.numero}\nChamado Milvus: #${request.milvus_codigo}\nCliente: ${company?.razao_social || 'não informado'}\nEquipamento: ${equipment ? `${equipment.modelo} — série ${equipment.numero_serie}` : 'não informado'}\nDescrição: ${request.descricao}\nUrgência: ${request.urgencia}\nEndereço: ${request.endereco || 'não informado'}`;
  return sendMail({
    to,
    subject: `Chamado #${request.milvus_codigo} criado no Milvus`,
    text: `Olá,\n\nSeu atendimento foi registrado no portal Mirontec e no Milvus.\n\n${details}\n\nAcompanhe pelo portal: ${portalUrl}`,
    html: actionEmailHtml({
      title: `Chamado registrado no Milvus #${escapeHtml(request.milvus_codigo)}`,
      message: `Seu atendimento foi registrado com sucesso.<br><br><strong>Chamado Mirontec:</strong> #${request.numero}<br><strong>Cliente:</strong> ${escapeHtml(company?.razao_social || 'não informado')}<br><strong>Equipamento:</strong> ${escapeHtml(equipment ? `${equipment.modelo} — série ${equipment.numero_serie}` : 'não informado')}<br><strong>Descrição:</strong> ${escapeHtml(request.descricao)}<br><strong>Urgência:</strong> ${escapeHtml(request.urgencia)}<br><strong>Endereço:</strong> ${escapeHtml(request.endereco || 'não informado')}`,
      buttonLabel: 'Acompanhar chamado',
      buttonUrl: portalUrl,
      footnote: 'Guarde o número do chamado Milvus para facilitar o atendimento.'
    }),
    signatureUser
  });
}

const router = express.Router();
router.use(verifyToken);

router.delete('/:id/agenda', requireRole('tecnico', 'gestor'), async (req, res, next) => {
  try {
    const request = await db.getRequestById(req.params.id);
    if (!request) return res.status(404).json({ error: 'Solicitação não encontrada.' });
    if (req.user.role === 'tecnico' && request.assigned_technician !== req.user.sub) {
      return res.status(403).json({ error: 'Você só pode retirar do calendário visitas atribuídas a você.' });
    }
    if (request.status === 'Cancelada') {
      return res.status(409).json({ error: 'Um chamado cancelado não pode ser retirado da agenda.' });
    }
    if (!request.agendado_para) {
      return res.status(409).json({ error: 'Este chamado não tem uma visita agendada no calendário.' });
    }
    if (request.status === 'Em Atendimento' || (request.hora_checkin && !request.hora_checkout)) {
      return res.status(409).json({ error: 'Finalize a visita antes de retirá-la da agenda.' });
    }
    if (request.pagamento_status === 'Liquidado') {
      return res.status(409).json({ error: 'O pagamento já foi liquidado. Estorne a liquidação antes de reabrir este chamado.' });
    }
    const signedTerm = await db.getVisitaAceiteByRequestId(request.id);
    if (signedTerm) {
      return res.status(409).json({ error: 'Este chamado tem um termo de conclusão assinado e não pode voltar para aberto.' });
    }

    const previousSchedule = `${request.agendado_para}${request.agendado_ate ? ` até ${request.agendado_ate}` : ''}`;
    const previousVisitHistory = [
      request.relatorio_visita ? `Relatório anterior: ${request.relatorio_visita}` : null,
      request.observacao_final ? `Observação final: ${request.observacao_final}` : null,
      request.teve_adicional ? `Adicional anterior: ${request.adicional_descricao || 'não informado'}; custo: R$ ${Number(request.custo_adicional || 0).toFixed(2)}.` : null
    ].filter(Boolean).join('\n');
    const updated = await db.updateRequest(request.id, {
      status: 'Aberta',
      agendado_para: null,
      agendado_ate: null,
      dias_visita: [],
      agenda_oculta: false,
      hora_checkin: null,
      hora_checkout: null,
      concluded_at: null,
      confirmacao_tecnico: null,
      confirmacao_tecnico_em: null,
      relatorio_visita: null,
      teve_adicional: false,
      adicional_descricao: null,
      custo_adicional: 0,
      observacao_final: null
    });
    const agendaMilvusSync = await syncRequestScheduleRemovalToMilvus(updated, {
      actor: req.user.name || req.user.role,
      previousSchedule
    });
    await db.logAudit({
      user: req.user,
      acao: 'visita_reaberta_como_chamado',
      entidade: 'request',
      entidade_id: updated.id,
      detalhes: `Visita retirada da agenda em ${previousSchedule}; chamado #${updated.numero} voltou para Aberta, sem agendamento. Relatório e dados da visita anterior: ${previousVisitHistory || 'nenhum relatório adicional.'}`
    });
    res.json({ ...updated, agenda_milvus_sincronizada: agendaMilvusSync });
  } catch (err) {
    next(err);
  }
});

async function approvedContextForRequest(requestId) {
  const budgets = await db.getBudgets();
  const approved = budgets.find((budget) => budget.request_id === requestId && budget.status === 'Aprovado');
  if (!approved) return { budget: null, parts: [] };

  const parts = await Promise.all((approved.items || []).map(async (item) => ({
    nome: (await db.getPartById(item.peca_id))?.nome || 'Peça',
    quantidade: item.quantidade,
    valor_unitario: item.valor_unitario
  })));
  return { budget: approved, parts };
}

async function attachTechnicalRecords(requests) {
  const completed = requests.filter((request) => request.relatorio_visita);
  const requestIds = new Set(requests.map((request) => request.id));
  const budgets = await db.getBudgets();
  const approvedByRequest = new Map();
  for (const budget of budgets) {
    if (budget.status === 'Aprovado' && requestIds.has(budget.request_id) && !approvedByRequest.has(budget.request_id)) {
      approvedByRequest.set(budget.request_id, budget);
    }
  }

  const partIds = new Set();
  for (const budget of approvedByRequest.values()) {
    for (const item of budget.items || []) partIds.add(item.peca_id);
  }
  const technicianIds = new Set(completed.map((request) => request.assigned_technician).filter(Boolean));
  const [partEntries, technicianEntries] = await Promise.all([
    Promise.all([...partIds].map(async (id) => [id, await db.getPartById(id)])),
    Promise.all([...technicianIds].map(async (id) => [id, await db.getUserById(id)]))
  ]);
  const partsById = new Map(partEntries);
  const techniciansById = new Map(technicianEntries);

  return requests.map((request) => {
    const budget = approvedByRequest.get(request.id);
    const approvedParts = (budget?.items || []).map((item) => ({
      nome: partsById.get(item.peca_id)?.nome || 'Peça',
      quantidade: item.quantidade,
      valor_unitario: item.valor_unitario
    }));
    const technician = techniciansById.get(request.assigned_technician);
    return {
      ...request,
      plano_tecnico: budget ? buildTechnicalPlan({ request, budget, items: approvedParts }) : null,
      registro_tecnico: request.relatorio_visita
        ? buildCompletionSummary({ request, approvedParts, technician: technician?.nome })
        : null
    };
  });
}

router.get('/', async (req, res, next) => {
  try {
    const user = req.user;
    const requests = await db.getRequests();
    if (user.role === 'cliente') {
      const equipments = await db.getEquipments();
      const visibleRequests = scopeRequestsForClient(requests, equipments, user);
      return res.json(await attachTechnicalRecords(visibleRequests));
    }
    if (user.role === 'tecnico') {
      const assignedRequests = requests.filter((request) => request.assigned_technician === user.sub);
      return res.json(await attachTechnicalRecords(assignedRequests));
    }
    res.json(await attachTechnicalRecords(requests));
  } catch (err) {
    next(err);
  }
});

router.get('/available-for-scheduling', requireRole('tecnico', 'analista', 'gestor'), async (req, res, next) => {
  try {
    const [requests, companies] = await Promise.all([db.getRequests(), db.getCompanies()]);
    const companyById = new Map(companies.map((company) => [company.id, company]));
    const available = preferOriginalRequests(requests.filter((request) => isRequestAvailableForScheduling(request, req.user)));
    // A seleção precisa somente dos dados da visita e da empresa.
    res.json(available.map(({ id, numero, empresa_id, unidade_id, descricao, endereco, status,
      milvus_codigo, milvus_status_confirmado, agendado_para, agendado_ate, dias_visita }) => ({
      id, numero, empresa_id, unidade_id, descricao, endereco, status,
      milvus_codigo, milvus_status_confirmado, agendado_para, agendado_ate, dias_visita,
      empresa_nome: companyById.get(empresa_id)?.nome_fantasia || companyById.get(empresa_id)?.razao_social || '',
      empresa_endereco: companyById.get(empresa_id)?.endereco || ''
    })));
  } catch (err) {
    next(err);
  }
});

router.post('/', requireRole('cliente', 'analista', 'gestor'), async (req, res, next) => {
  try {
    const { equipamento_id, descricao, urgencia, endereco, solicitante_email } = req.body;
    const requestedUnitId = String(req.body.unidade_id || '').trim() || null;
    let empresa_id = req.body.empresa_id;

    let requesterUser = null;
    if (req.user.role === 'cliente') {
      if (!req.user.empresa_id) {
        return res.status(403).json({ error: 'Sua conta ainda não está vinculada a uma empresa. Aguarde o contato do gestor.' });
      }
      empresa_id = req.user.empresa_id;

      requesterUser = await db.getUserById(req.user.sub);
      if (!requesterUser?.liberado_para_chamado) {
        return res.status(403).json({ error: 'Fale com o suporte antes de abrir um chamado — sua conta ainda não foi liberada.' });
      }
    }

    if (!empresa_id || !String(descricao || '').trim()) {
      return res.status(400).json({ error: 'Campos obrigatórios faltando' });
    }

    const equipment = equipamento_id ? await db.getEquipmentById(equipamento_id) : null;
    if (equipamento_id && (!equipment || equipment.empresa_id !== empresa_id)) {
      return res.status(400).json({ error: 'Equipamento inválido para esta empresa' });
    }
    if (equipment && req.user.role === 'cliente' && !isEquipmentAllowedForClient(equipment, req.user)) {
      return res.status(400).json({ error: 'Equipamento inválido para sua filial/sede' });
    }

    const company = await db.getCompanyById(empresa_id);
    if (!company) return res.status(400).json({ error: 'Empresa inválida.' });
    const effectiveUnitId = req.user.role === 'cliente'
      ? (req.user.unidade_id || equipment?.unidade_id || null)
      : (requestedUnitId || equipment?.unidade_id || null);
    const unit = effectiveUnitId ? await db.getUnitById(effectiveUnitId) : null;
    if (effectiveUnitId && (!unit || unit.empresa_id !== empresa_id || String(unit.status || '').toLowerCase() !== 'ativo')) {
      return res.status(400).json({ error: 'Filial inválida para esta empresa.' });
    }
    if (equipment?.unidade_id && unit && equipment.unidade_id !== unit.id) {
      return res.status(400).json({ error: 'O equipamento selecionado pertence a outra filial.' });
    }
    const actorUser = requesterUser || await db.getUserById(req.user.sub);
    const contactEmail = resolveContactEmail({ provided: solicitante_email, unit, company, user: requesterUser || req.user });
    if (!isValidEmail(contactEmail)) {
      return res.status(400).json({ error: 'Informe um e-mail válido do cliente. Ele é obrigatório para criar e acompanhar o chamado no Milvus.' });
    }
    if (!company.email) {
      await db.updateCompany(company.id, { email: contactEmail });
      company.email = contactEmail;
    }

    const request = {
      empresa_id,
      equipamento_id,
      unidade_id: unit?.id || null,
      descricao,
      urgencia: urgencia || 'Normal',
      endereco: endereco || '',
      aberto_por: req.user.sub,
      assigned_analyst: actorUser?.role === 'analista' ? actorUser.id : null,
      solicitante_email: contactEmail
    };

    let created = await db.createRequest(request);
    try {
      created = await ensureRequestInMilvus(created, company, {
        email: contactEmail,
        telefone: unit?.telefone || company.telefone,
        contato: unit?.responsavel || company.responsavel || requesterUser?.nome || req.user.name,
        equipment,
        assignee: actorUser?.role === 'analista' ? actorUser : null
      });
    } catch (err) {
      await db.deleteRequest(created.id);
      if (err.expose) return res.status(err.statusCode || 502).json({ error: err.message });
      throw err;
    }

    if (req.user.role === 'cliente') {
      // Liberação é de uso único — precisa passar pelo suporte de novo pro próximo chamado.
      await db.updateUser(req.user.sub, { liberado_para_chamado: false });
    }

    const emailConfirmationSent = await sendMilvusConfirmationEmail(created, company, equipment, actorUser?.role === 'cliente' ? null : actorUser);
    await db.createNotification({
      empresa_id,
      titulo: `Chamado #${created.numero} aberto`,
      mensagem: created.descricao,
      link: '/requests'
    });
    await db.logAudit({
      user: req.user,
      acao: 'chamado_criado',
      entidade: 'request',
      entidade_id: created.id,
      detalhes: `Chamado #${created.numero} — ${created.descricao}`
    });

    res.status(201).json({ ...created, email_confirmacao_enviado: emailConfirmationSent });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/milvus', requireRole('analista', 'gestor'), async (req, res, next) => {
  try {
    let request = await db.getRequestById(req.params.id);
    if (!request) return res.status(404).json({ error: 'Chamado não encontrado' });

    const company = await db.getCompanyById(request.empresa_id);
    const equipment = await db.getEquipmentById(request.equipamento_id);
    const unit = equipment?.unidade_id ? await db.getUnitById(equipment.unidade_id) : null;
    const actorUser = await db.getUserById(req.user.sub);
    const contactEmail = resolveContactEmail({ provided: req.body.solicitante_email, request, unit, company });
    if (!isValidEmail(contactEmail)) {
      return res.status(400).json({ error: 'Informe um e-mail válido do cliente para criar o chamado no Milvus.' });
    }

    request = await db.updateRequest(request.id, {
      solicitante_email: contactEmail,
      ...(actorUser?.role === 'analista' && !request.assigned_analyst ? { assigned_analyst: actorUser.id } : {})
    });
    if (!company.email) {
      await db.updateCompany(company.id, { email: contactEmail });
      company.email = contactEmail;
    }
    const linked = await ensureRequestInMilvus(request, company, {
      email: contactEmail,
      telefone: unit?.telefone || company.telefone,
      contato: unit?.responsavel || company.responsavel,
      equipment,
      assignee: actorUser?.role === 'analista' ? actorUser : null
    });
    const emailConfirmationSent = await sendMilvusConfirmationEmail(linked, company, equipment, actorUser);
    await db.logAudit({
      user: req.user,
      acao: 'chamado_vinculado_milvus',
      entidade: 'request',
      entidade_id: linked.id,
      detalhes: `Chamado #${linked.numero} vinculado ao Milvus #${linked.milvus_codigo} — contato ${contactEmail}`
    });
    res.json({ ...linked, email_confirmacao_enviado: emailConfirmationSent });
  } catch (err) {
    if (err.expose) return res.status(err.statusCode || 502).json({ error: err.message });
    next(err);
  }
});

const STAFF_STATUSES = ['Aberta', 'Agendada', 'Em Atendimento', 'Concluída', 'Cancelada'];
const TECH_STATUSES = ['Em Atendimento', 'Concluída'];

router.patch('/:id', requireRole('tecnico', 'analista', 'gestor'), async (req, res, next) => {
  if (req.body.status !== 'Concluída') return updateRequestRoute(req, res, next);
  try {
    const result = await db.withRequestCompletionLock(req.params.id, () => updateRequestRoute(req, res, next));
    if (result.busy) return res.status(409).json({ error: 'Este chamado já está sendo concluído. Aguarde e atualize a página.' });
  } catch (err) {
    next(err);
  }
});

async function updateRequestRoute(req, res, next) {
  try {
    const request = await db.getRequestById(req.params.id);
    if (!request) {
      return res.status(404).json({ error: 'Solicitação não encontrada' });
    }
    if (req.body.status === 'Concluída' && request.status === 'Concluída') {
      return res.status(409).json({ error: 'Este chamado já está concluído.' });
    }

    const technicianBooking = req.user.role === 'tecnico' && req.body.agendar_chamado === true;
    if (technicianBooking) {
      if (request.milvus_finalizado || request.hora_checkin || request.hora_checkout || request.concluded_at
        || !['Aberta', 'Agendada'].includes(request.status)
        || (request.assigned_technician && request.assigned_technician !== req.user.sub)
        || (request.status === 'Agendada' && request.assigned_technician !== req.user.sub)) {
        return res.status(409).json({ error: 'Este chamado não está disponível para agendamento.' });
      }
      const { unidade_id, agendado_para, agendado_ate, dias_visita, endereco } = req.body;
      req.body = { unidade_id, agendado_para, agendado_ate, dias_visita, endereco,
        assigned_technician: req.user.sub, status: 'Agendada', sincronizar_agenda_milvus: true };
    }

    const {
      status,
      assigned_analyst,
      assigned_technician,
      unidade_id,
      agendado_para,
      agendado_ate,
      dias_visita,
      dias_atendimento_realizados,
      endereco,
      relatorio_visita,
      fotos_atendimento,
      teve_adicional,
      adicional_descricao,
      custo_adicional,
      observacao_final,
      confirmacao_tecnico,
      visita_realizada,
      confirmar_visita_atrasada,
      sincronizar_responsaveis_milvus,
      sincronizar_agenda_milvus
    } = req.body;
    const requestedScheduleChanged = (
      (agendado_para !== undefined && (agendado_para || null) !== (request.agendado_para || null))
      || (agendado_ate !== undefined && (agendado_ate || null) !== (request.agendado_ate || null))
      || (dias_visita !== undefined && !scheduleDaysEqual(dias_visita, request.dias_visita))
    );
    const managerEditingCompletedVisit = request.status === 'Concluída' && req.user.role === 'gestor';
    if (request.milvus_finalizado && (requestedScheduleChanged || status === 'Agendada') && !managerEditingCompletedVisit) {
      return res.status(409).json({ error: 'Este chamado já foi finalizado no Milvus.' });
    }
    if (requestedScheduleChanged
      && (request.hora_checkin || request.hora_checkout || ['Em Atendimento', 'Concluída'].includes(request.status))
      && !managerEditingCompletedVisit) {
      return res.status(409).json({ error: 'Uma visita que já começou ou foi concluída não pode ser removida ou remarcada pela agenda.' });
    }
    const patch = {};
    let completionContext = null;
    let completingOverdueVisitWithoutCheckin = false;
    const managerCompletingStartedVisit = canManagerCompleteStartedVisit(
      request,
      status,
      req.user.role,
      visita_realizada
    );
    const completingVisit = status === 'Concluída' && request.status !== 'Concluída';
    const servicePerformed = typeof relatorio_visita === 'string' ? relatorio_visita.trim() : '';
    if (completingVisit && (!servicePerformed || servicePerformed.length > 4000)) {
      return res.status(400).json({ error: 'Preencha Serviços realizados com até 4.000 caracteres antes de concluir.' });
    }
    if (completingVisit && !request.milvus_codigo) {
      return res.status(409).json({ error: 'Vincule o chamado ao Milvus antes de concluir.' });
    }
    if (fotos_atendimento !== undefined) {
      if (!completingVisit || !Array.isArray(fotos_atendimento) || fotos_atendimento.length > 3
        || fotos_atendimento.some((photo) => typeof photo !== 'string' || !/^data:image\/(jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/.test(photo))
        || fotos_atendimento.join('').length > 750000) {
        return res.status(400).json({ error: 'Envie até 3 fotos JPEG ou PNG, com tamanho total de até 750 KB.' });
      }
      patch.fotos_atendimento = fotos_atendimento;
    }
    if (completingVisit && request.milvus_conclusao_enviada_em && request.relatorio_visita !== servicePerformed) {
      return res.status(409).json({ error: 'Os serviços já foram enviados ao Milvus. Use o mesmo relato para concluir o registro no portal.' });
    }
    if (completingVisit) patch.relatorio_visita = servicePerformed;

    const executionError = validateVisitExecution(request, status, req.user.role);
    if (executionError) {
      return res.status(409).json({ error: executionError });
    }

    if (status && status !== 'Cancelada' && !request.milvus_codigo) {
      return res.status(409).json({ error: 'Este chamado ainda não está vinculado ao Milvus. Abra os detalhes, informe o e-mail do cliente e crie o ticket antes de continuar.' });
    }

    const jaTemAceite = await db.getVisitaAceiteByRequestId(request.id);
    const dadosProtegidosAlterados = (
      (relatorio_visita !== undefined && relatorio_visita !== request.relatorio_visita)
      || (assigned_analyst !== undefined && (assigned_analyst || null) !== (request.assigned_analyst || null))
      || (assigned_technician !== undefined && (assigned_technician || null) !== (request.assigned_technician || null))
      || (unidade_id !== undefined && (unidade_id || null) !== (request.unidade_id || null))
      || (agendado_para !== undefined && (agendado_para || null) !== (request.agendado_para || null))
      || (agendado_ate !== undefined && (agendado_ate || null) !== (request.agendado_ate || null))
      || (dias_visita !== undefined && !scheduleDaysEqual(dias_visita, request.dias_visita))
      || (endereco !== undefined && String(endereco || '').trim() !== String(request.endereco || '').trim())
    );
    if (jaTemAceite && dadosProtegidosAlterados) {
      return res.status(409).json({ error: 'Esta visita já tem um termo de conclusão assinado pelo cliente — os dados do atendimento não podem ser alterados diretamente. Fale com o desenvolvedor do sistema se precisar corrigir algo.' });
    }

    if (req.user.role === 'tecnico' && !technicianBooking) {
      if (visita_realizada !== undefined) {
        return res.status(403).json({ error: 'Somente gestor ou analista pode registrar uma visita passada como realizada.' });
      }
      if (request.assigned_technician !== req.user.sub) {
        return res.status(403).json({ error: 'Você não está atribuído a este chamado' });
      }
      if (confirmacao_tecnico !== undefined || agendado_para !== undefined) {
        if (request.status !== 'Agendada' || !request.agendado_para || request.hora_checkin || request.hora_checkout) {
          return res.status(409).json({ error: 'A confirmação ou remarcação só pode ser feita antes de iniciar uma visita agendada.' });
        }
        if (confirmacao_tecnico !== undefined && agendado_para !== undefined) {
          return res.status(400).json({ error: 'Confirme a visita ou altere o agendamento por vez.' });
        }
        if (confirmacao_tecnico !== undefined && status !== undefined) {
          return res.status(400).json({ error: 'Confirme a visita em uma ação separada do check-in.' });
        }
        if (confirmacao_tecnico !== undefined) {
          if (confirmacao_tecnico !== 'confirmada') {
            return res.status(400).json({ error: 'Confirmação inválida.' });
          }
          const scheduledSlot = parseScheduledSlot(request.agendado_para);
          if (!scheduledSlot || `${scheduledSlot.date}T${scheduledSlot.time}` < currentDateTimeInSaoPaulo()) {
            return res.status(409).json({ error: 'O horário desta visita já passou. Peça ao gestor ou analista para atualizar o agendamento.' });
          }
          patch.confirmacao_tecnico = 'confirmada';
          patch.confirmacao_tecnico_em = new Date().toISOString();
        }
        if (agendado_para !== undefined) {
          if (status !== undefined) {
            return res.status(400).json({ error: 'Altere a data e o horário em uma ação separada.' });
          }
          if ((request.dias_visita || []).length > 1) {
            return res.status(409).json({ error: 'Esta visita tem vários dias de trabalho. Peça ao gestor ou analista para remarcar todos os dias pela agenda.' });
          }
          if (!parseScheduledSlot(agendado_para)) {
            return res.status(400).json({ error: 'Escolha uma nova data e horário para a visita.' });
          }
          if (agendado_para === request.agendado_para) {
            return res.status(400).json({ error: 'Escolha uma data ou horário diferente do agendamento atual.' });
          }
          patch.agendado_para = agendado_para;
          patch.agendado_ate = null;
          patch.dias_visita = [];
          patch.agenda_oculta = false;
          patch.confirmacao_tecnico = null;
          patch.confirmacao_tecnico_em = null;
        }
      }
      if (status !== undefined) {
        if (!TECH_STATUSES.includes(status)) {
          return res.status(400).json({ error: 'Status não permitido para técnico' });
        }
        if (status === 'Concluída' && !request.hora_checkin) {
          const scheduledSlot = parseScheduledSlot(request.agendado_para);
          const scheduleHasPassed = scheduledSlot
            && `${scheduledSlot.date}T${scheduledSlot.time}` < currentDateTimeInSaoPaulo();
          completingOverdueVisitWithoutCheckin = Boolean(
            request.status === 'Agendada'
            && scheduleHasPassed
            && confirmar_visita_atrasada === true
          );
          if (!completingOverdueVisitWithoutCheckin) {
            return res.status(400).json({ error: 'Faça o check-in antes de concluir a visita.' });
          }
        }
        if (status === 'Concluída' && request.hora_checkout) {
          return res.status(409).json({ error: 'Esta visita já foi finalizada' });
        }
        const technicalReport = typeof relatorio_visita === 'string' ? relatorio_visita.trim() : '';
        if (status === 'Concluída' && !technicalReport) {
          return res.status(400).json({ error: 'Descreva o que foi feito e qual foi o resultado do atendimento.' });
        }
        if (technicalReport.length > 4000) {
          return res.status(400).json({ error: 'O relato técnico deve ter até 4.000 caracteres.' });
        }
        if (status === 'Concluída' && typeof teve_adicional !== 'boolean') {
          return res.status(400).json({ error: 'Informe se houve peça extra ou custo adicional' });
        }
        if (status === 'Concluída' && teve_adicional && !(adicional_descricao || '').trim()) {
          return res.status(400).json({ error: 'Descreva a peça extra ou o custo adicional' });
        }
        const additionalCost = Number(custo_adicional || 0);
        if (status === 'Concluída' && (!Number.isFinite(additionalCost) || additionalCost < 0)) {
          return res.status(400).json({ error: 'Informe um valor adicional válido' });
        }
        patch.status = status;
        if (status === 'Em Atendimento' && !request.hora_checkin) {
          patch.hora_checkin = new Date().toISOString();
        }
        if (status === 'Concluída') {
          const attendedDays = normalizeAttendedWorkDays(request, dias_atendimento_realizados);
          if (attendedDays.error) return res.status(400).json({ error: attendedDays.error });
          completionContext = await approvedContextForRequest(request.id);
          if (completingOverdueVisitWithoutCheckin) {
            patch.hora_checkin = new Date().toISOString();
          }
          patch.hora_checkout = new Date().toISOString();
          patch.dias_atendimento_realizados = attendedDays.days;
          patch.tecnico_atendimento_realizado = request.assigned_technician;
          patch.relatorio_visita = technicalReport;
          patch.teve_adicional = teve_adicional;
          patch.adicional_descricao = teve_adicional ? adicional_descricao.trim() : null;
          patch.custo_adicional = teve_adicional ? additionalCost : 0;
          patch.observacao_final = (observacao_final || '').trim() || null;
        }
      }
    } else {
      if (visita_realizada !== undefined && typeof visita_realizada !== 'boolean') {
        return res.status(400).json({ error: 'Confirmação de visita realizada inválida.' });
      }
      if (visita_realizada === true && req.user.role !== 'gestor') {
        return res.status(403).json({ error: 'Somente o gestor pode registrar administrativamente uma visita já realizada.' });
      }
      if (status !== undefined) {
        if (!STAFF_STATUSES.includes(status)) {
          return res.status(400).json({ error: 'Status inválido' });
        }
        if (status === 'Concluída' && request.status !== 'Concluída' && visita_realizada !== true && !managerCompletingStartedVisit) {
          return res.status(400).json({ error: 'Inicie a visita ou confirme que ela já foi realizada antes de concluir o chamado.' });
        }
        patch.status = status;
        if (status === 'Em Atendimento' && !request.hora_checkin) {
          patch.hora_checkin = new Date().toISOString();
        }
        if (managerCompletingStartedVisit) {
          const attendedDays = normalizeAttendedWorkDays(request, dias_atendimento_realizados);
          if (attendedDays.error) return res.status(400).json({ error: attendedDays.error });
          completionContext = await approvedContextForRequest(request.id);
          patch.hora_checkout = new Date().toISOString();
          patch.dias_atendimento_realizados = attendedDays.days;
          patch.tecnico_atendimento_realizado = request.assigned_technician;
          patch.relatorio_visita = (relatorio_visita || '').trim()
            || request.relatorio_visita
            || buildAutomaticServiceReport(completionContext.parts);
          patch.teve_adicional = teve_adicional === true;
          patch.adicional_descricao = teve_adicional === true ? String(adicional_descricao || '').trim() || null : null;
          patch.custo_adicional = teve_adicional === true ? Number(custo_adicional || 0) : 0;
          patch.observacao_final = String(observacao_final || '').trim() || request.observacao_final || null;
        }
      }
      if (assigned_analyst !== undefined) {
        if (assigned_analyst) {
          const analyst = await db.getUserById(assigned_analyst);
          if (!analyst || analyst.role !== 'analista' || !analyst.ativo) {
            return res.status(400).json({ error: 'Analista inválido ou inativo' });
          }
          if (!isValidEmail(analyst.milvus_email) || !analyst.milvus_nome?.trim()) {
            return res.status(422).json({ error: `O analista ${analyst.nome} ainda não está vinculado ao Milvus` });
          }
        }
        patch.assigned_analyst = assigned_analyst || null;
      }
      if (assigned_technician !== undefined) {
        if (assigned_technician) {
          const tech = await db.getUserById(assigned_technician);
          if (!tech || tech.role !== 'tecnico' || !tech.ativo) {
            return res.status(400).json({ error: 'Técnico inválido ou inativo' });
          }
          if (!isValidEmail(tech.milvus_email) || !tech.milvus_nome?.trim()) {
            return res.status(422).json({ error: `O técnico ${tech.nome} ainda não está vinculado ao Milvus` });
          }
        }
        patch.assigned_technician = assigned_technician || null;
      }
      if (unidade_id !== undefined) {
        if (unidade_id) {
          const unit = await db.getUnitById(unidade_id);
          if (!unit || unit.empresa_id !== request.empresa_id || String(unit.status || '').toLowerCase() !== 'ativo') {
            return res.status(400).json({ error: 'Selecione uma filial ativa que pertença à empresa do chamado.' });
          }
        }
        patch.unidade_id = unidade_id || null;
      }
      if (agendado_para !== undefined) {
        patch.agendado_para = agendado_para || null;
      }
      if (agendado_ate !== undefined) {
        patch.agendado_ate = agendado_ate || null;
      } else if (agendado_para !== undefined && (agendado_para || null) !== (request.agendado_para || null)) {
        patch.agendado_ate = null;
      }
      const scheduleMainChanged = (
        ('agendado_para' in patch && patch.agendado_para !== request.agendado_para)
        || ('agendado_ate' in patch && patch.agendado_ate !== request.agendado_ate)
      );
      if (dias_visita !== undefined) {
        const effectiveStart = 'agendado_para' in patch ? patch.agendado_para : request.agendado_para;
        const effectiveEnd = 'agendado_ate' in patch ? patch.agendado_ate : request.agendado_ate;
        if (!effectiveStart && !effectiveEnd && (!Array.isArray(dias_visita) || dias_visita.length === 0)) {
          patch.dias_visita = [];
        } else {
          const normalizedSchedule = normalizeScheduleDays(dias_visita, effectiveStart, effectiveEnd);
          if (normalizedSchedule.error) return res.status(400).json({ error: normalizedSchedule.error });
          patch.dias_visita = normalizedSchedule.days;
        }
      } else if (scheduleMainChanged) {
        const effectiveStart = 'agendado_para' in patch ? patch.agendado_para : request.agendado_para;
        if ((request.dias_visita || []).length > 1 && effectiveStart) {
          return res.status(409).json({ error: 'Esta visita tem vários dias de trabalho. Altere todos os dias pela agenda.' });
        }
        patch.dias_visita = [];
      }
      if (scheduleMainChanged || (dias_visita !== undefined && !scheduleDaysEqual(dias_visita, request.dias_visita))) {
        patch.agenda_oculta = false;
      }
      if (endereco !== undefined) {
        patch.endereco = String(endereco || '').trim();
      }
      const managerChangedTechnician = 'assigned_technician' in patch && patch.assigned_technician !== request.assigned_technician;
      const managerChangedUnit = 'unidade_id' in patch && patch.unidade_id !== request.unidade_id;
      const managerChangedSchedule = (
        ('agendado_para' in patch && patch.agendado_para !== request.agendado_para)
        || ('agendado_ate' in patch && patch.agendado_ate !== request.agendado_ate)
        || ('dias_visita' in patch && !scheduleDaysEqual(patch.dias_visita, request.dias_visita))
      );
      if (managerChangedTechnician || managerChangedUnit || managerChangedSchedule) {
        patch.confirmacao_tecnico = null;
        patch.confirmacao_tecnico_em = null;
      }
    }

    const effectiveTechnicianId = 'assigned_technician' in patch ? patch.assigned_technician : request.assigned_technician;
    const effectiveScheduledAt = 'agendado_para' in patch ? patch.agendado_para : request.agendado_para;
    const effectiveScheduledUntil = 'agendado_ate' in patch ? patch.agendado_ate : request.agendado_ate;
    const effectiveStatus = patch.status || request.status;
    const visitaConfirmadaPelaEquipe = req.user.role === 'gestor' && visita_realizada === true;
    if (visitaConfirmadaPelaEquipe) {
      if (request.status === 'Cancelada') {
        return res.status(409).json({ error: 'Um chamado cancelado não pode ser registrado como visita realizada.' });
      }
      if (effectiveStatus !== 'Concluída') {
        return res.status(400).json({ error: 'Confirme a visita como realizada e marque o chamado como concluído.' });
      }
      const slot = parseScheduledSlot(effectiveScheduledAt);
      if (!slot || `${slot.date}T${slot.time}` >= currentDateTimeInSaoPaulo()) {
        return res.status(400).json({ error: 'Só é possível confirmar como realizada uma data e horário que já passaram.' });
      }
      if (effectiveScheduledUntil) {
        const endSlot = parseScheduledSlot(effectiveScheduledUntil);
        if (!endSlot || endSlot.date !== slot.date || endSlot.time <= slot.time
          || `${endSlot.date}T${endSlot.time}` >= currentDateTimeInSaoPaulo()) {
          return res.status(400).json({ error: 'O horário de fim precisa ser depois do início e também já ter passado.' });
        }
      }
      const completedSchedule = normalizeScheduleDays(
        'dias_visita' in patch ? patch.dias_visita : request.dias_visita,
        effectiveScheduledAt,
        effectiveScheduledUntil
      );
      if (completedSchedule.error) return res.status(400).json({ error: completedSchedule.error });
      const attendedDays = normalizeAttendedWorkDays({
        ...request,
        agendado_para: effectiveScheduledAt,
        agendado_ate: effectiveScheduledUntil,
        dias_visita: 'dias_visita' in patch ? patch.dias_visita : request.dias_visita
      }, dias_atendimento_realizados);
      if (attendedDays.error) return res.status(400).json({ error: attendedDays.error });
      if (attendedDays.days.some((day) => !completedSchedule.days.some((scheduledDay) => scheduledDay.date === day.date))) {
        return res.status(400).json({ error: 'Os dias realizados precisam fazer parte do agendamento da visita.' });
      }
      if (!effectiveTechnicianId) {
        return res.status(400).json({ error: 'Selecione o técnico que realizou a visita.' });
      }
      const destination = 'endereco' in patch ? patch.endereco : request.endereco;
      if (!String(destination || '').trim()) {
        return res.status(400).json({ error: 'Informe o endereço de destino da visita.' });
      }
      patch.relatorio_visita = servicePerformed;
      patch.observacao_final = request.observacao_final
        || `Visita confirmada como realizada por ${req.user.name || req.user.role}.`;
      patch.hora_checkin = request.hora_checkin || new Date().toISOString();
      patch.hora_checkout = request.hora_checkout || new Date().toISOString();
      patch.dias_atendimento_realizados = attendedDays.days;
      patch.tecnico_atendimento_realizado = effectiveTechnicianId;
    }
    const technicianChanged = 'assigned_technician' in patch && patch.assigned_technician !== request.assigned_technician;
    const scheduleChanged = 'agendado_para' in patch && patch.agendado_para !== request.agendado_para;
    const scheduleEndChanged = 'agendado_ate' in patch && patch.agendado_ate !== request.agendado_ate;
    const scheduleDaysChanged = 'dias_visita' in patch && !scheduleDaysEqual(patch.dias_visita, request.dias_visita);
    const shouldValidateSchedule = !visitaConfirmadaPelaEquipe
      && (technicianChanged || scheduleChanged || scheduleEndChanged || scheduleDaysChanged || patch.status === 'Agendada');

    if (shouldValidateSchedule) {
      if (!effectiveScheduledAt) {
        if (effectiveStatus === 'Agendada') {
          return res.status(400).json({ error: 'Escolha o técnico, dia e horário antes de marcar o chamado como agendado.' });
        }
        if (effectiveScheduledUntil) {
          return res.status(400).json({ error: 'Informe o horário de início antes do horário de fim.' });
        }
      } else {
        const slot = parseScheduledSlot(effectiveScheduledAt);
        if (!slot) {
          return res.status(400).json({ error: 'Informe a data e o horário da visita.' });
        }
        if (!effectiveTechnicianId) {
          return res.status(400).json({ error: 'Selecione um técnico para esta visita.' });
        }
        const destination = 'endereco' in patch ? patch.endereco : request.endereco;
        if (!String(destination || '').trim()) {
          return res.status(400).json({ error: 'Informe o endereço de destino da visita.' });
        }
        const normalizedSchedule = normalizeScheduleDays(
          'dias_visita' in patch ? patch.dias_visita : request.dias_visita,
          effectiveScheduledAt,
          effectiveScheduledUntil
        );
        if (normalizedSchedule.error) return res.status(400).json({ error: normalizedSchedule.error });
        for (const day of normalizedSchedule.days) {
          const availabilityError = await validateTechnicianAvailabilityForDays(effectiveTechnicianId, [day]);
          if (availabilityError) return res.status(409).json({ error: availabilityError });
          const conflictingBooking = await db.getTechnicianBookingAt(
            effectiveTechnicianId,
            scheduleDayDateTime(day),
            scheduleDayEndDateTime(day),
            request.id
          );
          if (conflictingBooking) {
            return res.status(409).json({ error: `O horário conflita com outra visita do técnico em ${day.date}.` });
          }
        }
      }
    }

    if (Object.keys(patch).length === 0) {
      return res.status(400).json({ error: 'Nenhum campo para atualizar' });
    }

    const assigneeChanged = (
      ('assigned_analyst' in patch && patch.assigned_analyst !== request.assigned_analyst)
      || ('assigned_technician' in patch && patch.assigned_technician !== request.assigned_technician)
    );
    const agendaMilvusSyncRequested = !visitaConfirmadaPelaEquipe
      && effectiveStatus === 'Agendada'
      && (scheduleChanged || scheduleEndChanged || scheduleDaysChanged || technicianChanged
        || (request.status !== 'Agendada' && effectiveStatus === 'Agendada')
        || sincronizar_agenda_milvus === true);
    const assigneeSyncRequested = assigneeChanged
      || (sincronizar_responsaveis_milvus === true && !agendaMilvusSyncRequested);
    if (assigneeSyncRequested && req.user.role !== 'tecnico') {
      if (!request.milvus_codigo) {
        return res.status(409).json({ error: 'Vincule o chamado ao Milvus antes de definir os responsáveis' });
      }
      const effectiveAnalystId = 'assigned_analyst' in patch ? patch.assigned_analyst : request.assigned_analyst;
      const effectiveTechnicianId = 'assigned_technician' in patch ? patch.assigned_technician : request.assigned_technician;
      const [analyst, technician] = await Promise.all([
        effectiveAnalystId ? db.getUserById(effectiveAnalystId) : Promise.resolve(null),
        effectiveTechnicianId ? db.getUserById(effectiveTechnicianId) : Promise.resolve(null)
      ]);
      await syncRequestAssigneeToMilvus(request, {
        analyst,
        technician,
        includeAccompaniment: !agendaMilvusSyncRequested && !completingVisit
      });
    }

    if (completingVisit && !request.milvus_conclusao_enviada_em) {
      const technician = effectiveTechnicianId ? await db.getUserById(effectiveTechnicianId) : null;
      const sent = await syncRequestCompletionToMilvus({
        ...request, ...patch, relatorio_visita: servicePerformed
      }, { technician: technician?.milvus_nome || technician?.nome });
      if (!sent) {
        return res.status(502).json({ error: 'Não foi possível enviar os serviços ao Milvus. O chamado continua aberto no portal. Verifique a integração e tente novamente.' });
      }
      const sentAt = new Date().toISOString();
      await db.updateRequest(request.id, { milvus_conclusao_enviada_em: sentAt, relatorio_visita: servicePerformed });
      patch.milvus_conclusao_enviada_em = sentAt;
    }
    const updated = technicianBooking
      ? await db.updateRequestForTechnicianBooking(request.id, patch, req.user.sub)
      : await db.updateRequest(request.id, patch);
    if (!updated) {
      return res.status(409).json({ error: 'Este chamado deixou de estar disponível. Atualize a agenda e tente novamente.' });
    }
    let agendaMilvusSync = null;
    let visitaMilvusSync = null;
    const scheduleWasRemoved = Boolean(request.agendado_para) && !updated.agendado_para;
    if (scheduleWasRemoved) {
      agendaMilvusSync = await syncRequestScheduleRemovalToMilvus(updated, {
        actor: req.user.name || req.user.role,
        previousSchedule: request.agendado_para
      });
    } else if (agendaMilvusSyncRequested && updated.status === 'Agendada') {
      agendaMilvusSync = await syncRequestScheduleToMilvus(updated, { actor: req.user.name || req.user.role });
    }

    const addressChanged = String(request.endereco || '') !== String(updated.endereco || '');
    const unitChanged = request.unidade_id !== updated.unidade_id;
    if (scheduleChanged || scheduleEndChanged || scheduleDaysChanged || technicianChanged || addressChanged || unitChanged) {
      const [previousUnit, nextUnit] = unitChanged
        ? await Promise.all([
          request.unidade_id ? db.getUnitById(request.unidade_id) : Promise.resolve(null),
          updated.unidade_id ? db.getUnitById(updated.unidade_id) : Promise.resolve(null)
        ])
        : [null, null];
      const previousSlot = request.agendado_para
        ? `${request.agendado_para}${request.agendado_ate ? ` até ${request.agendado_ate}` : ''}`
        : 'sem horário agendado';
      const nextSlot = updated.agendado_para
        ? `${updated.agendado_para}${updated.agendado_ate ? ` até ${updated.agendado_ate}` : ''}${(updated.dias_visita || []).length > 1 ? `; ${updated.dias_visita.length} dias de trabalho` : ''}`
        : 'sem horário agendado';
      await db.logAudit({
        user: req.user,
        acao: scheduleWasRemoved ? 'visita_retirada_agenda' : 'visita_agenda_alterada',
        entidade: 'request',
        entidade_id: updated.id,
        detalhes: `Chamado #${updated.numero}: ${previousSlot} → ${nextSlot}; ${request.endereco || 'endereço não informado'} → ${updated.endereco || 'endereço não informado'}${unitChanged ? `; filial ${previousUnit?.nome || 'não informada'} → ${nextUnit?.nome || 'não informada'}` : ''}${request.assigned_technician !== updated.assigned_technician ? `; técnico ${request.assigned_technician || 'não atribuído'} → ${updated.assigned_technician || 'não atribuído'}` : ''}.`
      });
    }

    if (patch.status) {
      const company = await db.getCompanyById(updated.empresa_id);
      const signatureUser = visitaConfirmadaPelaEquipe
        ? await db.getUserById(req.user.sub)
        : updated.assigned_technician
          ? await db.getUserById(updated.assigned_technician)
          : (updated.assigned_analyst ? await db.getUserById(updated.assigned_analyst) : await db.getUserById(req.user.sub));
      const isTechnicalCompletion = patch.status === 'Concluída'
        && (Boolean(patch.hora_checkout) || visitaConfirmadaPelaEquipe);
      const statusEmail = updated.solicitante_email || company?.email;
      if (statusEmail && !isTechnicalCompletion) {
        sendMail({
          to: statusEmail,
          subject: `Atualização do chamado — ${updated.status}`,
          text: `O status do seu chamado "${updated.descricao}" foi atualizado para: ${updated.status}.`,
          signatureUser
        });
      }
      await db.createNotification({
        empresa_id: updated.empresa_id,
        titulo: `Chamado #${updated.numero} atualizado`,
        mensagem: `Novo status: ${updated.status}`,
        link: '/requests'
      });

      if (isTechnicalCompletion) {
        const [approvedContext, equipment, technician] = await Promise.all([
          completionContext || approvedContextForRequest(updated.id),
          db.getEquipmentById(updated.equipamento_id),
          updated.assigned_technician ? db.getUserById(updated.assigned_technician) : Promise.resolve(null)
        ]);
        const unit = approvedContext.budget?.unidade_id
          ? await db.getUnitById(approvedContext.budget.unidade_id)
          : null;
        const approvedParts = visitaConfirmadaPelaEquipe ? [] : approvedContext.parts;
        const emailDestino = updated.solicitante_email || company?.email;
        const completionEmail = buildCompletionEmail({
          request: updated,
          company,
          unit,
          equipment,
          technician,
          approvedParts,
          portalUrl: `${FRONTEND_URL}/requests`,
          administrativeConfirmation: visitaConfirmadaPelaEquipe
        });

        await Promise.all([
          emailDestino
            ? sendMail({ to: emailDestino, subject: completionEmail.subject, text: completionEmail.text, html: completionEmail.html, signatureUser: visitaConfirmadaPelaEquipe ? signatureUser : technician || signatureUser })
            : Promise.resolve()
        ]);
        visitaMilvusSync = true;

        await db.logAudit({
          user: req.user,
          acao: visitaConfirmadaPelaEquipe
            ? 'visita_registrada_como_realizada'
            : 'visita_finalizada',
          entidade: 'request',
          entidade_id: updated.id,
          detalhes: visitaConfirmadaPelaEquipe
            ? `Chamado #${updated.numero}: visita confirmada como realizada administrativamente por ${req.user.name || req.user.role}, para ${effectiveScheduledAt}. O pagamento permanece ${updated.pagamento_status || 'Pendente'}.`
            : `Chamado #${updated.numero} finalizado${updated.teve_adicional ? ` com adicional de R$ ${Number(updated.custo_adicional).toFixed(2)}` : ' sem custo adicional'}${emailDestino ? ` — resumo enviado ao contato do chamado (${emailDestino})` : ' — sem email de destinatário cadastrado'}`
        });
      }
    }

    res.json({
      ...updated,
      ...(agendaMilvusSync !== null ? { agenda_milvus_sincronizada: agendaMilvusSync } : {}),
      ...(visitaMilvusSync !== null ? { milvus_visita_sincronizada: visitaMilvusSync } : {})
    });
  } catch (err) {
    if (err.expose) return res.status(err.statusCode || 502).json({ error: err.message });
    next(err);
  }
}

router.post('/:id/consultar-status-milvus', requireRole('analista', 'gestor'), async (req, res, next) => {
  try {
    const request = await db.getRequestById(req.params.id);
    if (!request?.milvus_codigo) return res.status(404).json({ error: 'Chamado vinculado ao Milvus não encontrado.' });
    if (!process.env.MILVUS_API_TOKEN) return res.status(503).json({ error: 'Integração Milvus não configurada.' });
    const { buscarChamadoPorCodigo } = require('../lib/milvus');
    const { getMilvusCompletion } = require('../lib/milvusTicketStatus');
    if (!await db.reserveMilvusConsulta()) return res.status(429).json({ error: 'A consulta automática está em andamento. Tente novamente depois.' });
    const ticket = await buscarChamadoPorCodigo(request.milvus_codigo);
    if (!ticket) {
      const updated = await db.updateRequest(request.id, {
        status: 'Cancelada',
        milvus_status_confirmado: false,
        milvus_status_verificado_em: new Date().toISOString()
      });
      if (updated) {
        await db.logAudit({
          user: req.user,
          acao: 'chamado_cancelado_ausente_milvus',
          entidade: 'request',
          entidade_id: request.id,
          detalhes: `Chamado #${request.numero} removido da fila ativa porque o ticket Milvus #${request.milvus_codigo} não foi encontrado. O registro histórico foi preservado.`
        });
      }
      return res.json({ removido_da_fila_ativa: true, request: updated });
    }
    const finalizado = getMilvusCompletion(ticket?.status ?? ticket?.chamado_status ?? ticket?.situacao);
    if (finalizado === null) {
      await db.markMilvusRequestChecked(request.id);
      return res.status(422).json({ error: `O chamado #${request.milvus_codigo} existe no Milvus, mas veio sem um status reconhecido. O registro foi mantido.` });
    }
    await db.updateMilvusCompletionFlags([{ codigo: String(request.milvus_codigo), finalizado }]);
    res.json({ finalizado, request: await db.getRequestById(request.id) });
  } catch (err) {
    res.status(502).json({ error: 'Não foi possível consultar o Milvus. O chamado foi mantido.' });
  }
});

router.post('/:id/verificar-encerramento-milvus', requireRole('tecnico', 'gestor'), async (req, res, next) => {
  try {
    const result = await db.withRequestCompletionLock(req.params.id, async () => {
      const request = await db.getRequestById(req.params.id);
      if (!request) return { code: 404, error: 'Chamado não encontrado.' };
      if (req.user.role === 'tecnico' && request.assigned_technician !== req.user.sub) return { code: 403, error: 'Acesso negado.' };
      if (request.status !== 'Concluída' || !request.milvus_codigo || !request.relatorio_visita) {
        return { code: 409, error: 'O chamado precisa estar concluído e vinculado ao Milvus, com serviços realizados.' };
      }
      if (request.milvus_conclusao_enviada_em) return { request };
      const { buscarChamadoPorCodigo } = require('../lib/milvus');
      const { getMilvusCompletion } = require('../lib/milvusTicketStatus');
      const ticket = await buscarChamadoPorCodigo(request.milvus_codigo);
      const completed = getMilvusCompletion(ticket?.status);
      if (completed === null) return { code: 502, error: 'Não foi possível confirmar a situação do ticket no Milvus.' };
      if (!completed) {
        const sent = await syncRequestCompletionToMilvus(request, { technician: req.user.name });
        if (!sent) return { code: 502, error: 'O Milvus não confirmou o encerramento.' };
      }
      const updated = await db.updateRequest(request.id, { milvus_conclusao_enviada_em: new Date().toISOString() });
      await db.logAudit({ user: req.user, acao: 'encerramento_milvus_verificado', entidade: 'request', entidade_id: request.id, detalhes: `Chamado #${request.numero}: encerramento verificado no Milvus.` });
      return { request: updated };
    });
    if (result.busy) return res.status(409).json({ error: 'O chamado está sendo processado. Tente novamente.' });
    if (result.value.error) return res.status(result.value.code).json({ error: result.value.error });
    res.json(result.value.request);
  } catch (err) {
    res.status(502).json({ error: 'Não foi possível consultar o encerramento no Milvus. Tente novamente.' });
  }
});

router.patch('/:id/aprovar-visita', requireRole('tecnico', 'gestor'), async (req, res, next) => {
  try {
    const request = await db.getRequestById(req.params.id);
    if (!request) return res.status(404).json({ error: 'Solicitação não encontrada' });
    if (req.user.role === 'tecnico' && request.assigned_technician !== req.user.sub) {
      return res.status(403).json({ error: 'Você não está atribuído a este chamado.' });
    }
    if (request.status === 'Cancelada') {
      return res.status(409).json({ error: 'Um chamado cancelado não pode ter a visita aprovada.' });
    }
    if (request.status !== 'Concluída') {
      return res.status(409).json({ error: 'Registre a visita como realizada antes de aprovar e liquidar o pagamento.' });
    }
    if (request.pagamento_status === 'Liquidado') {
      return res.status(409).json({ error: 'O pagamento desta visita já está marcado como liquidado.' });
    }

    const liquidadoEm = new Date().toISOString();
    const updated = await db.updateRequest(request.id, {
      pagamento_status: 'Liquidado',
      pagamento_liquidado_em: liquidadoEm,
      pagamento_liquidado_por: req.user.sub
    });
    await db.logAudit({
      user: req.user,
      acao: 'pagamento_visita_liquidado',
      entidade: 'request',
      entidade_id: request.id,
      detalhes: `Chamado #${request.numero}: pagamento da visita marcado como liquidado por ${req.user.name || req.user.role}.`
    });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

router.patch('/:id/desaprovar-visita', requireRole('tecnico', 'gestor'), async (req, res, next) => {
  try {
    const request = await db.getRequestById(req.params.id);
    if (!request) return res.status(404).json({ error: 'Solicitação não encontrada' });
    if (req.user.role === 'tecnico' && request.assigned_technician !== req.user.sub) {
      return res.status(403).json({ error: 'Você não está atribuído a este chamado.' });
    }
    if (request.status !== 'Concluída' || request.pagamento_status !== 'Liquidado') {
      return res.status(409).json({ error: 'Só é possível desaprovar uma visita concluída com pagamento liquidado.' });
    }
    const acceptedTerm = await db.getVisitaAceiteByRequestId(request.id);
    if (acceptedTerm) {
      return res.status(409).json({ error: 'Este chamado tem um termo de conclusão assinado. O gestor precisa excluir o termo antes de desaprovar a visita.' });
    }

    const previousReport = request.relatorio_visita;
    const reopenedStatus = request.agendado_para ? 'Agendada' : 'Aberta';
    const updated = await db.updateRequest(request.id, {
      status: reopenedStatus,
      hora_checkin: null,
      hora_checkout: null,
      confirmacao_tecnico: null,
      confirmacao_tecnico_em: null,
      concluded_at: null,
      relatorio_visita: null,
      milvus_conclusao_enviada_em: null,
      teve_adicional: false,
      adicional_descricao: null,
      custo_adicional: 0,
      observacao_final: null,
      pagamento_status: 'Pendente',
      pagamento_liquidado_em: null,
      pagamento_liquidado_por: null
    });
    const milvusSynced = await syncRequestDisapprovalToMilvus(request, {
      actor: req.user.name || req.user.role,
      previousReport
    });
    await db.logAudit({
      user: req.user,
      acao: 'visita_desaprovada_pagamento_revertido',
      entidade: 'request',
      entidade_id: request.id,
      detalhes: `Chamado #${request.numero}: visita desaprovada por ${req.user.name || req.user.role}; chamado reaberto como ${reopenedStatus}, pagamento voltou para Pendente. Check-in/check-out anteriores: ${request.hora_checkin || 'não registrados'} / ${request.hora_checkout || 'não registrados'}.${previousReport ? ` Relatório anterior: ${previousReport}` : ''}`
    });
    await db.createNotification({
      empresa_id: request.empresa_id,
      titulo: `Visita do chamado #${request.numero} reaberta`,
      mensagem: 'A visita foi desaprovada e o pagamento voltou para Pendente.',
      link: '/requests'
    });
    res.json({ ...updated, milvus_desaprovacao_sincronizada: milvusSynced });
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', requireRole('gestor'), async (req, res, next) => {
  try {
    const existing = await db.getRequestById(req.params.id);
    const result = await db.deleteRequest(req.params.id);
    if (result.blocked) {
      return res.status(409).json({ error: 'Não é possível excluir: existem orçamentos ou contratos vinculados a este chamado' });
    }
    if (!result.deleted) {
      return res.status(404).json({ error: 'Solicitação não encontrada' });
    }
    await db.logAudit({
      user: req.user,
      acao: 'chamado_excluido',
      entidade: 'request',
      entidade_id: req.params.id,
      detalhes: existing ? `Chamado #${existing.numero} — ${existing.descricao}` : null
    });
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

router.patch('/:id/avaliacao', requireRole('cliente'), async (req, res, next) => {
  try {
    const request = await db.getRequestById(req.params.id);
    if (!request) {
      return res.status(404).json({ error: 'Solicitação não encontrada' });
    }
    if (request.empresa_id !== req.user.empresa_id) {
      return res.status(403).json({ error: 'Acesso negado' });
    }
    if (request.status !== 'Concluída') {
      return res.status(400).json({ error: 'Só é possível avaliar chamados concluídos' });
    }

    const nota = Number(req.body.avaliacao);
    if (!Number.isInteger(nota) || nota < 1 || nota > 5) {
      return res.status(400).json({ error: 'Avaliação deve ser um número inteiro de 1 a 5' });
    }

    const updated = await db.updateRequest(request.id, {
      avaliacao: nota,
      avaliacao_comentario: (req.body.comentario || '').trim() || null
    });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

router.patch('/:id/aprovacao-visita', requireRole('cliente'), async (req, res, next) => {
  try {
    const request = await db.getRequestById(req.params.id);
    if (!request) {
      return res.status(404).json({ error: 'Solicitação não encontrada' });
    }
    if (request.empresa_id !== req.user.empresa_id) {
      return res.status(403).json({ error: 'Acesso negado' });
    }
    return res.status(409).json({
      error: 'A visita é autorizada automaticamente quando o cliente aprova o orçamento. Acesse Orçamentos para revisar e responder.'
    });
  } catch (err) {
    next(err);
  }
});

router.get('/:id/relatorio-pdf', async (req, res, next) => {
  try {
    const request = await db.getRequestById(req.params.id);
    if (!request) {
      return res.status(404).json({ error: 'Solicitação não encontrada' });
    }
    if (req.user.role === 'cliente' && request.empresa_id !== req.user.empresa_id) {
      return res.status(403).json({ error: 'Acesso negado' });
    }
    if (!request.relatorio_visita) {
      return res.status(400).json({ error: 'Este chamado ainda não tem relatório de visita' });
    }

    const company = await db.getCompanyById(request.empresa_id);
    const equipment = await db.getEquipmentById(request.equipamento_id);
    const technician = request.assigned_technician ? await db.getUserById(request.assigned_technician) : null;
    const approvedContext = await approvedContextForRequest(request.id);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="relatorio-visita.pdf"');

    const doc = generateVisitReportPdf({ request, company, equipment, technician, approvedParts: approvedContext.parts });
    doc.pipe(res);
    doc.end();
  } catch (err) {
    next(err);
  }
});

async function findContractForRequest(requestId) {
  const budgets = (await db.getBudgets()).filter((b) => b.request_id === requestId && b.status === 'Aprovado');
  for (const budget of budgets) {
    const contract = await db.getContractByBudgetId(budget.id);
    if (contract) return contract;
  }
  return null;
}

async function loadTermoContext(req, res) {
  const request = await db.getRequestById(req.params.id);
  if (!request) {
    res.status(404).json({ error: 'Solicitação não encontrada' });
    return null;
  }
  if (req.user.role === 'cliente' && request.empresa_id !== req.user.empresa_id) {
    res.status(403).json({ error: 'Acesso negado' });
    return null;
  }
  if (!['cliente', 'analista', 'gestor'].includes(req.user.role)) {
    res.status(403).json({ error: 'Acesso negado' });
    return null;
  }
  if (request.status !== 'Concluída') {
    res.status(400).json({ error: 'Só é possível gerar o termo de conclusão para visitas já concluídas' });
    return null;
  }

  const company = await db.getCompanyById(request.empresa_id);
  const approvedContext = await approvedContextForRequest(request.id);
  const unitId = approvedContext.budget?.unidade_id || request.unidade_id;
  const unit = unitId ? await db.getUnitById(unitId) : null;
  const technician = request.assigned_technician ? await db.getUserById(request.assigned_technician) : null;
  const contract = await findContractForRequest(request.id);

  return { request, company, unit, technician, contract, approvedParts: approvedContext.parts };
}

router.get('/:id/termo-conclusao', async (req, res, next) => {
  try {
    const ctx = await loadTermoContext(req, res);
    if (!ctx) return;
    const { request, company, unit, technician, contract, approvedParts } = ctx;

    const aceite = await db.getVisitaAceiteByRequestId(request.id);

    res.json({
      visita: {
        numero: request.numero,
        descricao: request.descricao,
        relatorio_visita: request.relatorio_visita,
        registro_tecnico: buildCompletionSummary({ request, approvedParts, technician: technician?.nome }),
        hora_checkin: request.hora_checkin,
        hora_checkout: request.hora_checkout,
        endereco: request.endereco
      },
      contrato: contract ? { numero: contract.numero, valor_total: contract.valor_total } : null,
      empresa: company ? { razao_social: company.razao_social } : null,
      unidade: unit ? { tipo: unit.tipo, nome: unit.nome } : null,
      tecnico: technician ? { nome: technician.nome } : null,
      versao_termo: TERMO_VERSAO,
      ja_aceito: !!aceite,
      aceite: aceite ? {
        nome_aceitante: aceite.nome_aceitante,
        criado_em: aceite.criado_em,
        codigo_validacao: aceite.codigo_validacao
      } : null
    });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/termo-conclusao', requireRole('cliente'), async (req, res, next) => {
  try {
    const ctx = await loadTermoContext(req, res);
    if (!ctx) return;
    const { request, company, unit, technician, contract, approvedParts } = ctx;

    const existing = await db.getVisitaAceiteByRequestId(request.id);
    if (existing) {
      return res.status(409).json({ error: 'Esta visita já possui um termo de conclusão assinado.' });
    }

    const { nome, documento, cargo, email, telefone, confirmaDados, aceitaTermo } = req.body;
    if (!nome || !String(nome).trim()) {
      return res.status(400).json({ error: 'Informe o nome completo do aceitante' });
    }
    if (!confirmaDados) {
      return res.status(400).json({ error: 'É necessário confirmar que os dados informados estão corretos' });
    }
    if (!aceitaTermo) {
      return res.status(400).json({ error: 'É necessário ler e concordar com o termo de conclusão' });
    }

    const snapshot = {
      visita: {
        numero: request.numero,
        descricao: request.descricao,
        relatorio_visita: request.relatorio_visita,
        registro_tecnico: buildCompletionSummary({ request, approvedParts, technician: technician?.nome }),
        hora_checkin: request.hora_checkin,
        hora_checkout: request.hora_checkout,
        endereco: request.endereco
      },
      contrato: contract ? { numero: contract.numero, valor_total: contract.valor_total } : null,
      empresa: company ? { razao_social: company.razao_social } : null,
      unidade: unit ? { tipo: unit.tipo, nome: unit.nome } : null,
      tecnico: technician ? { nome: technician.nome } : null,
      aceitante: {
        nome: nome.trim(),
        documento: (documento || '').trim(),
        cargo: (cargo || '').trim(),
        email: (email || '').trim(),
        telefone: (telefone || '').trim()
      },
      versao_termo: TERMO_VERSAO,
      declaracao: 'Declaro que acompanhei e/ou estou autorizado a representar o contratante para confirmar a conclusão do serviço descrito acima. Declaro ainda que as informações apresentadas correspondem ao atendimento realizado nesta visita técnica.'
    };

    const snapshotJson = JSON.stringify(snapshot);
    const hash = crypto.createHash('sha256').update(snapshotJson).digest('hex');
    const codigo = `VT-${request.numero}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

    const aceite = await db.createVisitaAceite({
      request_id: request.id,
      contrato_id: contract?.id || null,
      nome_aceitante: nome.trim(),
      documento_aceitante: (documento || '').trim() || null,
      cargo_aceitante: (cargo || '').trim() || null,
      email_aceitante: (email || '').trim() || null,
      telefone_aceitante: (telefone || '').trim() || null,
      ip: req.ip,
      user_agent: req.headers['user-agent'] || null,
      hash_documento: hash,
      codigo_validacao: codigo,
      versao_termo: TERMO_VERSAO,
      snapshot: snapshotJson
    });

    await db.logAudit({
      user: req.user,
      acao: 'termo_conclusao_aceito',
      entidade: 'request',
      entidade_id: request.id,
      detalhes: `Chamado #${request.numero} — termo assinado por ${aceite.nome_aceitante} (código ${codigo})`
    });

    res.status(201).json({
      codigo_validacao: aceite.codigo_validacao,
      criado_em: aceite.criado_em,
      hash_documento: aceite.hash_documento
    });
  } catch (err) {
    next(err);
  }
});

router.get('/:id/termo-conclusao/pdf', async (req, res, next) => {
  try {
    const ctx = await loadTermoContext(req, res);
    if (!ctx) return;
    const { request, company, unit, technician, contract, approvedParts } = ctx;

    const aceite = await db.getVisitaAceiteByRequestId(request.id);
    if (!aceite) {
      return res.status(400).json({ error: 'Esta visita ainda não tem termo de conclusão assinado' });
    }

    const validationUrl = `${FRONTEND_URL}/validar/${aceite.codigo_validacao}`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="termo-conclusao.pdf"');

    const doc = await generateTermoConclusaoPdf({ request, company, unit, technician, contract, aceite, validationUrl, approvedParts });
    doc.pipe(res);
    doc.end();
  } catch (err) {
    next(err);
  }
});

router.delete('/:id/termo-conclusao', requireRole('gestor'), async (req, res, next) => {
  try {
    const request = await db.getRequestById(req.params.id);
    if (!request) {
      return res.status(404).json({ error: 'Solicitação não encontrada' });
    }
    const aceite = await db.getVisitaAceiteByRequestId(request.id);
    if (!aceite) {
      return res.status(404).json({ error: 'Este chamado não tem termo de conclusão assinado' });
    }
    await db.deleteVisitaAceiteByRequestId(request.id);
    await db.logAudit({
      user: req.user,
      acao: 'termo_conclusao_excluido',
      entidade: 'request',
      entidade_id: request.id,
      detalhes: `Chamado #${request.numero} — termo assinado por ${aceite.nome_aceitante} (código ${aceite.codigo_validacao}) excluído`
    });
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

module.exports = router;
