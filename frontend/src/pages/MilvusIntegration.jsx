import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../api';

export default function MilvusIntegration() {
  const [runs, setRuns] = useState([]);
  const [pending, setPending] = useState([]);
  const [error, setError] = useState('');
  async function load() {
    const [history, queue] = await Promise.all([api.get('/milvus-import/historico'), api.get('/milvus-import', { params: { status: 'pendente' } })]);
    setRuns(history.data);
    setPending(queue.data);
  }
  useEffect(() => {
    const refresh = () => load().then(() => setError('')).catch(() => setError('Não foi possível carregar a integração.'));
    refresh();
    const timer = setInterval(refresh, 30000);
    return () => clearInterval(timer);
  }, []);
  return <div>
    <h2 className="page-title">Integração Milvus</h2>
    <p className="section-text">A sincronização acontece automaticamente. Esta tela se atualiza a cada 30 segundos.</p>
    {error && <div className="alert alert-error">{error}</div>}
    <div className="row-actions">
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
