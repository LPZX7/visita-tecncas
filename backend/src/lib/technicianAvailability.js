const db = require('./db');

function currentDateTimeInSaoPaulo() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}T${values.hour}:${values.minute}`;
}

function availabilityErrorForSlot(availability, day) {
  if (!availability) return `O técnico ainda não marcou disponibilidade para ${day.date}.`;
  const start = String(day.start || '').slice(0, 5);
  const end = String(day.end || '').slice(0, 5);
  const availableFrom = String(availability.available_from || '07:00').slice(0, 5);
  const availableUntil = String(availability.available_until || '').slice(0, 5);
  if (start < availableFrom || (availableUntil && (start >= availableUntil || (end && end > availableUntil)))) {
    return `O horário de ${day.date} está fora da disponibilidade do técnico${availableUntil ? ` (${availableFrom}–${availableUntil})` : `, a partir das ${availableFrom}`}.`;
  }
  return null;
}

async function validateTechnicianAvailabilityForDays(technicianId, days) {
  const now = currentDateTimeInSaoPaulo();
  for (const day of days || []) {
    const start = String(day.start || '').slice(0, 5);
    if (!start || `${day.date}T${start}` < now) continue;
    const availability = await db.getTechnicianAvailabilityForDate(technicianId, day.date);
    const error = availabilityErrorForSlot(availability, day);
    if (error) return error;
  }
  return null;
}

module.exports = { availabilityErrorForSlot, validateTechnicianAvailabilityForDays };
