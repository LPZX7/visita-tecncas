import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../api';

export default function MilvusIntegration() {
  const [runs, setRuns] = useState([]);
  const [pending, setPending] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  async function load() {
    const [history, queue] = await Promise.all([api.get('/milvus-import/historico'), api.get('/milvus-import', { params: { status: 'pendente' } })]);
    setRuns(history.data);
    setPending(queue.data);
  }
  useEffect(() => { load().catch(() => setError('Não foi possível carregar a integração.')); }, []);
  async function sync() {
    setBusy(true); setError(''); setMessage('');
    try {
      const { data } = await api.post('/milvus-import/sync');
      setMessage(`Sincronização concluída. ${data.novos} novos, ${data.importados_automaticamente} importados.`);
      await load();
    } catch (err) { setError(err.response?.data?.error || 'Falha ao sincronizar.'); }
    finally { setBusy(false); }
  }
  return <div>
    <h2 className="page-title">Integração Milvus</h2>
    <p className="section-text">Acompanhe as sincronizações e os chamados que precisam de revisão.</p>
    {error && <div className="alert alert-error">{error}</div>}
    {message && <div className="alert alert-success">{message}</div>}
    <div className="row-actions">
      <button className="btn btn-primary" onClick={sync} disabled={busy}>{busy ? 'Sincronizando…' : 'Sincronizar agora'}</button>
      <Link className="btn btn-outline" to="/milvus-import">Revisar chamados pendentes ({pending.length})</Link>
    </div>
    <h3>Últimas sincronizações</h3>
    {!runs.length && <p>Nenhuma sincronização registrada ainda.</p>}
    {runs.map((run) => <div key={run.id} className="panel-card">
      <strong>{new Date(run.iniciado_em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })} · {run.status}</strong>
      <p>{run.erro || `${run.resultado?.encontrados || 0} encontrados · ${run.resultado?.novos || 0} novos · ${run.resultado?.importados_automaticamente || 0} importados · ${run.resultado?.aguardando_revisao || 0} em revisão`}</p>
      {run.resultado?.consulta && <p className="detail-muted">
        {run.resultado.consulta.categoria?.categoria_secundaria || run.resultado.consulta.categoria?.categoria_primaria}
        {' · '}Página {run.resultado.consulta.pagina} de {run.resultado.consulta.ultima_pagina}
      </p>}
    </div>)}
    <h3>Chamados aguardando revisão</h3>
    {pending.slice(0, 20).map((ticket) => <p key={ticket.id}>#{ticket.milvus_codigo} · {ticket.cliente_nome || 'Empresa não identificada'} · {ticket.auto_observacao || 'Revisão pendente'}</p>)}
  </div>;
}
