import { useEffect, useMemo, useState } from 'react';
import api from '../api';
import './TechnicianAvailabilityCalendar.css';

const WEEKDAYS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

function dateKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function todayKey() {
  return dateKey(new Date());
}

function formatLongDate(value) {
  return new Date(`${value}T12:00:00`).toLocaleDateString('pt-BR', {
    weekday: 'long', day: 'numeric', month: 'long'
  });
}

function monthLabel(year, month) {
  const label = new Intl.DateTimeFormat('pt-BR', { month: 'long', year: 'numeric' })
    .format(new Date(year, month, 1));
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function buildCalendar(year, month) {
  const firstWeekday = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const cells = Array.from({ length: firstWeekday }, (_, index) => ({ key: `empty-${index}`, empty: true }));
  for (let day = 1; day <= daysInMonth; day += 1) {
    cells.push({ key: dateKey(new Date(year, month, day)), day });
  }
  while (cells.length % 7 !== 0) cells.push({ key: `empty-end-${cells.length}`, empty: true });
  return cells;
}

export default function TechnicianAvailabilityCalendar({ manager = false, readOnly = false }) {
  const teamMode = manager || readOnly;
  const [availabilityDates, setAvailabilityDates] = useState({});
  const [technicians, setTechnicians] = useState([]);
  const [selectedTechnicianId, setSelectedTechnicianId] = useState('');
  const [cursor, setCursor] = useState(() => {
    const date = new Date();
    return { year: date.getFullYear(), month: date.getMonth() };
  });
  const [selectedDate, setSelectedDate] = useState('');
  const [draftAvailable, setDraftAvailable] = useState(false);
  const [draftAvailableFrom, setDraftAvailableFrom] = useState('07:00');
  const [draftAvailableUntil, setDraftAvailableUntil] = useState('');
  const [teamLoading, setTeamLoading] = useState(teamMode);
  const [calendarLoading, setCalendarLoading] = useState(!teamMode);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const selectedTechnician = technicians.find((technician) => technician.id === selectedTechnicianId);

  useEffect(() => {
    if (!teamMode) return undefined;
    let active = true;
    setTeamLoading(true);
    api.get('/users')
      .then(({ data }) => {
        if (active) setTechnicians(data.filter((user) => user.role === 'tecnico' && user.ativo));
      })
      .catch(() => {
        if (active) setError('Não foi possível carregar os técnicos. Atualize a página e tente novamente.');
      })
      .finally(() => {
        if (active) setTeamLoading(false);
      });
    return () => { active = false; };
  }, [teamMode]);

  useEffect(() => {
    if (teamMode && !selectedTechnicianId) {
      setAvailabilityDates({});
      setCalendarLoading(false);
      return undefined;
    }
    let active = true;
    setCalendarLoading(true);
    setError('');
    const url = teamMode
      ? `/technician-availability/team/${encodeURIComponent(selectedTechnicianId)}`
      : '/technician-availability';
    api.get(url)
      .then(({ data }) => {
        if (!active) return;
        setAvailabilityDates(Object.fromEntries(data.map((entry) => [String(entry.date).slice(0, 10), entry])));
      })
      .catch(() => {
        if (active) setError(teamMode
          ? 'Não foi possível carregar os dias disponíveis deste técnico.'
          : 'Não foi possível carregar seus dias disponíveis. Atualize a página e tente novamente.');
      })
      .finally(() => {
        if (active) setCalendarLoading(false);
      });
    return () => { active = false; };
  }, [teamMode, selectedTechnicianId]);

  const cells = useMemo(() => buildCalendar(cursor.year, cursor.month), [cursor.year, cursor.month]);
  const today = todayKey();
  const loading = teamLoading || calendarLoading;
  const savedDaysThisMonth = Object.keys(availabilityDates)
    .filter((key) => key.startsWith(`${cursor.year}-${String(cursor.month + 1).padStart(2, '0')}-`)).length;
  const selectedAvailability = selectedDate ? availabilityDates[selectedDate] : null;
  const isDateAvailable = Boolean(selectedAvailability);
  const hasChanges = Boolean(selectedDate && (
    draftAvailable !== isDateAvailable
    || (draftAvailable && (
      draftAvailableFrom !== (selectedAvailability?.available_from || '07:00')
      || draftAvailableUntil !== (selectedAvailability?.available_until === '23:59' ? '' : selectedAvailability?.available_until || '')
    ))
  ));

  function selectDate(value) {
    setSelectedDate(value);
    const availability = availabilityDates[value];
    setDraftAvailable(Boolean(availability));
    setDraftAvailableFrom(availability?.available_from || '07:00');
    setDraftAvailableUntil(availability?.available_until === '23:59' ? '' : availability?.available_until || '');
    setError('');
    setNotice('');
  }

  function selectTechnician(value) {
    setSelectedTechnicianId(value);
    setAvailabilityDates({});
    setSelectedDate('');
    setError('');
    setNotice('');
  }

  function changeMonth(delta) {
    setSelectedDate('');
    setNotice('');
    setCursor(({ year, month }) => {
      const next = new Date(year, month + delta, 1);
      return { year: next.getFullYear(), month: next.getMonth() };
    });
  }

  async function saveAvailabilityDate() {
    if (!selectedDate || !hasChanges || teamMode) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      if (draftAvailable) {
        const availability = { date: selectedDate, available_from: draftAvailableFrom || '07:00', available_until: draftAvailableUntil || null };
        const { data: savedAvailability } = await api.put(`/technician-availability/${selectedDate}`, availability);
        setAvailabilityDates((current) => ({ ...current, [selectedDate]: savedAvailability }));
        setNotice(`Disponibilidade salva para ${formatLongDate(selectedDate)}.`);
      } else {
        await api.delete(`/technician-availability/${selectedDate}`);
        setAvailabilityDates((current) => {
          const next = { ...current };
          delete next[selectedDate];
          return next;
        });
        setNotice(`Disponibilidade removida para ${formatLongDate(selectedDate)}.`);
      }
    } catch (err) {
      setError(err.response?.data?.error || 'Não foi possível salvar. Tente novamente.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="availability-card" aria-labelledby="availability-title">
      <div className="availability-card__header">
        <div>
          <span className="availability-card__eyebrow">AGENDA DE ATENDIMENTO</span>
          <h3 id="availability-title">{teamMode ? 'Dias disponíveis dos técnicos' : 'Minha disponibilidade'}</h3>
          <p>{teamMode
            ? 'Consulte os dias e horários que cada técnico liberou para agendamento.'
            : 'Marque cada dia em que poderá atender. A equipe só poderá agendar nas datas liberadas por você.'}</p>
        </div>
        <span className="availability-card__count">
          {teamMode && !selectedTechnicianId
            ? 'Selecione um técnico'
            : `${savedDaysThisMonth} dia${savedDaysThisMonth === 1 ? '' : 's'} disponível${savedDaysThisMonth === 1 ? '' : 'is'} neste mês`}
        </span>
      </div>

      {teamMode && (
        <label className="availability-technician-select">
          <span>Técnico</span>
          <select
            className="form-select"
            value={selectedTechnicianId}
            onChange={(event) => selectTechnician(event.target.value)}
            disabled={teamLoading || technicians.length === 0}
          >
            <option value="">{teamLoading ? 'Carregando técnicos…' : 'Selecione um técnico'}</option>
            {technicians.map((technician) => (
              <option key={technician.id} value={technician.id}>{technician.nome}</option>
            ))}
          </select>
        </label>
      )}

      {loading ? (
        <p className="availability-card__state">Carregando calendário…</p>
      ) : teamMode && !selectedTechnicianId ? (
        <div className="availability-manager-empty">
          <strong>{technicians.length ? 'Selecione um técnico para abrir o calendário.' : 'Nenhum técnico ativo cadastrado.'}</strong>
          <p>{technicians.length
            ? 'Escolha um técnico para consultar os dias e horários liberados para agendamento.'
            : 'Cadastre ou ative um técnico para consultar a agenda da equipe.'}</p>
        </div>
      ) : (
        <div className="availability-layout">
          <div className="availability-calendar" aria-label="Calendário de disponibilidade">
            <div className="availability-calendar__toolbar">
              <button type="button" onClick={() => changeMonth(-1)} aria-label="Mês anterior">‹</button>
              <strong>{monthLabel(cursor.year, cursor.month)}</strong>
              <button type="button" onClick={() => changeMonth(1)} aria-label="Mês seguinte">›</button>
            </div>
            <div className="availability-calendar__weekdays">
              {WEEKDAYS.map((day) => <span key={day}>{day}</span>)}
            </div>
            <div className="availability-calendar__grid">
              {cells.map((cell) => {
                if (cell.empty) return <span key={cell.key} className="availability-calendar__empty" />;
                const available = Boolean(availabilityDates[cell.key]);
                const unavailable = !available;
                const isPast = cell.key < today;
                const isSelected = cell.key === selectedDate;
                const classes = [
                  'availability-calendar__day',
                  unavailable && 'is-unavailable',
                  available && 'is-available',
                  isPast && 'is-past',
                  isSelected && 'is-selected',
                  cell.key === today && 'is-today'
                ].filter(Boolean).join(' ');
                const dateLabel = available
                  ? `${formatLongDate(cell.key)}, disponível${availabilityDates[cell.key].available_from ? ` a partir das ${availabilityDates[cell.key].available_from}` : ''}${availabilityDates[cell.key].available_until && availabilityDates[cell.key].available_until !== '23:59' ? ` até ${availabilityDates[cell.key].available_until}` : ''}`
                  : `${formatLongDate(cell.key)}, sem disponibilidade marcada`;
                return (
                  <button
                    key={cell.key}
                    type="button"
                    className={classes}
                    disabled={isPast}
                    onClick={() => selectDate(cell.key)}
                    aria-pressed={isSelected}
                    aria-label={dateLabel}
                    title={available ? 'Disponível para agendamento' : 'Sem disponibilidade marcada'}
                  >
                    <span>{cell.day}</span>
                    {available && <i aria-hidden="true" />}
                  </button>
                );
              })}
            </div>
            <div className="availability-calendar__legend"><i /> Disponível · dias sem marcação não podem ser agendados</div>
          </div>

          <div className="availability-editor">
            {selectedDate ? (
              <>
                <span className="availability-editor__eyebrow">DIA SELECIONADO</span>
                <h4>{formatLongDate(selectedDate)}</h4>
                {teamMode ? (
                  <p className="availability-editor__hint">
                    {isDateAvailable
                      ? `${selectedTechnician?.nome || 'Este técnico'} está disponível${selectedAvailability.available_from ? ` a partir das ${selectedAvailability.available_from}` : ''}${selectedAvailability.available_until && selectedAvailability.available_until !== '23:59' ? ` até ${selectedAvailability.available_until}` : ', durante todo o dia'}.`
                      : `${selectedTechnician?.nome || 'Este técnico'} ainda não marcou este dia como disponível.`}
                  </p>
                ) : (
                  <>
                    <label className="availability-editor__toggle">
                      <input
                        type="checkbox"
                        checked={draftAvailable}
                        onChange={(event) => { setDraftAvailable(event.target.checked); setNotice(''); }}
                      />
                      <span className="availability-editor__switch" aria-hidden="true" />
                      <span>Estou disponível neste dia</span>
                    </label>
                    {draftAvailable && (
                      <div className="availability-editor__time-range">
                        <label className="availability-editor__time">
                          <span>Disponível a partir das</span>
                          <input type="time" value={draftAvailableFrom} onChange={(event) => { setDraftAvailableFrom(event.target.value); setNotice(''); }} />
                        </label>
                        <label className="availability-editor__time">
                          <span>Até (opcional)</span>
                          <input type="time" value={draftAvailableUntil} min={draftAvailableFrom} onChange={(event) => { setDraftAvailableUntil(event.target.value); setNotice(''); }} />
                        </label>
                      </div>
                    )}
                    <button
                      type="button"
                      className="availability-editor__save"
                      onClick={saveAvailabilityDate}
                      disabled={!hasChanges || saving}
                    >
                      {saving ? 'Salvando…' : draftAvailable ? 'Salvar disponibilidade' : 'Remover disponibilidade'}
                    </button>
                    <p className="availability-editor__hint">
                      {isDateAvailable && !hasChanges
                        ? 'Este dia pode receber visitas dentro do horário informado.'
                        : !isDateAvailable && !hasChanges
                          ? 'Este dia fica fechado para novos agendamentos até você marcá-lo como disponível.'
                          : 'Salve a alteração para atualizar sua agenda.'}
                    </p>
                  </>
                )}
              </>
            ) : (
              <div className="availability-editor__empty">
                <span aria-hidden="true">↖</span>
                <strong>Selecione um dia no calendário</strong>
                <p>{teamMode
                  ? `Veja se ${selectedTechnician?.nome || 'o técnico'} liberou a data para visitas.`
                  : 'Marque no calendário todos os dias em que poderá atender.'}</p>
              </div>
            )}
          </div>
        </div>
      )}
      {error && <p className="availability-card__message is-error" role="alert">{error}</p>}
      {notice && <p className="availability-card__message is-success" role="status">{notice}</p>}
    </section>
  );
}
