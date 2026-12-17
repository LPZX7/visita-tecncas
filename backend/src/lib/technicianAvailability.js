const db = require('./db');

function currentDateTimeInSaoPaulo() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}T${values.hour}:${values.minute}`;
}

async function validateTechnicianAvailabilityForDays(technicianId, days) {
  const now = currentDateTimeInSaoPaulo();
  for (const day of days || []) {
    const start = String(day.start || '').slice(0, 5);
    if (!start || `${day.date}T${start}` < now) continue;
    const unavailability = await db.getTechnicianUnavailabilityForDate(technicianId, day.date);
    if (unavailability) return `O técnico marcou indisponibilidade para ${day.date}. Escolha outra data.`;
  }
  return null;
}

module.exports = { validateTechnicianAvailabilityForDays };
