/* Camada de compatibilidade: o app continua chamando "api.php", mas aqui
   essas chamadas são atendidas pelo Supabase (dados + login) e por uma
   Netlify Function (administração de usuários). */
(function () {
  if (!window.supabase) return; // aberto fora da pasta do projeto (pré-visualização): sem Supabase
  // >>> PREENCHA com os dados do seu projeto Supabase (Settings > API) <<<
  var SUPABASE_URL = 'https://qijpbfheivtnlghopdaq.supabase.co';
  var SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFpanBiZmhlaXZ0bmxnaG9wZGFxIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTI1NjM4MTksImV4cCI6MjEwODEzOTgxOX0.lsNDQI9LBUQBSkELJETnh08SW9c2-4SQIUQNE8pABgU';
  // (a anon key é pública por design; a segurança está nas regras RLS do schema.sql)

  var ADMIN_FN = '/.netlify/functions/admin-users';
  var TTL_CADASTROS = 120000; // 2 min: agencias/agentes/ods
  var PAGE = 1000;

  var realFetch = window.fetch.bind(window);
  var sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, storageKey: 'assistmem-auth' },
    global: { fetch: realFetch }
  });

  var TABLES = {
    agencias: { key: 'codigo', cols: ['codigo', 'nome', 'telefone'], order: 'codigo' },
    agentes: { key: 'codigo', cols: ['codigo', 'nome'], order: 'codigo' },
    ods: { key: 'codigo', cols: ['codigo', 'nome'], order: 'codigo' },
    tickets: { key: null, cols: ['tipo', 'resumo', 'texto', 'agente', 'data', 'hora'], order: 'id' },
    textos_padrao: { key: null, cols: ['dados', 'atualizado_por', 'atualizado_em'], order: 'id' },
    links_uteis: { key: null, cols: ['dados', 'atualizado_por', 'atualizado_em'], order: 'id' }
  };

  function json(obj, status) {
    return new Response(JSON.stringify(obj), { status: status || 200, headers: { 'Content-Type': 'application/json' } });
  }
  function slug(login) {
    var s = String(login).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (!s) { var h = 0; for (var i = 0; i < login.length; i++) h = (h * 31 + login.charCodeAt(i)) >>> 0; s = 'u' + h.toString(36); }
    return s;
  }
  function pub(p) { return { id: Number(p.num), nome: p.nome, login: p.login, cor: p.cor, is_admin: !!p.is_admin }; }
  function Err(msg, status) { var e = new Error(msg); e.status = status || 400; return e; }

  async function session() { var r = await sb.auth.getSession(); return r.data && r.data.session; }
  async function profile(uid) {
    var r = await sb.from('profiles').select('num,nome,login,cor,is_admin,ativo').eq('id', uid).maybeSingle();
    if (r.error) throw Err('Falha ao carregar perfil.', 500);
    return r.data;
  }
  async function requireSession() {
    var s = await session();
    if (!s) throw Err('Não autenticado. Faça login novamente.', 401);
    return s;
  }

  // Cache em memória
  var cache = {}; // tabela -> {rows:[], at:ms, maxId:n}
  function copy(rows) { return rows.map(function (r) { return Object.assign({}, r); }); }

  // Datas sempre no horário de Brasília (mesmo formato que o api.php devolvia: sem fuso)
  var BRT = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  function brt(row) {
    if (row && row.criado_em) {
      var d = new Date(row.criado_em);
      if (!isNaN(d)) row.criado_em = BRT.format(d).replace(' ', 'T');
    }
    return row;
  }

  async function fetchPages(table, cfg, sinceId, filtro) {
    var out = [], from = 0;
    for (;;) {
      var q = sb.from(table).select('*');
      if (sinceId != null) q = q.gt('id', sinceId);
      if (filtro) q = filtro(q);
      q = q.order(cfg.order, { ascending: true }).range(from, from + PAGE - 1);
      var r = await q;
      if (r.error) throw Err(r.error.message || 'Erro ao consultar.', r.status || 500);
      out = out.concat(r.data.map(brt));
      if (r.data.length < PAGE) break;
      from += PAGE;
    }
    return out;
  }

  // Uma consulta por tabela de cada vez: se duas chamadas simultâneas buscassem a lista
  // inteira, os mesmos tickets entrariam no cache duas vezes (lista duplicada na tela).
  var fila = {};
  function listTable(table) {
    var p = (fila[table] || Promise.resolve()).catch(function () {}).then(function () { return listTableUma(table); });
    fila[table] = p;
    return p;
  }
  async function listTableUma(table) {
    var cfg = TABLES[table];
    if (!cfg) throw Err('Tabela inválida: ' + table);
    await requireSession();
    var c = cache[table];
    if (c && document.hidden) return copy(c.rows); // aba em segundo plano: não gasta banda
    if (cfg.key) { // cadastros: recarrega por TTL
      if (c && Date.now() - c.at < TTL_CADASTROS) return copy(c.rows);
      var rows = await fetchPages(table, cfg, null);
      cache[table] = { rows: rows, at: Date.now() };
      return copy(rows);
    }
    // tabelas só-de-inserção: busca só o que é novo
    if (!c) c = cache[table] = { rows: [], at: 0, maxId: null };
    // tickets: na 1ª carga baixa só os últimos dias; o histórico vem sob demanda (busca / "Ver mais")
    var filtro = null;
    if (table === 'tickets' && c.maxId == null) {
      c.desde = JANELA_INICIO();
      filtro = function (q) { return q.gte('criado_em', c.desde); };
    }
    var novos = await fetchPages(table, cfg, c.maxId, filtro);
    mesclar(c, novos);
    c.at = Date.now();
    return copy(c.rows);
  }


  // ---- Tickets: janela recente + histórico sob demanda ----
  var DIAS_JANELA = 2; // hoje + 2 dias anteriores já na abertura
  function hojeBRT() { return BRT.format(new Date()).slice(0, 10); } // yyyy-mm-dd em Brasília
  function somaDias(ymd, n) { var d = new Date(ymd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
  function JANELA_INICIO() { return somaDias(hojeBRT(), -DIAS_JANELA) + 'T00:00:00-03:00'; }
  function mesclar(c, novos) {
    var vistos = c.ids || (c.ids = {}), add = [];
    novos.forEach(function (r) { if (!vistos[r.id]) { vistos[r.id] = 1; add.push(r); } });
    if (add.length) {
      c.rows = c.rows.concat(add);
      add.forEach(function (r) { if (c.maxId == null || r.id > c.maxId) c.maxId = r.id; });
    }
    return add.length;
  }
  function cacheTickets() { return cache.tickets || (cache.tickets = { rows: [], at: 0, maxId: null }); }
  function semAcento(v) { return String(v == null ? '' : v).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(); }
  // termo -> padrão ilike que ignora acentos (vogais/c/n viram "qualquer 1 caractere"); o app refina depois com a busca exata
  function padrao(t) {
    return '%' + semAcento(t).replace(/["\\]/g, '').replace(/[%_]/g, '\\$&').replace(/[aeioucn]/g, '_') + '%';
  }
  // Busca no banco inteiro (servidor) e põe o resultado no cache; o app então redesenha como sempre.
  async function historico(cr) {
    await requireSession();
    var c = cacheTickets(), q = sb.from('tickets').select('*');
    var de = cr.de || '', ate = cr.ate || '';
    if (de && ate && de > ate) { var x = de; de = ate; ate = x; }
    if (de) q = q.gte('criado_em', de + 'T00:00:00-03:00');
    if (ate) q = q.lt('criado_em', somaDias(ate, 1) + 'T00:00:00-03:00');
    if (cr.usuario) q = q.eq('agente', cr.usuario);
    if (cr.solicitante) q = q.eq('resumo', cr.solicitante);
    if (cr.tipo) q = /^CI - /.test(cr.tipo) ? q.ilike('tipo', '%CI%') : q.eq('tipo', cr.tipo);
    semAcento(cr.busca).split(/\s+/).filter(Boolean).forEach(function (t) {
      var p = padrao(t);
      q = q.or(['resumo', 'texto', 'tipo', 'agente', 'data', 'hora'].map(function (col) { return col + '.ilike."' + p + '"'; }).join(','));
    });
    var out = [], from = 0, MAX = 10000, cortou = false;
    for (;;) {
      var r = await q.order('id', { ascending: false }).range(from, from + PAGE - 1);
      if (r.error) throw Err(r.error.message || 'Erro ao buscar.', r.status || 500);
      out = out.concat(r.data.map(brt));
      if (r.data.length < PAGE) break;
      from += PAGE;
      if (out.length >= MAX) { cortou = true; break; }
    }
    return { novos: mesclar(c, out), achados: out.length, cortou: cortou };
  }
  // Carrega o dia (com tickets) imediatamente anterior ao mais antigo já carregado. Devolve false se não há mais.
  async function historicoDiaAnterior() {
    await requireSession();
    var c = cacheTickets();
    var ate = c.desde || JANELA_INICIO();
    var r = await sb.from('tickets').select('criado_em').lt('criado_em', ate).order('criado_em', { ascending: false }).limit(1);
    if (r.error) throw Err(r.error.message || 'Erro ao buscar.', r.status || 500);
    if (!r.data.length) { c.completo = true; return { achou: false }; }
    var dia = brt({ criado_em: r.data[0].criado_em }).criado_em.slice(0, 10);
    var res = await historico({ de: dia, ate: dia });
    c.desde = dia + 'T00:00:00-03:00';
    return { achou: true, dia: dia, novos: res.novos };
  }

  async function writeTable(body) {
    var table = body.table, cfg = TABLES[table];
    if (!cfg) throw Err('Tabela inválida: ' + table);
    await requireSession();
    if (body.action === 'delete') {
      if (!cfg.key) throw Err('Esta tabela não suporta exclusão.');
      if (!body.codigo) throw Err('Código não informado para exclusão.');
      var d = await sb.from(table).delete().eq(cfg.key, body.codigo);
      if (d.error) throw Err(d.error.message, 500);
      delete cache[table];
      return { ok: true };
    }
    var data = body.data || {}, row = {};
    cfg.cols.forEach(function (c) { if (c in data) row[c] = data[c]; });
    if (!Object.keys(row).length) throw Err('Nenhum dado válido enviado.');
    var r;
    if (cfg.key) {
      if (!(cfg.key in row)) throw Err('Campo "' + cfg.key + '" é obrigatório.');
      r = await sb.from(table).upsert(row, { onConflict: cfg.key });
      delete cache[table];
    } else {
      if (table === 'tickets') return insertTicketOnce(row);
      r = await sb.from(table).insert(row);
    }
    if (r.error) throw Err(r.error.message, 500);
    return { ok: true };
  }

  // Anti-duplicidade: o app pode mandar o mesmo ticket 2x em sequência.
  // Junta pedidos iguais (tipo+resumo+texto) feitos em até 0,4 s e ignora repetidos por 20 s.
  var pendT = {}, recentT = {};
  function insertTicketOnce(row) {
    var key = [row.tipo, row.resumo, row.texto].join('\u0001'), now = Date.now();
    if (recentT[key] && now - recentT[key] < 20000) return Promise.resolve({ ok: true });
    var p = pendT[key];
    if (p) { // completa campos que faltavam no primeiro pedido
      Object.keys(row).forEach(function (c) {
        if (row[c] != null && row[c] !== '' && (p.row[c] == null || p.row[c] === '' || p.row[c] === '—')) p.row[c] = row[c];
      });
      return p.promise;
    }
    p = pendT[key] = { row: Object.assign({}, row) };
    p.promise = new Promise(function (resolve, reject) {
      setTimeout(async function () {
        delete pendT[key];
        try {
          var r = await sb.from('tickets').insert(p.row);
          if (r.error) return reject(Err(r.error.message, 500));
          recentT[key] = Date.now();
          resolve({ ok: true });
        } catch (e) { reject(e); }
      }, 400);
    });
    return p.promise;
  }

  async function admin(body) {
    var s = await requireSession();
    var res = await realFetch(ADMIN_FN, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + s.access_token },
      body: JSON.stringify(body) });
    var j; try { j = await res.json(); } catch (_) { throw Err('Servidor de administração indisponível.', 502); }
    if (!res.ok) throw Err(j.error || 'Erro.', res.status);
    return j;
  }

  async function handleApi(url, init) {
    var q = new URL(url, 'http://localhost/').searchParams;
    var method = (init.method || 'GET').toUpperCase();
    if (method === 'GET') {
      var a = q.get('action');
      if (a === 'me') {
        var s = await session();
        if (!s) return json({ error: 'Não autenticado.' }, 401);
        var p = await profile(s.user.id);
        if (!p || !p.ativo) { await sb.auth.signOut(); return json({ error: 'Não autenticado.' }, 401); }
        return json({ usuario: pub(p) });
      }
      if (a === 'list') return json(await listTable(q.get('table') || ''));
      return json({ error: 'Ação desconhecida: ' + a }, 400);
    }
    var body; try { body = JSON.parse(init.body || '{}'); } catch (_) { return json({ error: 'Corpo da requisição inválido.' }, 400); }
    switch (body.action) {
      case 'login': {
        var login = String(body.login || '').trim(), senha = String(body.senha || '');
        if (!login || !senha) return json({ error: 'Preencha usuário e senha.' }, 400);
        var r = await sb.auth.signInWithPassword({ email: slug(login) + '@assistmem.local', password: senha });
        if (r.error) return json({ error: 'Usuário ou senha incorretos.' }, 401);
        var pr = await profile(r.data.user.id);
        if (!pr || !pr.ativo) { await sb.auth.signOut(); return json({ error: 'Usuário ou senha incorretos.' }, 401); }
        cache = {};
        return json({ usuario: pub(pr) });
      }
      case 'logout': await sb.auth.signOut(); cache = {}; return json({ ok: true });
      case 'listar_usuarios': {
        await requireSession();
        var u = await sb.from('profiles').select('num,nome,login,cor,is_admin,ativo,criado_em').order('nome');
        if (u.error) throw Err(u.error.message, 500);
        return json(u.data.map(function (x) {
          return { id: Number(x.num), nome: x.nome, login: x.login, cor: x.cor,
            is_admin: x.is_admin ? 1 : 0, ativo: x.ativo ? 1 : 0, criado_em: x.criado_em };
        }));
      }
      case 'cadastrar_usuario': case 'alterar_senha': case 'desativar_usuario': case 'reativar_usuario':
        return json(await admin(body));
      default: return json(await writeTable(body));
    }
  }

  window.fetch = async function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    if (!/^(\.\/)?api\.php(\?|$)/.test(url)) return realFetch(input, init);
    try { return await handleApi(url, init || {}); }
    catch (e) { return json({ error: String(e.message || e) }, e.status || 500); }
  };
  window.__assistmemSupabase = sb;
  window.__assistmemHistorico = historico;
  window.__assistmemDiaAnterior = historicoDiaAnterior;
  window.__assistmemDesdeKey = function () { var c = cache.tickets; return c && c.desde ? c.desde.slice(0, 10).replace(/-/g, '') : ''; };
  window.__assistmemMais = function () { var c = cache.tickets; return !(c && c.completo); };
})();
