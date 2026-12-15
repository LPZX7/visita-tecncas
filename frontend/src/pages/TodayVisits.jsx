import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../api';
import MapLink from '../components/MapLink';

function todayKey() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

export default function TodayVisits() {
  const [requests, setRequests] = useState([]);
  const [manual, setManual] = useState([]);
  const [companies, setCompanies] = useState([]);
  const [error, setError] = useState('');
  const today = todayKey();
  useEffect(() => {
    Promise.all([api.get('/requests'), api.get('/manual-visits'), api.get('/companies')])
      .then(([r, m, c]) => { setRequests(r.data); setManual(m.data); setCompanies(c.data); })
      .catch(() => setError('Não foi possível carregar sua agenda.'));
  }, []);
  const visits = [...requests, ...manual].filter((visit) => !['Cancelada'].includes(visit.status) && !visit.agenda_oculta)
    .flatMap((visit) => {
      const days = visit.status === 'Concluída' && visit.dias_atendimento_realizados?.length
        ? visit.dias_atendimento_realizados : visit.dias_visita?.length ? visit.dias_visita : [];
      const day = days.find((entry) => (entry.date || entry.data) === today);
      const start = day?.start || day?.inicio || (String(visit.agendado_para || '').startsWith(today) ? String(visit.agendado_para).slice(11, 16) : '');
      return start ? [{ ...visit, todayStart: start }] : [];
    }).sort((a, b) => a.todayStart.localeCompare(b.todayStart));
  return <div>
    <h2 className="page-title">Minha agenda de hoje</h2>
    <p className="section-text">{today.split('-').reverse().join('/')} · Horário de Brasília</p>
    {error && <div className="alert alert-error">{error}</div>}
    {!visits.length && <p>Nenhuma visita para hoje.</p>}
    {visits.map((visit) => <article className="panel-card" key={visit.id}>
      <strong>{visit.todayStart} · {visit.empresa_nome || companies.find((company) => company.id === visit.empresa_id)?.razao_social || 'Empresa'}</strong>
      <p>{visit.milvus_codigo ? `Milvus #${visit.milvus_codigo} · ` : ''}{visit.status}</p>
      <p>{visit.descricao}</p><p>{visit.endereco || 'Endereço não informado'}</p>
      <div className="row-actions"><MapLink address={visit.endereco} label="Abrir no Google Maps" />
        <Link className="btn btn-outline btn-sm" to={visit.manual_visit ? '/agenda' : `/requests#request-${visit.id}`}>Ver atendimento</Link>
      </div>
    </article>)}
    <Link className="btn btn-primary" to="/agenda">Abrir calendário</Link>
  </div>;
}
