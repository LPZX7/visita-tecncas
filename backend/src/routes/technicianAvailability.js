const express = require('express');
const db = require('../lib/db');
const { verifyToken, requireRole } = require('../lib/auth');

const router = express.Router();
router.use(verifyToken);

function isValidDateKey(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

function todayInSaoPaulo() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function currentDateTimeInSaoPaulo() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}T${values.hour}:${values.minute}`;
}

function validateFutureDate(date, res) {
  if (!isValidDateKey(date)) {
    res.status(400).json({ error: 'Informe uma data válida no formato AAAA-MM-DD' });
    return false;
  }
  if (date < todayInSaoPaulo()) {
    res.status(400).json({ error: 'Não é possível alterar a indisponibilidade de uma data passada' });
    return false;
  }
  return true;
}

async function findActiveTechnician(technicianId, res) {
  const technician = await db.getUserById(technicianId);
  if (!technician || technician.role !== 'tecnico' || !technician.ativo) {
    res.status(404).json({ error: 'Técnico ativo não encontrado' });
    return null;
  }
  return technician;
}

router.get('/team', requireRole('gestor', 'analista'), async (req, res, next) => {
  try {
    res.json(await db.getTeamTechnicianUnavailability(todayInSaoPaulo()));
  } catch (err) {
    next(err);
  }
});

router.get('/distribution', requireRole('gestor', 'analista'), async (req, res, next) => {
  try {
    const date = String(req.query.date || todayInSaoPaulo());
    if (!isValidDateKey(date)) return res.status(400).json({ error: 'Data inválida.' });
    const time = String(req.query.time || '');
    if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return res.status(400).json({ error: 'Horário inválido.' });
    const end = String(req.query.end || '');
    if (end && (!/^([01]\d|2[0-3]):[0-5]\d$/.test(end) || end <= time)) return res.status(400).json({ error: 'Horário de fim inválido.' });
    const except = String(req.query.except || '');
    const technicians = (await db.getUsers()).filter((user) => user.role === 'tecnico' && user.ativo);
    const rows = await Promise.all(technicians.map(async (user) => {
      const [unavailability, bookings, conflict] = await Promise.all([
        db.getTechnicianUnavailabilityForDate(user.id, date),
        db.getTechnicianBookingsForDate(user.id, date),
        time ? db.getTechnicianBookingAt(user.id, `${date}T${time}`, end ? `${date}T${end}` : null, except) : Promise.resolve(null)
      ]);
      const slotIsPast = date < todayInSaoPaulo()
        || Boolean(time && `${date}T${time}` < currentDateTimeInSaoPaulo());
      const isUnavailable = Boolean(unavailability && !slotIsPast);
      return {
        id: user.id,
        nome: user.nome,
        indisponivel: isUnavailable,
        ocupado: Boolean(conflict),
        visitas: bookings.length
      };
    }));
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

router.get('/team/:technicianId', requireRole('gestor', 'analista'), async (req, res, next) => {
  try {
    const technician = await findActiveTechnician(req.params.technicianId, res);
    if (!technician) return;
    res.json(await db.getTechnicianUnavailability(technician.id));
  } catch (err) {
    next(err);
  }
});

router.get('/', requireRole('tecnico'), async (req, res, next) => {
  try {
    res.json(await db.getTechnicianUnavailability(req.user.sub));
  } catch (err) {
    next(err);
  }
});

router.put('/team/:technicianId/:date', requireRole('gestor', 'analista'), async (req, res, next) => {
  try {
    if (!validateFutureDate(req.params.date, res)) return;
    const technician = await findActiveTechnician(req.params.technicianId, res);
    if (!technician) return;
    const bookings = await db.getTechnicianBookingsForDate(technician.id, req.params.date);
    if (bookings.length) {
      return res.status(409).json({ error: 'Este dia tem visitas agendadas. Remarque as visitas antes de bloquear a data.' });
    }
    await db.deleteTechnicianAvailability(technician.id, req.params.date);
    res.json(await db.setTechnicianUnavailable(technician.id, req.params.date));
  } catch (err) {
    next(err);
  }
});

router.delete('/team/:technicianId/:date', requireRole('gestor', 'analista'), async (req, res, next) => {
  try {
    if (!validateFutureDate(req.params.date, res)) return;
    const technician = await findActiveTechnician(req.params.technicianId, res);
    if (!technician) return;
    await db.deleteTechnicianUnavailable(technician.id, req.params.date);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

router.put('/:date', requireRole('tecnico'), async (req, res, next) => {
  try {
    if (!validateFutureDate(req.params.date, res)) return;
    const bookings = await db.getTechnicianBookingsForDate(req.user.sub, req.params.date);
    if (bookings.length) {
      return res.status(409).json({ error: 'Este dia tem visitas agendadas. Peça para remarcar antes de marcar sua indisponibilidade.' });
    }
    await db.deleteTechnicianAvailability(req.user.sub, req.params.date);
    res.json(await db.setTechnicianUnavailable(req.user.sub, req.params.date));
  } catch (err) {
    next(err);
  }
});

router.delete('/:date', requireRole('tecnico'), async (req, res, next) => {
  try {
    if (!validateFutureDate(req.params.date, res)) return;
    await db.deleteTechnicianUnavailable(req.user.sub, req.params.date);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

module.exports = router;
