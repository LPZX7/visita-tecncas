const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const { v4: uuid } = require('uuid');
const { buildVisitApprovalPatchFromBudget } = require('./approvalSync');
const { scheduleDaysForVisit, scheduleDaysFromVisit } = require('./scheduleDays');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : undefined
});
const completionLockPool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : undefined,
  max: 2,
  idleTimeoutMillis: 1000
});

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    nome TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    senha_hash TEXT NOT NULL,
    role TEXT NOT NULL,
    empresa_id TEXT,
    ativo INTEGER NOT NULL DEFAULT 1,
    criado_em TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS empresas (
    id TEXT PRIMARY KEY,
    razao_social TEXT NOT NULL,
    nome_fantasia TEXT,
    cnpj TEXT NOT NULL,
    endereco TEXT NOT NULL,
    telefone TEXT,
    email TEXT,
    responsavel TEXT,
    modelo_cobranca TEXT,
    status TEXT NOT NULL DEFAULT 'ativo',
    criado_em TEXT NOT NULL,
    atualizado_em TEXT
  );

  CREATE TABLE IF NOT EXISTS unidades (
    id TEXT PRIMARY KEY,
    empresa_id TEXT NOT NULL REFERENCES empresas(id),
    nome TEXT NOT NULL,
    tipo TEXT NOT NULL DEFAULT 'Filial',
    endereco TEXT,
    telefone TEXT,
    responsavel TEXT,
    criado_em TEXT NOT NULL,
    atualizado_em TEXT
  );

  ALTER TABLE unidades ADD COLUMN IF NOT EXISTS codigo TEXT;
  ALTER TABLE unidades ADD COLUMN IF NOT EXISTS cnpj TEXT;
  ALTER TABLE unidades ADD COLUMN IF NOT EXISTS cep TEXT;
  ALTER TABLE unidades ADD COLUMN IF NOT EXISTS numero TEXT;
  ALTER TABLE unidades ADD COLUMN IF NOT EXISTS complemento TEXT;
  ALTER TABLE unidades ADD COLUMN IF NOT EXISTS bairro TEXT;
  ALTER TABLE unidades ADD COLUMN IF NOT EXISTS cidade TEXT;
  ALTER TABLE unidades ADD COLUMN IF NOT EXISTS estado TEXT;
  ALTER TABLE unidades ADD COLUMN IF NOT EXISTS email TEXT;
  ALTER TABLE unidades ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ativo';
  ALTER TABLE unidades ADD COLUMN IF NOT EXISTS valor_deslocamento_padrao REAL;
  ALTER TABLE unidades ADD COLUMN IF NOT EXISTS milvus_endereco_key TEXT;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_unidades_sede_unica ON unidades(empresa_id) WHERE tipo = 'Sede';

  ALTER TABLE users ADD COLUMN IF NOT EXISTS unidade_id TEXT REFERENCES unidades(id);
  ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar TEXT;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS liberado_para_chamado INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS milvus_email TEXT;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS milvus_nome TEXT;
  CREATE TABLE IF NOT EXISTS technician_availability (
    technician_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    available_on DATE NOT NULL,
    available_from TEXT NOT NULL DEFAULT '07:00',
    available_until TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (technician_id, available_on)
  );
  ALTER TABLE technician_availability ADD COLUMN IF NOT EXISTS available_from TEXT NOT NULL DEFAULT '07:00';
  CREATE TABLE IF NOT EXISTS technician_unavailability (
    technician_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    unavailable_on DATE NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (technician_id, unavailable_on)
  );
  UPDATE users SET milvus_email = lower(email)
  WHERE milvus_email IS NULL AND role IN ('tecnico', 'analista');
  UPDATE users SET milvus_nome = nome
  WHERE milvus_nome IS NULL AND role IN ('tecnico', 'analista');
  CREATE UNIQUE INDEX IF NOT EXISTS idx_users_milvus_email
  ON users(lower(milvus_email)) WHERE milvus_email IS NOT NULL;

  ALTER TABLE empresas ADD COLUMN IF NOT EXISTS inscricao_estadual TEXT;
  ALTER TABLE empresas ALTER COLUMN endereco DROP NOT NULL;
  ALTER TABLE empresas ADD COLUMN IF NOT EXISTS milvus_cliente_token TEXT;

  CREATE TABLE IF NOT EXISTS equipamentos (
    id TEXT PRIMARY KEY,
    empresa_id TEXT NOT NULL REFERENCES empresas(id),
    modelo TEXT NOT NULL,
    numero_serie TEXT NOT NULL,
    local_instalacao TEXT,
    data_instalacao TEXT,
    garantia_ate TEXT,
    criado_em TEXT NOT NULL,
    atualizado_em TEXT
  );

  ALTER TABLE equipamentos ADD COLUMN IF NOT EXISTS unidade_id TEXT REFERENCES unidades(id);
  ALTER TABLE equipamentos ADD COLUMN IF NOT EXISTS real BOOLEAN NOT NULL DEFAULT TRUE;
  UPDATE equipamentos
    SET real = FALSE
    WHERE lower(trim(numero_serie)) IN ('a definir', 'definir', 'n/a', 'na', 'sem serie', 'não informado', 'nao informado');

  CREATE TABLE IF NOT EXISTS equipamento_modelos (
    id TEXT PRIMARY KEY,
    nome TEXT NOT NULL,
    criado_em TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_equipamento_modelos_nome ON equipamento_modelos(lower(nome));
  ALTER TABLE equipamento_modelos ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON TABLE equipamento_modelos FROM PUBLIC, anon, authenticated, service_role;

  CREATE TABLE IF NOT EXISTS pecas (
    id TEXT PRIMARY KEY,
    codigo TEXT NOT NULL,
    nome TEXT NOT NULL,
    categoria TEXT NOT NULL,
    preco_unitario REAL NOT NULL,
    estoque INTEGER NOT NULL DEFAULT 0,
    fornecedor TEXT,
    criado_em TEXT NOT NULL,
    atualizado_em TEXT
  );

  ALTER TABLE pecas ADD COLUMN IF NOT EXISTS bomcontrole_id BIGINT;
  ALTER TABLE pecas ADD COLUMN IF NOT EXISTS sincronizado_em TEXT;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_pecas_bomcontrole_id ON pecas(bomcontrole_id) WHERE bomcontrole_id IS NOT NULL;

  CREATE TABLE IF NOT EXISTS regras_cobranca (
    id TEXT PRIMARY KEY,
    empresa_id TEXT NOT NULL,
    tipo TEXT NOT NULL,
    valor_base REAL NOT NULL,
    visitas_incluidas INTEGER NOT NULL DEFAULT 0,
    criado_em TEXT NOT NULL,
    atualizado_em TEXT
  );

  CREATE TABLE IF NOT EXISTS requests (
    id TEXT PRIMARY KEY,
    numero INTEGER,
    empresa_id TEXT NOT NULL REFERENCES empresas(id),
    equipamento_id TEXT REFERENCES equipamentos(id),
    unidade_id TEXT REFERENCES unidades(id),
    descricao TEXT NOT NULL,
    urgencia TEXT NOT NULL DEFAULT 'Normal',
    endereco TEXT,
    status TEXT NOT NULL DEFAULT 'Aberta',
    assigned_technician TEXT,
    agendado_para TEXT,
    hora_checkin TEXT,
    hora_checkout TEXT,
    relatorio_visita TEXT,
    avaliacao INTEGER,
    avaliacao_comentario TEXT,
    aberto_por TEXT,
    criado_em TEXT NOT NULL,
    atualizado_em TEXT,
    concluded_at TEXT
  );

  ALTER TABLE requests ALTER COLUMN equipamento_id DROP NOT NULL;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS unidade_id TEXT REFERENCES unidades(id);
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS milvus_codigo TEXT;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS milvus_id TEXT;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS milvus_finalizado BOOLEAN NOT NULL DEFAULT FALSE;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS milvus_status_verificado_em TEXT;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS milvus_status_confirmado BOOLEAN NOT NULL DEFAULT FALSE;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS milvus_ticket_pai TEXT;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS milvus_conclusao_enviada_em TEXT;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS aprovacao_cliente TEXT;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS data_aprovacao_cliente TEXT;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS solicitante_email TEXT;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS aprovacao_nome TEXT;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS aprovacao_cpf TEXT;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS aprovacao_telefone TEXT;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS teve_adicional BOOLEAN NOT NULL DEFAULT FALSE;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS adicional_descricao TEXT;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS custo_adicional REAL NOT NULL DEFAULT 0;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS observacao_final TEXT;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS assigned_analyst TEXT;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS agendado_ate TEXT;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS dias_visita JSONB NOT NULL DEFAULT '[]'::jsonb;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS dias_atendimento_realizados JSONB NOT NULL DEFAULT '[]'::jsonb;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS tecnico_atendimento_realizado TEXT;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS agenda_oculta BOOLEAN NOT NULL DEFAULT FALSE;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS confirmacao_tecnico TEXT;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS confirmacao_tecnico_em TEXT;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS pagamento_status TEXT NOT NULL DEFAULT 'Pendente';
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS pagamento_liquidado_em TEXT;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS pagamento_liquidado_por TEXT;
  CREATE TABLE IF NOT EXISTS manual_visits (
    id TEXT PRIMARY KEY,
    assigned_technician TEXT NOT NULL REFERENCES users(id),
    empresa_id TEXT REFERENCES empresas(id),
    empresa_nome TEXT NOT NULL,
    endereco TEXT NOT NULL,
    descricao TEXT NOT NULL,
    agendado_para TEXT NOT NULL,
    agendado_ate TEXT,
    status TEXT NOT NULL DEFAULT 'Agendada',
    criado_por TEXT NOT NULL REFERENCES users(id),
    criado_em TEXT NOT NULL,
    atualizado_em TEXT NOT NULL,
    CHECK (agendado_ate IS NULL OR agendado_ate > agendado_para)
  );
  ALTER TABLE manual_visits ADD COLUMN IF NOT EXISTS dias_visita JSONB NOT NULL DEFAULT '[]'::jsonb;
  ALTER TABLE manual_visits ADD COLUMN IF NOT EXISTS agenda_oculta BOOLEAN NOT NULL DEFAULT FALSE;
  ALTER TABLE manual_visits ADD COLUMN IF NOT EXISTS unidade_id TEXT REFERENCES unidades(id);
  CREATE INDEX IF NOT EXISTS idx_manual_visits_technician_schedule
    ON manual_visits(assigned_technician, agendado_para);
  ALTER TABLE manual_visits ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON TABLE manual_visits FROM PUBLIC, anon, authenticated, service_role;
  UPDATE requests AS r SET assigned_analyst = r.aberto_por
  FROM users AS u
  WHERE r.assigned_analyst IS NULL AND r.aberto_por = u.id AND u.role = 'analista';
  CREATE TABLE IF NOT EXISTS budgets (
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL REFERENCES requests(id),
    draft_by TEXT,
    regra_cobranca_id TEXT NOT NULL REFERENCES regras_cobranca(id),
    base_total REAL NOT NULL DEFAULT 0,
    pecas_total REAL NOT NULL DEFAULT 0,
    mao_obra_total REAL NOT NULL DEFAULT 0,
    total REAL NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'Rascunho',
    deslocamento REAL NOT NULL DEFAULT 0,
    urgencia REAL NOT NULL DEFAULT 0,
    horas_trabalho REAL NOT NULL DEFAULT 0,
    criado_em TEXT NOT NULL,
    atualizado_em TEXT
  );

  ALTER TABLE budgets ALTER COLUMN regra_cobranca_id DROP NOT NULL;
  ALTER TABLE budgets ADD COLUMN IF NOT EXISTS empresa_id TEXT REFERENCES empresas(id);
  ALTER TABLE budgets ADD COLUMN IF NOT EXISTS unidade_id TEXT REFERENCES unidades(id);
  ALTER TABLE budgets ADD COLUMN IF NOT EXISTS motivo_troca TEXT;
  ALTER TABLE budgets ADD COLUMN IF NOT EXISTS servico_realizado TEXT;
  ALTER TABLE budgets ADD COLUMN IF NOT EXISTS observacoes_tecnicas TEXT;
  ALTER TABLE budgets ADD COLUMN IF NOT EXISTS aprovado_em TEXT;
  ALTER TABLE budgets ADD COLUMN IF NOT EXISTS autorizado_por TEXT;
  ALTER TABLE budgets ADD COLUMN IF NOT EXISTS milvus_codigo TEXT;
  ALTER TABLE budgets ADD COLUMN IF NOT EXISTS aprovacao_nome TEXT;
  ALTER TABLE budgets ADD COLUMN IF NOT EXISTS aprovacao_cpf TEXT;
  ALTER TABLE budgets ADD COLUMN IF NOT EXISTS aprovacao_telefone TEXT;

  CREATE TABLE IF NOT EXISTS orcamento_itens (
    id TEXT PRIMARY KEY,
    orcamento_id TEXT NOT NULL REFERENCES budgets(id),
    peca_id TEXT,
    valor_unitario REAL NOT NULL,
    quantidade INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS contratos (
    id TEXT PRIMARY KEY,
    numero TEXT NOT NULL UNIQUE,
    orcamento_id TEXT NOT NULL UNIQUE REFERENCES budgets(id),
    empresa_id TEXT NOT NULL REFERENCES empresas(id),
    request_id TEXT NOT NULL REFERENCES requests(id),
    valor_total REAL NOT NULL,
    status TEXT NOT NULL DEFAULT 'Ativo',
    criado_em TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS notificacoes (
    id TEXT PRIMARY KEY,
    empresa_id TEXT NOT NULL REFERENCES empresas(id),
    titulo TEXT NOT NULL,
    mensagem TEXT,
    link TEXT,
    lida INTEGER NOT NULL DEFAULT 0,
    criado_em TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS milvus_chamados_pendentes (
    id TEXT PRIMARY KEY,
    milvus_codigo TEXT NOT NULL UNIQUE,
    milvus_id TEXT,
    assunto TEXT,
    descricao TEXT,
    cliente_nome TEXT,
    cliente_email TEXT,
    cliente_telefone TEXT,
    cliente_contato TEXT,
    status TEXT NOT NULL DEFAULT 'pendente',
    request_id TEXT REFERENCES requests(id),
    raw_json TEXT,
    criado_em TEXT NOT NULL,
    atualizado_em TEXT
  );

  ALTER TABLE milvus_chamados_pendentes ADD COLUMN IF NOT EXISTS auto_observacao TEXT;

  CREATE INDEX IF NOT EXISTS idx_milvus_pendentes_status ON milvus_chamados_pendentes(status);

  UPDATE requests AS r
  SET milvus_codigo = m.milvus_codigo
  FROM milvus_chamados_pendentes AS m
  WHERE m.request_id = r.id AND r.milvus_codigo IS NULL;

  UPDATE requests AS r
  SET milvus_id = m.milvus_id
  FROM milvus_chamados_pendentes AS m
  WHERE m.request_id = r.id AND r.milvus_id IS NULL AND m.milvus_id IS NOT NULL;

  UPDATE budgets AS b
  SET milvus_codigo = r.milvus_codigo
  FROM requests AS r
  WHERE b.request_id = r.id AND b.milvus_codigo IS NULL AND r.milvus_codigo IS NOT NULL;

  CREATE TABLE IF NOT EXISTS visita_aceites (
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE REFERENCES requests(id),
    contrato_id TEXT REFERENCES contratos(id),
    nome_aceitante TEXT NOT NULL,
    documento_aceitante TEXT,
    cargo_aceitante TEXT,
    email_aceitante TEXT,
    telefone_aceitante TEXT,
    ip TEXT,
    user_agent TEXT,
    hash_documento TEXT NOT NULL,
    codigo_validacao TEXT NOT NULL UNIQUE,
    versao_termo TEXT NOT NULL,
    snapshot TEXT NOT NULL,
    criado_em TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_visita_aceites_codigo ON visita_aceites(codigo_validacao);

  CREATE TABLE IF NOT EXISTS milvus_sync_runs (
    id TEXT PRIMARY KEY,
    iniciado_em TEXT NOT NULL,
    terminado_em TEXT,
    status TEXT NOT NULL,
    resultado JSONB NOT NULL DEFAULT '{}'::jsonb,
    erro TEXT
  );
  ALTER TABLE milvus_sync_runs ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON TABLE milvus_sync_runs FROM PUBLIC, anon, authenticated, service_role;
  CREATE TABLE IF NOT EXISTS milvus_consulta_controle (
    id INTEGER PRIMARY KEY,
    proxima_em TIMESTAMPTZ NOT NULL DEFAULT '-infinity',
    categoria INTEGER NOT NULL DEFAULT 1,
    paginas JSONB NOT NULL DEFAULT '[1,1,1]'::jsonb
  );
  ALTER TABLE milvus_consulta_controle ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON TABLE milvus_consulta_controle FROM PUBLIC, anon, authenticated, service_role;
  INSERT INTO milvus_consulta_controle (id) VALUES (1) ON CONFLICT DO NOTHING;
  CREATE TABLE IF NOT EXISTS milvus_pais_pendentes (
    codigo TEXT PRIMARY KEY,
    verificado_em TEXT
  );
  ALTER TABLE milvus_pais_pendentes ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON milvus_pais_pendentes FROM PUBLIC, anon, authenticated, service_role;
  CREATE TABLE IF NOT EXISTS milvus_duplicados_arquivados (
    codigo TEXT PRIMARY KEY,
    principal_codigo TEXT NOT NULL,
    arquivado_em TEXT NOT NULL,
    dados JSONB NOT NULL
  );
  ALTER TABLE milvus_duplicados_arquivados ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON milvus_duplicados_arquivados FROM PUBLIC, anon, authenticated, service_role;
  DO $$
  BEGIN
    IF NOT EXISTS (
      SELECT 1 FROM requests WHERE milvus_codigo IS NOT NULL
      GROUP BY milvus_codigo HAVING COUNT(*) > 1
    ) THEN
      CREATE UNIQUE INDEX IF NOT EXISTS idx_requests_milvus_codigo_unico
        ON requests(milvus_codigo) WHERE milvus_codigo IS NOT NULL;
    END IF;
  END; $$;
  ALTER TABLE requests ADD COLUMN IF NOT EXISTS fotos_atendimento JSONB NOT NULL DEFAULT '[]'::jsonb;
  CREATE TABLE IF NOT EXISTS audit_log (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    user_nome TEXT,
    acao TEXT NOT NULL,
    entidade TEXT NOT NULL,
    entidade_id TEXT,
    detalhes TEXT,
    criado_em TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_audit_log_criado_em ON audit_log(criado_em DESC);
  CREATE INDEX IF NOT EXISTS idx_unidades_empresa ON unidades(empresa_id);
  CREATE INDEX IF NOT EXISTS idx_equipamentos_empresa ON equipamentos(empresa_id);
  CREATE INDEX IF NOT EXISTS idx_requests_empresa ON requests(empresa_id);
  CREATE INDEX IF NOT EXISTS idx_budgets_request ON budgets(request_id);
  CREATE INDEX IF NOT EXISTS idx_itens_orcamento ON orcamento_itens(orcamento_id);
  CREATE INDEX IF NOT EXISTS idx_contratos_empresa ON contratos(empresa_id);
  CREATE INDEX IF NOT EXISTS idx_notificacoes_empresa ON notificacoes(empresa_id);
`;

function now() {
  return new Date().toISOString();
}

function withDefaults(obj) {
  const out = {};
  for (const key of Object.keys(obj)) {
    out[key] = obj[key] === undefined ? null : obj[key];
  }
  return out;
}

function toUser(row) {
  if (!row) return null;
  return { ...row, ativo: !!row.ativo, liberado_para_chamado: !!row.liberado_para_chamado };
}

async function seedDefaultAdmin() {
  const { rows } = await pool.query('SELECT COUNT(*) AS n FROM users');
  const count = Number(rows[0].n);
  if (count > 0) return;
  const email = process.env.ADMIN_EMAIL || 'admin@empresa.com';
  const password = process.env.ADMIN_PASSWORD || 'admin123';
  if (process.env.NODE_ENV === 'production' && (!process.env.ADMIN_PASSWORD || process.env.ADMIN_PASSWORD === 'change-me-in-production')) {
    throw new Error('ADMIN_PASSWORD forte é obrigatório para inicializar um banco vazio em produção.');
  }
  if (!process.env.ADMIN_PASSWORD) {
    console.warn('[aviso] ADMIN_PASSWORD não definido — usando senha padrão insegura "admin123". Configure ADMIN_PASSWORD antes de ir para produção.');
  }
  await pool.query(
    'INSERT INTO users (id, nome, email, senha_hash, role, empresa_id, ativo, criado_em) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
    [uuid(), 'Administrador', email, bcrypt.hashSync(password, 10), 'gestor', null, 1, now()]
  );
}

// Peças básicas de catraca, cadastradas com valor provisório — ajustar o
// custo real no catálogo antes de usar em orçamentos que vão para
// aprovação do cliente.
const VALOR_PROVISORIO_AVISO = 'Valor provisório (custo estimado x2) — revisar o custo real e ajustar antes de aprovar orçamentos.';
const DEFAULT_CATRACA_PARTS = [
  { codigo: 'CATR-BRACO', nome: 'Braço da catraca', categoria: 'Catraca', preco_unitario: 200 },
  { codigo: 'CATR-TECLADO', nome: 'Teclado', categoria: 'Catraca', preco_unitario: 150 },
  { codigo: 'CATR-PLACA', nome: 'Placa eletrônica', categoria: 'Catraca', preco_unitario: 350 },
  { codigo: 'CATR-FONTE', nome: 'Fonte de alimentação', categoria: 'Catraca', preco_unitario: 120 },
  { codigo: 'CATR-BRACO-INOX', nome: 'Braço de catraca em aço inox', categoria: 'Catraca · Mecânica', preco_unitario: 0 },
  { codigo: 'CATR-BRACO-PONTA', nome: 'Ponteira para braço de catraca', categoria: 'Catraca · Mecânica', preco_unitario: 0 },
  { codigo: 'CATR-CUBO', nome: 'Cubo central do mecanismo', categoria: 'Catraca · Mecânica', preco_unitario: 0 },
  { codigo: 'CATR-MOLA', nome: 'Mola de retorno do braço', categoria: 'Catraca · Mecânica', preco_unitario: 0 },
  { codigo: 'CATR-TRAVA', nome: 'Conjunto de trava mecânica', categoria: 'Catraca · Mecânica', preco_unitario: 0 },
  { codigo: 'CATR-SOLENOIDE-12V', nome: 'Solenoide 12V para catraca', categoria: 'Catraca · Mecânica', preco_unitario: 0 },
  { codigo: 'CATR-AMORTECEDOR', nome: 'Amortecedor do mecanismo', categoria: 'Catraca · Mecânica', preco_unitario: 0 },
  { codigo: 'CATR-ROLAMENTO', nome: 'Rolamento do eixo central', categoria: 'Catraca · Mecânica', preco_unitario: 0 },
  { codigo: 'CATR-SENSOR-GIRO', nome: 'Sensor de giro / passagem', categoria: 'Catraca · Eletrônica', preco_unitario: 0 },
  { codigo: 'CATR-SENSOR-OPTICO', nome: 'Sensor óptico de posição', categoria: 'Catraca · Eletrônica', preco_unitario: 0 },
  { codigo: 'CATR-PLACA-CONTROLE', nome: 'Placa controladora de catraca', categoria: 'Catraca · Eletrônica', preco_unitario: 0 },
  { codigo: 'CATR-LEITOR-PROX', nome: 'Leitor de proximidade RFID', categoria: 'Catraca · Acesso', preco_unitario: 0 },
  { codigo: 'CATR-LEITOR-BIO', nome: 'Leitor biométrico', categoria: 'Catraca · Acesso', preco_unitario: 0 },
  { codigo: 'CATR-DISPLAY', nome: 'Display indicador de acesso', categoria: 'Catraca · Eletrônica', preco_unitario: 0 },
  { codigo: 'CATR-PICTOGRAMA', nome: 'Pictograma luminoso direcional', categoria: 'Catraca · Acabamento', preco_unitario: 0 },
  { codigo: 'CATR-TAMPA', nome: 'Tampa superior da catraca', categoria: 'Catraca · Acabamento', preco_unitario: 0 },
  { codigo: 'CATR-CHICOTE', nome: 'Chicote elétrico interno', categoria: 'Catraca · Elétrica', preco_unitario: 0 },
  { codigo: 'CATR-FUSIVEL', nome: 'Fusível de proteção', categoria: 'Catraca · Elétrica', preco_unitario: 0 },
  { codigo: 'CATR-BATERIA', nome: 'Bateria de backup', categoria: 'Catraca · Elétrica', preco_unitario: 0 },
  { codigo: 'CATR-FECHADURA', nome: 'Fechadura para gabinete', categoria: 'Catraca · Acabamento', preco_unitario: 0 }
];

// Renomeia peças de um deploy anterior que ainda estejam com o prefixo
// "REVISAR-" no código, em vez de duplicar.
const LEGACY_CODE_RENAMES = [
  ['REVISAR-CATR-BRACO', 'CATR-BRACO'],
  ['REVISAR-CATR-TECLADO', 'CATR-TECLADO'],
  ['REVISAR-CATR-PLACA', 'CATR-PLACA'],
  ['REVISAR-CATR-FONTE', 'CATR-FONTE']
];

async function seedCatracaParts() {
  for (const [oldCodigo, newCodigo] of LEGACY_CODE_RENAMES) {
    const { rows: jaExiste } = await pool.query('SELECT id FROM pecas WHERE codigo = $1', [newCodigo]);
    if (jaExiste[0]) continue;
    const { rows: legado } = await pool.query('SELECT id FROM pecas WHERE codigo = $1', [oldCodigo]);
    if (legado[0]) {
      await pool.query('UPDATE pecas SET codigo = $1 WHERE id = $2', [newCodigo, legado[0].id]);
    }
  }

  for (const part of DEFAULT_CATRACA_PARTS) {
    const { rows } = await pool.query('SELECT id FROM pecas WHERE codigo = $1', [part.codigo]);
    if (rows[0]) continue;
    await pool.query(
      'INSERT INTO pecas (id, codigo, nome, categoria, preco_unitario, estoque, fornecedor, criado_em) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [uuid(), part.codigo, part.nome, part.categoria, part.preco_unitario, 0, part.preco_unitario > 0 ? VALOR_PROVISORIO_AVISO : 'Valor a definir', now()]
    );
  }
}

// Modelos ficam em um catálogo global; eles não representam aparelhos instalados.
async function seedEquipmentModels() {
  const { rows: existingModels } = await pool.query(
    'SELECT DISTINCT modelo AS nome FROM equipamentos WHERE trim(modelo) <> \'\''
  );
  const models = new Set(['Catraca Revolution', 'Top Fit', ...existingModels.map((row) => row.nome.trim())]);
  for (const nome of models) {
    await pool.query(
      'INSERT INTO equipamento_modelos (id, nome, criado_em) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [uuid(), nome, now()]
    );
  }
}

// Contato da unidade Escola Viva (Cucinare) — duas pessoas solicitam
// chamados por essa unidade, então ficam combinadas no único campo de
// responsável/email/telefone que a unidade tem. Não sobrescreve se a
// unidade já tiver um responsável preenchido (edição manual tem prioridade).
async function seedEscolaVivaContato() {
  const { rows: empresaRows } = await pool.query(
    "SELECT id FROM empresas WHERE lower(razao_social) LIKE '%cucinare%' OR lower(nome_fantasia) LIKE '%cucinare%' LIMIT 1"
  );
  const empresaId = empresaRows[0]?.id;
  if (!empresaId) return;

  const { rows: unitRows } = await pool.query(
    "SELECT id, responsavel FROM unidades WHERE empresa_id = $1 AND lower(nome) LIKE '%escola viva%' LIMIT 1",
    [empresaId]
  );
  const unit = unitRows[0];
  if (!unit || unit.responsavel) return;

  await pool.query(
    'UPDATE unidades SET responsavel = $1, email = $2, telefone = $3, atualizado_em = $4 WHERE id = $5',
    ['Cristiane / Fabiana', 'escolaviva@quitanda.com,gimi2@cucinare.com.br', '(11) 97058-7835 / (11) 95425-6056', now(), unit.id]
  );
}

async function initDb() {
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await pool.query(SCHEMA_SQL);
      await seedDefaultAdmin();
      await seedCatracaParts();
      await seedEquipmentModels();
      await seedEscolaVivaContato();
      return;
    } catch (err) {
      const retryable = String(err.code || '').startsWith('08')
        || /timeout|failed to connect|connection terminated/i.test(String(err.message || ''));
      if (!retryable || attempt === maxAttempts) throw err;
      const delayMs = 2000 * attempt;
      console.warn(`[db] Banco indisponível durante a inicialização; nova tentativa em ${delayMs / 1000}s (${attempt}/${maxAttempts}).`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

// ---------- generic partial-update helper ----------

async function updateRow(table, id, patch, { touchUpdatedAt = true, executor = pool, bookingTechnicianId = null } = {}) {
  const fields = { ...patch };
  if (touchUpdatedAt) fields.atualizado_em = now();

  const keys = Object.keys(fields);
  if (keys.length === 0) return;

  const jsonbFields = new Set(['dias_visita', 'dias_atendimento_realizados', 'fotos_atendimento']);
  const setClause = keys.map((key, idx) => `${key} = $${idx + 1}${jsonbFields.has(key) ? '::jsonb' : ''}`).join(', ');
  const values = keys.map((key) => {
    if (fields[key] === undefined) return null;
    return jsonbFields.has(key) ? JSON.stringify(fields[key]) : fields[key];
  });
  values.push(id);
  let guard = '';
  if (bookingTechnicianId) {
    values.push(bookingTechnicianId);
    guard = ` AND NOT milvus_finalizado AND hora_checkin IS NULL AND hora_checkout IS NULL
      AND concluded_at IS NULL AND ((status = 'Aberta' AND (assigned_technician IS NULL OR assigned_technician = $${values.length}))
      OR (status = 'Agendada' AND assigned_technician = $${values.length}))`;
  }
  const result = await executor.query(`UPDATE ${table} SET ${setClause} WHERE id = $${keys.length + 1}${guard}`, values);
  return result.rowCount;
}

async function safeDelete(table, id) {
  try {
    const result = await pool.query(`DELETE FROM ${table} WHERE id = $1`, [id]);
    return { deleted: result.rowCount > 0, blocked: false };
  } catch (err) {
    if (err.code === '23503') {
      return { deleted: false, blocked: true };
    }
    throw err;
  }
}

// ---------- users ----------

async function getUsers() {
  const { rows } = await pool.query('SELECT * FROM users ORDER BY criado_em DESC');
  return rows.map(toUser);
}

async function getUserById(id) {
  const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [id]);
  return toUser(rows[0] || null);
}

async function getTechnicianAvailability(technicianId) {
  const { rows } = await pool.query(
    'SELECT available_on::text AS date, available_from, available_until FROM technician_availability WHERE technician_id = $1 ORDER BY available_on',
    [technicianId]
  );
  return rows;
}

async function getTechnicianAvailabilityForDate(technicianId, date) {
  const { rows } = await pool.query(
    `SELECT available_on::text AS date, available_from, available_until
     FROM technician_availability
     WHERE technician_id = $1 AND available_on = $2::date`,
    [technicianId, date]
  );
  return rows[0] || null;
}

async function getTeamTechnicianAvailability(fromDate) {
  const { rows } = await pool.query(
    `SELECT availability.technician_id, users.nome AS technician_name,
            availability.available_on::text AS date, availability.available_from, availability.available_until
     FROM technician_availability AS availability
     INNER JOIN users ON users.id = availability.technician_id
     WHERE users.role = 'tecnico' AND users.ativo = 1 AND availability.available_on >= $1::date
     ORDER BY availability.available_on, users.nome`,
    [fromDate]
  );
  return rows;
}

async function getTvAgendaUnavailableTechnicians(fromDate, toDate) {
  const { rows } = await pool.query(
    `SELECT COALESCE(NULLIF(users.milvus_nome, ''), users.nome) AS technician_name,
            calendar_dates.day::date::text AS date
     FROM generate_series($1::date, $2::date, interval '1 day') AS calendar_dates(day)
     CROSS JOIN users
     LEFT JOIN technician_availability AS availability
       ON availability.technician_id = users.id
      AND availability.available_on = calendar_dates.day::date
     WHERE users.role = 'tecnico'
       AND users.ativo = 1
       AND availability.technician_id IS NULL
     ORDER BY calendar_dates.day, users.nome`,
    [fromDate, toDate]
  );
  return rows;
}

async function setTechnicianAvailability(technicianId, date, availableFrom, availableUntil) {
  const updatedAt = now();
  const { rows } = await pool.query(
    `INSERT INTO technician_availability (technician_id, available_on, available_from, available_until, updated_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (technician_id, available_on)
     DO UPDATE SET available_from = EXCLUDED.available_from,
                   available_until = EXCLUDED.available_until,
                   updated_at = EXCLUDED.updated_at
     RETURNING available_on::text AS date, available_from, available_until`,
    [technicianId, date, availableFrom, availableUntil, updatedAt]
  );
  return rows[0];
}

async function deleteTechnicianAvailability(technicianId, date) {
  const { rowCount } = await pool.query(
    'DELETE FROM technician_availability WHERE technician_id = $1 AND available_on = $2',
    [technicianId, date]
  );
  return rowCount > 0;
}

async function getTechnicianUnavailability(technicianId) {
  const { rows } = await pool.query(
    'SELECT unavailable_on::text AS date FROM technician_unavailability WHERE technician_id = $1 ORDER BY unavailable_on',
    [technicianId]
  );
  return rows;
}

async function getTechnicianUnavailabilityForDate(technicianId, date) {
  const { rows } = await pool.query(
    'SELECT unavailable_on::text AS date FROM technician_unavailability WHERE technician_id = $1 AND unavailable_on = $2::date',
    [technicianId, date]
  );
  return rows[0] || null;
}

async function getTeamTechnicianUnavailability(fromDate) {
  const { rows } = await pool.query(
    `SELECT unavailability.technician_id, users.nome AS technician_name,
            unavailability.unavailable_on::text AS date
     FROM technician_unavailability AS unavailability
     INNER JOIN users ON users.id = unavailability.technician_id
     WHERE users.role = 'tecnico' AND users.ativo = 1 AND unavailability.unavailable_on >= $1::date
     ORDER BY unavailability.unavailable_on, users.nome`,
    [fromDate]
  );
  return rows;
}

async function setTechnicianUnavailable(technicianId, date) {
  const updatedAt = now();
  const { rows } = await pool.query(
    `INSERT INTO technician_unavailability (technician_id, unavailable_on, updated_at)
     VALUES ($1, $2, $3)
     ON CONFLICT (technician_id, unavailable_on)
     DO UPDATE SET updated_at = EXCLUDED.updated_at
     RETURNING unavailable_on::text AS date`,
    [technicianId, date, updatedAt]
  );
  return rows[0];
}

async function deleteTechnicianUnavailable(technicianId, date) {
  const { rowCount } = await pool.query(
    'DELETE FROM technician_unavailability WHERE technician_id = $1 AND unavailable_on = $2',
    [technicianId, date]
  );
  return rowCount > 0;
}

async function getTechnicianBookingAt(technicianId, scheduledAt, scheduledUntil, exceptRequestId) {
  const requestedDate = String(scheduledAt || '').slice(0, 10);
  const requestedStart = String(scheduledAt || '').slice(11, 16);
  const requestedEnd = scheduledUntil ? String(scheduledUntil).slice(11, 16) : '';
  const { rows } = await pool.query(
    `SELECT id, numero, agendado_para, agendado_ate, dias_visita FROM requests
     WHERE assigned_technician = $1
       AND id <> $2
       AND status NOT IN ('Cancelada', 'Concluída')
       AND agenda_oculta = FALSE
     UNION ALL
     SELECT id, NULL::integer AS numero, agendado_para, agendado_ate, dias_visita FROM manual_visits
     WHERE assigned_technician = $1
       AND id <> $2
       AND status NOT IN ('Cancelada', 'Concluída')
       AND agenda_oculta = FALSE
     `,
    [technicianId, exceptRequestId]
  );
  for (const visit of rows) {
    const day = scheduleDaysForVisit(visit).find((entry) => entry.date === requestedDate);
    if (!day) continue;
    const overlaps = requestedEnd
      ? (day.start < requestedEnd && (day.end ? day.end > requestedStart : day.start >= requestedStart))
      : day.start === requestedStart || Boolean(day.end && day.start < requestedStart && day.end > requestedStart);
    if (overlaps) return visit;
  }
  return null;
}

async function getTechnicianBookingsForDate(technicianId, date) {
  const { rows } = await pool.query(
    `SELECT id, numero, agendado_para, agendado_ate, dias_visita FROM requests
     WHERE assigned_technician = $1
       AND agenda_oculta = FALSE
       AND status NOT IN ('Cancelada', 'Concluída')
     UNION ALL
     SELECT id, NULL::integer AS numero, agendado_para, agendado_ate, dias_visita FROM manual_visits
     WHERE assigned_technician = $1
       AND agenda_oculta = FALSE
       AND status NOT IN ('Cancelada', 'Concluída')
     ORDER BY agendado_para`,
    [technicianId]
  );
  return rows.flatMap((visit) => scheduleDaysFromVisit(visit)
    .filter((day) => day.agendado_para.startsWith(`${date}T`)));
}

async function getTvAgendaVisits(fromDateTime, untilDateTime) {
  const [{ rows: requestRows }, { rows: manualRows }] = await Promise.all([
    pool.query(
    `SELECT requests.milvus_codigo,
            (work_day.day->>'date') || 'T' || (work_day.day->>'start') AS agendado_para,
            CASE WHEN NULLIF(work_day.day->>'end', '') IS NULL THEN NULL
                 ELSE (work_day.day->>'date') || 'T' || (work_day.day->>'end') END AS agendado_ate,
            requests.status, requests.confirmacao_tecnico, NULL::text AS manual_id,
            COALESCE(NULLIF(users.milvus_nome, ''), users.nome) AS technician_name,
            users.avatar AS technician_avatar,
            COALESCE(NULLIF(empresas.nome_fantasia, ''), empresas.razao_social) AS company_name,
            unidades.tipo AS unit_type, unidades.nome AS unit_name,
            unidades.cidade, unidades.estado, NULL::text AS manual_address
     FROM requests
     LEFT JOIN users ON users.id = COALESCE(requests.tecnico_atendimento_realizado, requests.assigned_technician)
     LEFT JOIN empresas ON empresas.id = requests.empresa_id
     LEFT JOIN equipamentos ON equipamentos.id = requests.equipamento_id
     LEFT JOIN unidades ON unidades.id = equipamentos.unidade_id
     CROSS JOIN LATERAL jsonb_array_elements(
       CASE WHEN requests.status = 'Concluída' AND jsonb_array_length(requests.dias_atendimento_realizados) > 0 THEN requests.dias_atendimento_realizados
            WHEN jsonb_array_length(requests.dias_visita) > 0 THEN requests.dias_visita
            ELSE jsonb_build_array(jsonb_build_object(
              'date', substring(requests.agendado_para from 1 for 10),
              'start', substring(requests.agendado_para from 12 for 5),
              'end', substring(requests.agendado_ate from 12 for 5)
            )) END
     ) AS work_day(day)
     WHERE requests.status IN ('Agendada', 'Concluída')
       AND (requests.status = 'Concluída' OR requests.hora_checkout IS NULL)
       AND requests.agenda_oculta = FALSE
       AND requests.assigned_technician IS NOT NULL
       AND requests.milvus_codigo IS NOT NULL
       AND (work_day.day->>'date') || 'T' || (work_day.day->>'start') >= $1
       AND (work_day.day->>'date') || 'T' || (work_day.day->>'start') < $2
     ORDER BY agendado_para ASC
     LIMIT 120`,
      [fromDateTime, untilDateTime]
    ),
    pool.query(
      `SELECT NULL::text AS milvus_codigo,
              (work_day.day->>'date') || 'T' || (work_day.day->>'start') AS agendado_para,
              CASE WHEN NULLIF(work_day.day->>'end', '') IS NULL THEN NULL
                   ELSE (work_day.day->>'date') || 'T' || (work_day.day->>'end') END AS agendado_ate,
              manual_visits.status, NULL::text AS confirmacao_tecnico, manual_visits.id AS manual_id,
              COALESCE(NULLIF(users.milvus_nome, ''), users.nome) AS technician_name,
              users.avatar AS technician_avatar,
              COALESCE(NULLIF(empresas.nome_fantasia, ''), NULLIF(manual_visits.empresa_nome, ''), empresas.razao_social) AS company_name,
              NULL::text AS unit_type, NULL::text AS unit_name,
              NULL::text AS cidade, NULL::text AS estado, manual_visits.endereco AS manual_address
       FROM manual_visits
       LEFT JOIN users ON users.id = manual_visits.assigned_technician
       LEFT JOIN empresas ON empresas.id = manual_visits.empresa_id
       CROSS JOIN LATERAL jsonb_array_elements(
         CASE WHEN jsonb_array_length(manual_visits.dias_visita) > 0 THEN manual_visits.dias_visita
              ELSE jsonb_build_array(jsonb_build_object(
                'date', substring(manual_visits.agendado_para from 1 for 10),
                'start', substring(manual_visits.agendado_para from 12 for 5),
                'end', substring(manual_visits.agendado_ate from 12 for 5)
              )) END
       ) AS work_day(day)
       WHERE manual_visits.status IN ('Agendada', 'Concluída')
         AND manual_visits.agenda_oculta = FALSE
         AND (work_day.day->>'date') || 'T' || (work_day.day->>'start') >= $1
         AND (work_day.day->>'date') || 'T' || (work_day.day->>'start') < $2
       ORDER BY agendado_para ASC
       LIMIT 120`,
      [fromDateTime, untilDateTime]
    )
  ]);
  const rows = [...requestRows, ...manualRows]
    .sort((a, b) => a.agendado_para.localeCompare(b.agendado_para))
    .slice(0, 120);
  return rows.map((row) => ({
    milvus_codigo: row.milvus_codigo,
    manual_id: row.manual_id,
    agendado_para: row.agendado_para,
    agendado_ate: row.agendado_ate,
    status: row.status,
    technician_name: row.technician_name || 'Técnico não definido',
    technician_avatar: row.technician_avatar || null,
    company_name: row.company_name || 'Empresa não definida',
    local: row.manual_address || [
      [row.unit_type, row.unit_name].filter(Boolean).join(' — '),
      [row.cidade, row.estado].filter(Boolean).join('/')
    ].filter(Boolean).join(' · ') || 'Local cadastrado no chamado',
    confirmacao: row.manual_id
      ? 'Registro manual'
      : row.confirmacao_tecnico === 'confirmada' ? 'Confirmada' : 'Aguardando confirmação'
  }));
}

async function findUserByEmail(email) {
  const { rows } = await pool.query('SELECT * FROM users WHERE lower(email) = lower($1)', [email || '']);
  return toUser(rows[0] || null);
}

async function findUserByMilvusEmail(email) {
  const { rows } = await pool.query('SELECT * FROM users WHERE lower(milvus_email) = lower($1)', [email || '']);
  return toUser(rows[0] || null);
}

async function createUser({ nome, email, senha_hash, role, empresa_id = null, unidade_id = null, milvus_email = null, milvus_nome = null, ativo = true }) {
  const user = { id: uuid(), nome, email, senha_hash, role, empresa_id, unidade_id, milvus_email, milvus_nome, ativo: ativo ? 1 : 0, criado_em: now() };
  await pool.query(
    'INSERT INTO users (id, nome, email, senha_hash, role, empresa_id, unidade_id, milvus_email, milvus_nome, ativo, criado_em) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
    [user.id, user.nome, user.email, user.senha_hash, user.role, user.empresa_id, user.unidade_id, user.milvus_email, user.milvus_nome, user.ativo, user.criado_em]
  );
  return toUser(user);
}

async function updateUser(id, patch) {
  const { rows } = await pool.query('SELECT id FROM users WHERE id = $1', [id]);
  if (!rows[0]) return null;
  const fields = { ...patch };
  if ('ativo' in fields) fields.ativo = fields.ativo ? 1 : 0;
  if ('liberado_para_chamado' in fields) fields.liberado_para_chamado = fields.liberado_para_chamado ? 1 : 0;
  await updateRow('users', id, fields, { touchUpdatedAt: false });
  return getUserById(id);
}

// aberto_por/assigned_analyst/assigned_technician (requests) e draft_by
// (budgets) não têm FK
// de banco para users — checamos na aplicação para não deixar chamado ou
// orçamento com um autor/técnico "órfão" ao excluir o usuário.
async function deleteUser(id) {
  const { rows: reqRows } = await pool.query(
    'SELECT COUNT(*) AS n FROM requests WHERE aberto_por = $1 OR assigned_analyst = $1 OR assigned_technician = $1',
    [id]
  );
  if (Number(reqRows[0].n) > 0) return { deleted: false, blocked: true };

  const { rows: budgetRows } = await pool.query('SELECT COUNT(*) AS n FROM budgets WHERE draft_by = $1', [id]);
  if (Number(budgetRows[0].n) > 0) return { deleted: false, blocked: true };

  return safeDelete('users', id);
}

// ---------- empresas ----------

async function getCompanies() {
  const { rows } = await pool.query('SELECT * FROM empresas ORDER BY criado_em DESC');
  return rows;
}

async function getCompanyById(id) {
  const { rows } = await pool.query('SELECT * FROM empresas WHERE id = $1', [id]);
  return rows[0] || null;
}

async function createCompany(company) {
  const row = withDefaults({ id: uuid(), ...company, criado_em: now() });
  await pool.query(
    `INSERT INTO empresas (id, razao_social, nome_fantasia, cnpj, inscricao_estadual, endereco, telefone, email, responsavel, modelo_cobranca, status, criado_em, milvus_cliente_token)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [row.id, row.razao_social, row.nome_fantasia, row.cnpj, row.inscricao_estadual, row.endereco, row.telefone, row.email, row.responsavel, row.modelo_cobranca, row.status, row.criado_em, row.milvus_cliente_token || null]
  );
  return getCompanyById(row.id);
}

async function updateCompany(id, patch) {
  const existing = await getCompanyById(id);
  if (!existing) return null;
  await updateRow('empresas', id, patch);
  return getCompanyById(id);
}

async function deleteCompany(id) {
  return safeDelete('empresas', id);
}

// ---------- unidades ----------

async function getUnits(empresa_id) {
  if (empresa_id) {
    const { rows } = await pool.query('SELECT * FROM unidades WHERE empresa_id = $1 ORDER BY criado_em DESC', [empresa_id]);
    return rows;
  }
  const { rows } = await pool.query('SELECT * FROM unidades ORDER BY criado_em DESC');
  return rows;
}

async function getUnitById(id) {
  const { rows } = await pool.query('SELECT * FROM unidades WHERE id = $1', [id]);
  return rows[0] || null;
}

async function createUnit(unit) {
  const row = withDefaults({
    id: uuid(),
    ...unit,
    status: unit.status || 'ativo',
    criado_em: now()
  });
  await pool.query(
    `INSERT INTO unidades (id, empresa_id, nome, tipo, codigo, cnpj, cep, endereco, numero, complemento, bairro, cidade, estado, responsavel, telefone, email, status, valor_deslocamento_padrao, criado_em, milvus_endereco_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)`,
    [row.id, row.empresa_id, row.nome, row.tipo, row.codigo, row.cnpj, row.cep, row.endereco, row.numero, row.complemento, row.bairro, row.cidade, row.estado, row.responsavel, row.telefone, row.email, row.status, row.valor_deslocamento_padrao ?? null, row.criado_em, row.milvus_endereco_key || null]
  );
  return getUnitById(row.id);
}

async function updateUnit(id, patch) {
  const existing = await getUnitById(id);
  if (!existing) return null;
  await updateRow('unidades', id, patch);
  return getUnitById(id);
}

async function deleteUnit(id) {
  return safeDelete('unidades', id);
}

// ---------- equipamentos ----------

async function getEquipments() {
  const { rows } = await pool.query('SELECT * FROM equipamentos WHERE real = TRUE ORDER BY criado_em DESC');
  return rows;
}

async function getEquipmentModels() {
  const { rows } = await pool.query('SELECT nome FROM equipamento_modelos ORDER BY lower(nome)');
  return rows.map((row) => row.nome);
}

async function saveEquipmentModel(nome, executor = pool) {
  const normalized = String(nome || '').trim();
  if (!normalized) return;
  await executor.query(
    'INSERT INTO equipamento_modelos (id, nome, criado_em) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
    [uuid(), normalized, now()]
  );
}

async function getEquipmentById(id) {
  const { rows } = await pool.query('SELECT * FROM equipamentos WHERE id = $1', [id]);
  return rows[0] || null;
}

async function createEquipment(equipment) {
  const row = withDefaults({ id: uuid(), ...equipment, criado_em: now() });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO equipamentos (id, empresa_id, unidade_id, modelo, numero_serie, local_instalacao, data_instalacao, garantia_ate, criado_em, real)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, TRUE)`,
      [row.id, row.empresa_id, row.unidade_id, row.modelo, row.numero_serie, row.local_instalacao, row.data_instalacao, row.garantia_ate, row.criado_em]
    );
    await saveEquipmentModel(row.modelo, client);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  return getEquipmentById(row.id);
}

async function updateEquipment(id, patch) {
  const existing = await getEquipmentById(id);
  if (!existing) return null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await updateRow('equipamentos', id, patch, { executor: client });
    if (patch.modelo !== undefined) await saveEquipmentModel(patch.modelo, client);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  return getEquipmentById(id);
}

async function deleteEquipment(id) {
  return safeDelete('equipamentos', id);
}

// ---------- pecas ----------

async function getParts() {
  const { rows } = await pool.query('SELECT * FROM pecas ORDER BY criado_em DESC');
  return rows;
}

async function getPartById(id) {
  const { rows } = await pool.query('SELECT * FROM pecas WHERE id = $1', [id]);
  return rows[0] || null;
}

async function createPart(part) {
  const row = withDefaults({ id: uuid(), ...part, criado_em: now() });
  await pool.query(
    `INSERT INTO pecas (id, codigo, nome, categoria, preco_unitario, estoque, fornecedor, criado_em)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [row.id, row.codigo, row.nome, row.categoria, row.preco_unitario, row.estoque, row.fornecedor, row.criado_em]
  );
  return getPartById(row.id);
}

async function updatePart(id, patch) {
  const existing = await getPartById(id);
  if (!existing) return null;
  await updateRow('pecas', id, patch);
  return getPartById(id);
}

async function upsertBomControlePart(part) {
  const { rows } = await pool.query('SELECT id FROM pecas WHERE bomcontrole_id = $1', [part.bomcontrole_id]);
  const sincronizado_em = now();
  if (rows[0]) {
    await updateRow('pecas', rows[0].id, {
      codigo: part.codigo,
      nome: part.nome,
      preco_unitario: part.preco_unitario,
      estoque: part.estoque,
      sincronizado_em
    });
    return { created: false, part: await getPartById(rows[0].id) };
  }
  const created = await createPart(part);
  await updateRow('pecas', created.id, { bomcontrole_id: part.bomcontrole_id, sincronizado_em });
  return { created: true, part: await getPartById(created.id) };
}

async function deletePart(id) {
  return safeDelete('pecas', id);
}

// ---------- regras_cobranca ----------

async function getPricingRules() {
  const { rows } = await pool.query('SELECT * FROM regras_cobranca ORDER BY criado_em DESC');
  return rows;
}

async function getPricingRuleById(id) {
  const { rows } = await pool.query('SELECT * FROM regras_cobranca WHERE id = $1', [id]);
  return rows[0] || null;
}

async function createPricingRule(rule) {
  const row = withDefaults({ id: uuid(), ...rule, criado_em: now() });
  await pool.query(
    `INSERT INTO regras_cobranca (id, empresa_id, tipo, valor_base, visitas_incluidas, criado_em)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [row.id, row.empresa_id, row.tipo, row.valor_base, row.visitas_incluidas, row.criado_em]
  );
  return getPricingRuleById(row.id);
}

async function updatePricingRule(id, patch) {
  const existing = await getPricingRuleById(id);
  if (!existing) return null;
  await updateRow('regras_cobranca', id, patch);
  return getPricingRuleById(id);
}

async function deletePricingRule(id) {
  return safeDelete('regras_cobranca', id);
}

// ---------- requests ----------

async function getRequests() {
  const { rows } = await pool.query('SELECT * FROM requests ORDER BY criado_em DESC');
  return rows;
}

async function getRequestById(id) {
  const { rows } = await pool.query('SELECT * FROM requests WHERE id = $1', [id]);
  return rows[0] || null;
}

async function getManualVisits(technicianId = null) {
  const query = technicianId
    ? `SELECT manual_visits.*,
              COALESCE(NULLIF(users.milvus_nome, ''), users.nome) AS technician_name,
              unidades.nome AS unidade_nome, unidades.tipo AS unidade_tipo
       FROM manual_visits
       LEFT JOIN users ON users.id = manual_visits.assigned_technician
       LEFT JOIN unidades ON unidades.id = manual_visits.unidade_id
       WHERE manual_visits.assigned_technician = $1
         AND manual_visits.status <> 'Cancelada'
         AND manual_visits.agenda_oculta = FALSE
       ORDER BY manual_visits.agendado_para`
    : `SELECT manual_visits.*,
              COALESCE(NULLIF(users.milvus_nome, ''), users.nome) AS technician_name,
              unidades.nome AS unidade_nome, unidades.tipo AS unidade_tipo
       FROM manual_visits
       LEFT JOIN users ON users.id = manual_visits.assigned_technician
       LEFT JOIN unidades ON unidades.id = manual_visits.unidade_id
       WHERE manual_visits.status <> 'Cancelada'
         AND manual_visits.agenda_oculta = FALSE
       ORDER BY manual_visits.agendado_para`;
  const { rows } = await pool.query(query, technicianId ? [technicianId] : []);
  return rows.map((row) => ({ ...row, manual_visit: true }));
}

async function getManualVisitById(id) {
  const { rows } = await pool.query(
    `SELECT manual_visits.*,
            COALESCE(NULLIF(users.milvus_nome, ''), users.nome) AS technician_name,
            unidades.nome AS unidade_nome, unidades.tipo AS unidade_tipo
     FROM manual_visits
     LEFT JOIN users ON users.id = manual_visits.assigned_technician
     LEFT JOIN unidades ON unidades.id = manual_visits.unidade_id
     WHERE manual_visits.id = $1`,
    [id]
  );
  return rows[0] ? { ...rows[0], manual_visit: true } : null;
}

async function createManualVisit(visit) {
  const row = {
    id: uuid(),
    assigned_technician: visit.assigned_technician,
    empresa_id: visit.empresa_id || null,
    unidade_id: visit.unidade_id || null,
    empresa_nome: visit.empresa_nome,
    endereco: visit.endereco,
    descricao: visit.descricao,
    agendado_para: visit.agendado_para,
    agendado_ate: visit.agendado_ate || null,
    dias_visita: visit.dias_visita || [],
    status: 'Agendada',
    criado_por: visit.criado_por,
    criado_em: now(),
    atualizado_em: now()
  };
  await pool.query(
    `INSERT INTO manual_visits (
       id, assigned_technician, empresa_id, unidade_id, empresa_nome, endereco, descricao,
       agendado_para, agendado_ate, dias_visita, status, criado_por, criado_em, atualizado_em
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14)`,
    [row.id, row.assigned_technician, row.empresa_id, row.unidade_id, row.empresa_nome, row.endereco, row.descricao,
      row.agendado_para, row.agendado_ate, JSON.stringify(row.dias_visita), row.status, row.criado_por, row.criado_em, row.atualizado_em]
  );
  return getManualVisitById(row.id);
}

async function updateManualVisit(id, patch) {
  const current = await getManualVisitById(id);
  if (!current) return null;
  await updateRow('manual_visits', id, patch);
  return getManualVisitById(id);
}

async function nextRequestNumber() {
  const { rows } = await pool.query('SELECT MAX(numero) AS n FROM requests');
  return (rows[0].n || 0) + 1;
}

async function createRequest(request) {
  const row = withDefaults({
    id: uuid(),
    numero: await nextRequestNumber(),
    empresa_id: request.empresa_id,
    equipamento_id: request.equipamento_id || null,
    unidade_id: request.unidade_id || null,
    descricao: request.descricao,
    urgencia: request.urgencia || 'Normal',
    endereco: request.endereco || '',
    status: 'Aberta',
    assigned_analyst: request.assigned_analyst || null,
    assigned_technician: request.assigned_technician || null,
    agendado_para: null,
    hora_checkin: null,
    hora_checkout: null,
    relatorio_visita: null,
    avaliacao: null,
    avaliacao_comentario: null,
    aberto_por: request.aberto_por,
    solicitante_email: request.solicitante_email || null,
    milvus_codigo: request.milvus_codigo || null,
    milvus_id: request.milvus_id || null,
    criado_em: now(),
    atualizado_em: now(),
    concluded_at: null
  });
  await pool.query(
    `INSERT INTO requests (id, numero, empresa_id, equipamento_id, unidade_id, descricao, urgencia, endereco, status, assigned_analyst, assigned_technician, agendado_para, hora_checkin, hora_checkout, relatorio_visita, avaliacao, avaliacao_comentario, aberto_por, solicitante_email, milvus_codigo, milvus_id, criado_em, atualizado_em, concluded_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24)`,
    [row.id, row.numero, row.empresa_id, row.equipamento_id, row.unidade_id, row.descricao, row.urgencia, row.endereco, row.status, row.assigned_analyst, row.assigned_technician, row.agendado_para, row.hora_checkin, row.hora_checkout, row.relatorio_visita, row.avaliacao, row.avaliacao_comentario, row.aberto_por, row.solicitante_email, row.milvus_codigo, row.milvus_id, row.criado_em, row.atualizado_em, row.concluded_at]
  );
  return getRequestById(row.id);
}

async function updateRequest(id, patch) {
  const current = await getRequestById(id);
  if (!current) return null;
  const fields = { ...patch };
  if (patch.status === 'Concluída' && !current.concluded_at) {
    fields.concluded_at = now();
  }
  await updateRow('requests', id, fields);
  return getRequestById(id);
}

async function withRequestCompletionLock(id, action) {
  const connection = await completionLockPool.connect();
  let locked = false;
  try {
    const result = await connection.query('SELECT pg_try_advisory_lock(73142, hashtext($1)) AS locked', [id]);
    locked = result.rows[0].locked;
    if (!locked) return { busy: true };
    return { value: await action() };
  } finally {
    try {
      if (locked) await connection.query('SELECT pg_advisory_unlock(73142, hashtext($1))', [id]);
    } finally {
      connection.release();
    }
  }
}

async function updateRequestForTechnicianBooking(id, patch, technicianId) {
  const changed = await updateRow('requests', id, patch, { bookingTechnicianId: technicianId });
  return changed ? getRequestById(id) : null;
}

async function updateMilvusCompletionFlags(tickets) {
  if (!tickets.length) return;
  await pool.query(
    `UPDATE requests r SET milvus_finalizado = t.finalizado, milvus_status_confirmado = TRUE,
       milvus_status_verificado_em = $2,
       status = CASE WHEN t.finalizado AND r.status IN ('Aberta', 'Agendada', 'Em Atendimento')
                     THEN 'Concluída' ELSE r.status END,
       concluded_at = CASE WHEN t.finalizado AND r.status IN ('Aberta', 'Agendada', 'Em Atendimento')
                           THEN COALESCE(r.concluded_at, $2) ELSE r.concluded_at END
     FROM jsonb_to_recordset($1::jsonb) AS t(codigo text, finalizado boolean)
     WHERE r.milvus_codigo = t.codigo`,
    [JSON.stringify(tickets), now()]
  );
  await pool.query(
    `UPDATE milvus_chamados_pendentes SET status = 'ignorado'
     WHERE status = 'pendente' AND milvus_codigo IN (
       SELECT codigo FROM jsonb_to_recordset($1::jsonb) AS t(codigo text, finalizado boolean) WHERE finalizado
     )`,
    [JSON.stringify(tickets)]
  );
}

async function updateMilvusHierarchy(tickets) {
  if (!tickets.length) return;
  await pool.query(
    `UPDATE requests r SET milvus_ticket_pai = t.pai
     FROM jsonb_to_recordset($1::jsonb) AS t(codigo text, pai text)
     WHERE r.milvus_codigo = t.codigo AND r.milvus_ticket_pai IS DISTINCT FROM t.pai`,
    [JSON.stringify(tickets)]
  );
  await pool.query(
    `INSERT INTO milvus_pais_pendentes (codigo)
     SELECT DISTINCT pai FROM jsonb_to_recordset($1::jsonb) AS t(codigo text, pai text)
     WHERE pai ~ '^[0-9]+$' AND NOT EXISTS (
       SELECT 1 FROM requests r WHERE r.milvus_codigo = t.pai
     ) ON CONFLICT DO NOTHING`, [JSON.stringify(tickets)]
  );
}

async function getNextMilvusParent() {
  const { rows } = await pool.query(
    `SELECT codigo FROM milvus_pais_pendentes
     WHERE verificado_em IS NULL OR verificado_em < $1
     ORDER BY verificado_em ASC NULLS FIRST LIMIT 1`,
    [new Date(Date.now() - 60 * 60 * 1000).toISOString()]
  );
  return rows[0] || null;
}

async function finishMilvusParent(codigo) {
  await pool.query('DELETE FROM milvus_pais_pendentes WHERE codigo = $1', [codigo]);
}

async function deferMilvusParent(codigo) {
  await pool.query('UPDATE milvus_pais_pendentes SET verificado_em = $2 WHERE codigo = $1', [codigo, now()]);
}

async function backfillMilvusHierarchy() {
  const { ticketParentCode } = require('./milvusHierarchy');
  const { rows } = await pool.query(
    `SELECT r.milvus_codigo, m.raw_json FROM requests r
     JOIN milvus_chamados_pendentes m ON m.milvus_codigo = r.milvus_codigo
     WHERE r.milvus_ticket_pai IS NULL AND m.raw_json IS NOT NULL`
  );
  const tickets = rows.flatMap((row) => {
    try {
      const pai = ticketParentCode(JSON.parse(row.raw_json));
      return pai ? [{ codigo: row.milvus_codigo, pai }] : [];
    } catch { return []; }
  });
  await updateMilvusHierarchy(tickets);
}

async function archiveVerifiedMilvusDuplicates() {
  const { verifiedDuplicatePairs } = require('./schedulingRequests');
  const client = await pool.connect();
  let archived = 0;
  try {
    await client.query('BEGIN');
    // Serializa a limpeza com outras execuções e protege os registros analisados.
    await client.query('SELECT pg_advisory_xact_lock(73142, 991)');
    const { rows: requests } = await client.query(
      `SELECT * FROM requests WHERE milvus_codigo IS NOT NULL
       AND status = 'Aberta' FOR UPDATE`
    );
    for (const { child, parent, reason } of verifiedDuplicatePairs(requests)) {
      if (child.agendado_para || child.assigned_technician || child.relatorio_visita
        || child.hora_checkin || child.hora_checkout || child.concluded_at
        || child.milvus_codigo === parent.milvus_codigo) continue;
      const { rows: budgets } = await client.query('SELECT * FROM budgets WHERE request_id = $1 FOR UPDATE', [child.id]);
      if (budgets.some((b) => b.status !== 'Rascunho' || b.aprovado_em || b.autorizado_por)) continue;
      const { rows: protectedRows } = await client.query(
        `SELECT 1 FROM contratos WHERE request_id = $1
         UNION ALL SELECT 1 FROM visita_aceites WHERE request_id = $1 LIMIT 1`, [child.id]
      );
      if (protectedRows.length) continue;
      const { rows: items } = await client.query(
        'SELECT * FROM orcamento_itens WHERE orcamento_id = ANY($1::text[])', [budgets.map((b) => b.id)]
      );
      const { rows: pending } = await client.query(
        'SELECT * FROM milvus_chamados_pendentes WHERE request_id = $1 FOR UPDATE', [child.id]
      );
      const saved = await client.query(
        `INSERT INTO milvus_duplicados_arquivados (codigo, principal_codigo, arquivado_em, dados)
         VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT DO NOTHING RETURNING codigo`,
        [child.milvus_codigo, parent.milvus_codigo, now(), JSON.stringify({ request: child, budgets, items, pending, reason })]
      );
      if (!saved.rowCount) continue;
      await client.query('UPDATE milvus_chamados_pendentes SET request_id = NULL, status = $2, auto_observacao = $3 WHERE request_id = $1',
        [child.id, 'ignorado', `Duplicado arquivado. Principal #${parent.milvus_codigo}.`]);
      await client.query('DELETE FROM orcamento_itens WHERE orcamento_id = ANY($1::text[])', [budgets.map((b) => b.id)]);
      await client.query('DELETE FROM budgets WHERE request_id = $1', [child.id]);
      await client.query('DELETE FROM requests WHERE id = $1', [child.id]);
      archived++;
    }
    await client.query('COMMIT');
    return archived;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

async function getNextMilvusRequestToVerify() {
  const { rows } = await pool.query(
    `SELECT id, milvus_codigo FROM requests
     WHERE NULLIF(milvus_codigo, '') IS NOT NULL AND NOT milvus_finalizado
       AND status IN ('Aberta', 'Agendada', 'Em Atendimento')
     ORDER BY milvus_status_verificado_em ASC NULLS FIRST, criado_em ASC LIMIT 1`
  );
  return rows[0] || null;
}

async function markMilvusRequestChecked(id) {
  await pool.query('UPDATE requests SET milvus_status_verificado_em = $2, milvus_status_confirmado = FALSE WHERE id = $1', [id, now()]);
}

async function deleteRequest(id) {
  await pool.query('UPDATE milvus_chamados_pendentes SET request_id = NULL WHERE request_id = $1', [id]);
  return safeDelete('requests', id);
}

// ---------- budgets ----------

async function attachItems(budget) {
  if (!budget) return null;
  const { rows } = await pool.query('SELECT * FROM orcamento_itens WHERE orcamento_id = $1', [budget.id]);
  return { ...budget, items: rows };
}

async function getBudgets() {
  const { rows } = await pool.query('SELECT * FROM budgets ORDER BY criado_em DESC');
  return Promise.all(rows.map(attachItems));
}

async function getBudgetById(id) {
  const { rows } = await pool.query('SELECT * FROM budgets WHERE id = $1', [id]);
  return rows[0] ? attachItems(rows[0]) : null;
}

async function createBudget(budget, items = []) {
  const row = withDefaults({
    id: uuid(),
    request_id: budget.request_id,
    draft_by: budget.draft_by,
    regra_cobranca_id: budget.regra_cobranca_id,
    empresa_id: budget.empresa_id,
    unidade_id: budget.unidade_id,
    base_total: budget.base_total || 0,
    pecas_total: budget.pecas_total || 0,
    mao_obra_total: budget.mao_obra_total || 0,
    total: budget.total,
    status: 'Rascunho',
    deslocamento: budget.deslocamento || 0,
    urgencia: budget.urgencia || 0,
    horas_trabalho: budget.horas_trabalho || 0,
    motivo_troca: budget.motivo_troca || null,
    servico_realizado: budget.servico_realizado || null,
    observacoes_tecnicas: budget.observacoes_tecnicas || null,
    criado_em: now(),
    atualizado_em: now()
  });
  await pool.query(
    `INSERT INTO budgets (id, request_id, draft_by, regra_cobranca_id, empresa_id, unidade_id, base_total, pecas_total, mao_obra_total, total, status, deslocamento, urgencia, horas_trabalho, motivo_troca, servico_realizado, observacoes_tecnicas, criado_em, atualizado_em)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
    [row.id, row.request_id, row.draft_by, row.regra_cobranca_id, row.empresa_id, row.unidade_id, row.base_total, row.pecas_total, row.mao_obra_total, row.total, row.status, row.deslocamento, row.urgencia, row.horas_trabalho, row.motivo_troca, row.servico_realizado, row.observacoes_tecnicas, row.criado_em, row.atualizado_em]
  );

  for (const item of items) {
    await pool.query(
      'INSERT INTO orcamento_itens (id, orcamento_id, peca_id, valor_unitario, quantidade) VALUES ($1, $2, $3, $4, $5)',
      [uuid(), row.id, item.peca_id ?? null, item.valor_unitario, item.quantidade]
    );
  }

  return getBudgetById(row.id);
}

async function updateBudget(id, patch) {
  const { rows } = await pool.query('SELECT * FROM budgets WHERE id = $1', [id]);
  if (!rows[0]) return null;
  const fields = { ...patch };
  if (patch.status === 'Aprovado' && !rows[0].aprovado_em) {
    fields.aprovado_em = now();
  }
  await updateRow('budgets', id, fields);
  return getBudgetById(id);
}

async function approveBudgetAndVisit(budgetId, requestId, budgetPatch) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: budgetRows } = await client.query('SELECT * FROM budgets WHERE id = $1 FOR UPDATE', [budgetId]);
    const { rows: requestRows } = await client.query('SELECT * FROM requests WHERE id = $1 FOR UPDATE', [requestId]);
    if (!budgetRows[0] || !requestRows[0]) {
      throw new Error('Orçamento ou chamado não encontrado durante a aprovação');
    }

    const approvedAt = budgetRows[0].aprovado_em || now();
    const approvedBudgetPatch = { ...budgetPatch, status: 'Aprovado', aprovado_em: approvedAt };
    const approvedBudget = { ...budgetRows[0], ...approvedBudgetPatch };
    await updateRow('budgets', budgetId, approvedBudgetPatch, { executor: client });
    await updateRow('requests', requestId, buildVisitApprovalPatchFromBudget(approvedBudget), { executor: client });

    const { rows: updatedBudgetRows } = await client.query('SELECT * FROM budgets WHERE id = $1', [budgetId]);
    const { rows: updatedRequestRows } = await client.query('SELECT * FROM requests WHERE id = $1', [requestId]);
    const { rows: items } = await client.query('SELECT * FROM orcamento_itens WHERE orcamento_id = $1', [budgetId]);
    await client.query('COMMIT');

    return {
      budget: { ...updatedBudgetRows[0], items },
      request: updatedRequestRows[0]
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function deleteBudget(id) {
  await pool.query('DELETE FROM orcamento_itens WHERE orcamento_id = $1', [id]);
  return safeDelete('budgets', id);
}

// ---------- contratos ----------

async function getContracts() {
  const { rows } = await pool.query('SELECT * FROM contratos ORDER BY criado_em DESC');
  return rows;
}

async function getContractById(id) {
  const { rows } = await pool.query('SELECT * FROM contratos WHERE id = $1', [id]);
  return rows[0] || null;
}

async function getContractByBudgetId(orcamento_id) {
  const { rows } = await pool.query('SELECT * FROM contratos WHERE orcamento_id = $1', [orcamento_id]);
  return rows[0] || null;
}

async function nextContractNumber() {
  const year = new Date().getFullYear();
  const { rows } = await pool.query('SELECT COUNT(*) AS n FROM contratos WHERE numero LIKE $1', [`CT-${year}-%`]);
  const count = Number(rows[0].n);
  return `CT-${year}-${String(count + 1).padStart(4, '0')}`;
}

async function createContractForBudget(budget) {
  const existing = await getContractByBudgetId(budget.id);
  if (existing) return existing;

  const request = await getRequestById(budget.request_id);
  const row = {
    id: uuid(),
    numero: await nextContractNumber(),
    orcamento_id: budget.id,
    empresa_id: request.empresa_id,
    request_id: request.id,
    valor_total: budget.total,
    status: 'Ativo',
    criado_em: now()
  };
  await pool.query(
    `INSERT INTO contratos (id, numero, orcamento_id, empresa_id, request_id, valor_total, status, criado_em)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [row.id, row.numero, row.orcamento_id, row.empresa_id, row.request_id, row.valor_total, row.status, row.criado_em]
  );
  return getContractById(row.id);
}

async function deleteContract(id) {
  return safeDelete('contratos', id);
}

// ---------- notificacoes ----------

async function getNotifications(empresa_id) {
  const { rows } = await pool.query('SELECT * FROM notificacoes WHERE empresa_id = $1 ORDER BY criado_em DESC LIMIT 50', [empresa_id]);
  return rows.map((n) => ({ ...n, lida: !!n.lida }));
}

async function createNotification({ empresa_id, titulo, mensagem, link }) {
  if (!empresa_id) return null;
  const row = withDefaults({
    id: uuid(),
    empresa_id,
    titulo,
    mensagem: mensagem || null,
    link: link || null,
    lida: 0,
    criado_em: now()
  });
  await pool.query(
    `INSERT INTO notificacoes (id, empresa_id, titulo, mensagem, link, lida, criado_em)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [row.id, row.empresa_id, row.titulo, row.mensagem, row.link, row.lida, row.criado_em]
  );
  return row;
}

async function markNotificationsRead(empresa_id) {
  await pool.query('UPDATE notificacoes SET lida = 1 WHERE empresa_id = $1', [empresa_id]);
}

// ---------- integração Milvus ----------

async function getMilvusPendentesByCodigos(codigos) {
  if (!codigos.length) return [];
  const { rows } = await pool.query('SELECT milvus_codigo FROM milvus_chamados_pendentes WHERE milvus_codigo = ANY($1)', [codigos]);
  return rows.map((r) => r.milvus_codigo);
}

async function saveMilvusSyncRun(run) {
  await pool.query(
    `INSERT INTO milvus_sync_runs (id, iniciado_em, terminado_em, status, resultado, erro)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6)
     ON CONFLICT (id) DO UPDATE SET terminado_em = EXCLUDED.terminado_em,
       status = EXCLUDED.status, resultado = EXCLUDED.resultado, erro = EXCLUDED.erro`,
    [run.id, run.iniciado_em, run.terminado_em || null, run.status, JSON.stringify(run.resultado || {}), run.erro || null]
  );
}

async function reserveMilvusConsulta() {
  const { rows } = await pool.query(
    `UPDATE milvus_consulta_controle SET proxima_em = clock_timestamp() + interval '65 seconds'
     WHERE id = 1 AND proxima_em <= clock_timestamp()
     RETURNING categoria, paginas`
  );
  return rows[0] || null;
}

async function advanceMilvusConsulta(categoria, pagina, ultimaPagina) {
  await pool.query(
    `UPDATE milvus_consulta_controle
     SET categoria = ($1::integer + 1) % 3,
         paginas = jsonb_set(paginas, ARRAY[($1::integer)::text], to_jsonb($2::integer))
     WHERE id = 1 AND categoria = $1`,
    [categoria, pagina < ultimaPagina ? pagina + 1 : 1]
  );
}

async function getMilvusSyncRuns() {
  const { rows } = await pool.query('SELECT * FROM milvus_sync_runs ORDER BY iniciado_em DESC LIMIT 10');
  return rows;
}

async function createMilvusPendente(data) {
  const row = {
    id: uuid(),
    ...data,
    status: 'pendente',
    criado_em: now()
  };
  await pool.query(
    `INSERT INTO milvus_chamados_pendentes (id, milvus_codigo, milvus_id, assunto, descricao, cliente_nome, cliente_email, cliente_telefone, cliente_contato, status, raw_json, criado_em)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [row.id, row.milvus_codigo, row.milvus_id || null, row.assunto || null, row.descricao || null, row.cliente_nome || null, row.cliente_email || null, row.cliente_telefone || null, row.cliente_contato || null, row.status, row.raw_json, row.criado_em]
  );
  return row;
}

async function getMilvusPendentes(status) {
  const { rows } = status
    ? await pool.query('SELECT * FROM milvus_chamados_pendentes WHERE status = $1 ORDER BY criado_em DESC', [status])
    : await pool.query('SELECT * FROM milvus_chamados_pendentes ORDER BY criado_em DESC');
  return rows;
}

async function getMilvusPendenteById(id) {
  const { rows } = await pool.query('SELECT * FROM milvus_chamados_pendentes WHERE id = $1', [id]);
  return rows[0] || null;
}

async function updateMilvusPendente(id, patch) {
  await updateRow('milvus_chamados_pendentes', id, patch);
  return getMilvusPendenteById(id);
}

async function claimMilvusPendente(id) {
  const { rows } = await pool.query(
    `UPDATE milvus_chamados_pendentes
     SET status = 'processando', atualizado_em = $1
     WHERE id = $2 AND status = 'pendente'
     RETURNING *`,
    [now(), id]
  );
  return rows[0] || null;
}

async function releaseStaleMilvusClaims(maxAgeMinutes = 10) {
  const cutoff = new Date(Date.now() - maxAgeMinutes * 60 * 1000).toISOString();
  const result = await pool.query(
    `UPDATE milvus_chamados_pendentes
     SET status = 'pendente',
         auto_observacao = 'A importação anterior foi interrompida e será tentada novamente.',
         atualizado_em = $1
     WHERE status = 'processando' AND atualizado_em < $2`,
    [now(), cutoff]
  );
  return result.rowCount;
}

// ---------- termo de conclusão / aceite de visita ----------

async function getVisitaAceiteByRequestId(request_id) {
  const { rows } = await pool.query('SELECT * FROM visita_aceites WHERE request_id = $1', [request_id]);
  return rows[0] || null;
}

async function getVisitaAceiteByCodigo(codigo) {
  const { rows } = await pool.query('SELECT * FROM visita_aceites WHERE codigo_validacao = $1', [codigo]);
  return rows[0] || null;
}

async function createVisitaAceite(data) {
  const row = {
    id: uuid(),
    ...data,
    criado_em: now()
  };
  await pool.query(
    `INSERT INTO visita_aceites (id, request_id, contrato_id, nome_aceitante, documento_aceitante, cargo_aceitante, email_aceitante, telefone_aceitante, ip, user_agent, hash_documento, codigo_validacao, versao_termo, snapshot, criado_em)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [row.id, row.request_id, row.contrato_id || null, row.nome_aceitante, row.documento_aceitante || null, row.cargo_aceitante || null, row.email_aceitante || null, row.telefone_aceitante || null, row.ip || null, row.user_agent || null, row.hash_documento, row.codigo_validacao, row.versao_termo, row.snapshot, row.criado_em]
  );
  return row;
}

async function deleteVisitaAceiteByRequestId(request_id) {
  const result = await pool.query('DELETE FROM visita_aceites WHERE request_id = $1', [request_id]);
  return result.rowCount > 0;
}

// ---------- audit log ----------

async function logAudit({ user, acao, entidade, entidade_id, detalhes }) {
  try {
    const row = {
      id: uuid(),
      user_id: user?.sub || user?.id || null,
      user_nome: user?.nome || user?.name || null,
      acao,
      entidade,
      entidade_id: entidade_id || null,
      detalhes: detalhes || null,
      criado_em: now()
    };
    await pool.query(
      `INSERT INTO audit_log (id, user_id, user_nome, acao, entidade, entidade_id, detalhes, criado_em)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [row.id, row.user_id, row.user_nome, row.acao, row.entidade, row.entidade_id, row.detalhes, row.criado_em]
    );
  } catch (err) {
    console.error('[audit] Falha ao registrar log:', err.message);
  }
}

async function getAuditLog({ page = 1, pageSize = 50 } = {}) {
  const offset = (page - 1) * pageSize;
  const { rows } = await pool.query(
    'SELECT * FROM audit_log ORDER BY criado_em DESC LIMIT $1 OFFSET $2',
    [pageSize, offset]
  );
  const { rows: countRows } = await pool.query('SELECT COUNT(*) FROM audit_log');
  return { items: rows, total: Number(countRows[0].count) };
}

async function getRequestAuditLog(id) {
  const { rows } = await pool.query(
    `SELECT id, user_nome, acao, detalhes, criado_em FROM audit_log
     WHERE entidade = 'request' AND entidade_id = $1 ORDER BY criado_em DESC LIMIT 100`, [id]
  );
  return rows;
}

async function clearAuditLog() {
  await pool.query('DELETE FROM audit_log');
}

module.exports = {
  initDb,
  getUsers,
  getUserById,
  getTechnicianAvailability,
  getTechnicianAvailabilityForDate,
  getTeamTechnicianAvailability,
  getTvAgendaUnavailableTechnicians,
  setTechnicianAvailability,
  deleteTechnicianAvailability,
  getTechnicianUnavailability,
  getTechnicianUnavailabilityForDate,
  getTeamTechnicianUnavailability,
  setTechnicianUnavailable,
  deleteTechnicianUnavailable,
  getTechnicianBookingAt,
  getTechnicianBookingsForDate,
  getTvAgendaVisits,
  findUserByEmail,
  findUserByMilvusEmail,
  createUser,
  updateUser,
  deleteUser,
  getCompanies,
  getCompanyById,
  createCompany,
  getUnits,
  getUnitById,
  createUnit,
  updateUnit,
  deleteUnit,
  updateCompany,
  deleteCompany,
  getEquipments,
  getEquipmentModels,
  getEquipmentById,
  createEquipment,
  updateEquipment,
  deleteEquipment,
  getParts,
  getPartById,
  createPart,
  updatePart,
  upsertBomControlePart,
  deletePart,
  getPricingRules,
  getPricingRuleById,
  createPricingRule,
  updatePricingRule,
  deletePricingRule,
  getRequests,
  getRequestById,
  getManualVisits,
  getManualVisitById,
  createManualVisit,
  updateManualVisit,
  createRequest,
  updateRequest,
  withRequestCompletionLock,
  updateRequestForTechnicianBooking,
  updateMilvusCompletionFlags,
  updateMilvusHierarchy,
  backfillMilvusHierarchy,
  archiveVerifiedMilvusDuplicates,
  getNextMilvusParent,
  finishMilvusParent,
  deferMilvusParent,
  getNextMilvusRequestToVerify,
  markMilvusRequestChecked,
  deleteRequest,
  getBudgets,
  getBudgetById,
  createBudget,
  updateBudget,
  approveBudgetAndVisit,
  deleteBudget,
  getContracts,
  getContractById,
  getContractByBudgetId,
  createContractForBudget,
  deleteContract,
  getNotifications,
  createNotification,
  markNotificationsRead,
  logAudit,
  getAuditLog,
  getRequestAuditLog,
  clearAuditLog,
  getVisitaAceiteByRequestId,
  getVisitaAceiteByCodigo,
  createVisitaAceite,
  deleteVisitaAceiteByRequestId,
  getMilvusPendentesByCodigos,
  saveMilvusSyncRun,
  reserveMilvusConsulta,
  advanceMilvusConsulta,
  getMilvusSyncRuns,
  createMilvusPendente,
  getMilvusPendentes,
  getMilvusPendenteById,
  updateMilvusPendente,
  claimMilvusPendente,
  releaseStaleMilvusClaims
};
