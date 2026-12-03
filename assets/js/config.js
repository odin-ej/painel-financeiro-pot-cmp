/**
 * config.js — fontes de dados do Painel Financeiro.
 *
 * O painel não guarda dados próprios: tudo é lido ao vivo das planilhas
 * Google abaixo (export CSV público) e a escrita do POT passa por um
 * Google Apps Script implantado na própria planilha do POT.
 *
 * Para trocar de planilha basta alterar os IDs/gids aqui.
 * NOTA: as planilhas precisam estar compartilhadas como
 * "Qualquer pessoa com o link — Leitor" para o navegador conseguir lê-las.
 */
window.PAINEL_CONFIG = {
  /** Planilha do POT (aba [GERAL] = itens planejados e realizados). */
  pot: {
    spreadsheetId: '1tgvNH7Eqe8rv1TU0UyTY5vtCQAlKDmYCjSyV2IbppXk',
    gidGeral: '1271431491',
    gidCategorias: '175736922', // [Lista de Categorias]: categoria → custeio
    url: 'https://docs.google.com/spreadsheets/d/1tgvNH7Eqe8rv1TU0UyTY5vtCQAlKDmYCjSyV2IbppXk/edit',
  },

  /**
   * Painel de Bordo DOPER (aba Operações, tudo abaixo de "Outros Indicadores").
   * Existe um Painel de Bordo por ano: a lista completa é editada em
   * Configurações (fica salva no navegador) e começa com a planilha abaixo.
   * `ano` é usado nos cabeçalhos de mês sem ano ("Jan", "Fev"…).
   */
  indicadores: {
    ano: 2026,
    spreadsheetId: '19av-VN8iBAKNJzYpcLMziq_kLOjuy_yRUYYZnFI9Lr0',
    gid: '230818536',
    marcador: 'Outros Indicadores',
    /** Blocos da aba que não aparecem no painel (comparação pelo título, sem acento/maiúsculas). */
    ocultar: ['Iniciativas Inovadoras'],
    /**
     * Organização dos indicadores no painel (ordem dos grupos e dos itens).
     * Comparação pelo título, sem acento/maiúsculas. Indicador novo que não
     * estiver em nenhuma lista cai em "Outros indicadores" — basta incluí-lo aqui.
     */
    grupos: [
      { nome: 'Caixa e liquidez', itens: ['Resultado de Caixa', 'Variação de Caixa', 'Eficiência de Caixa', 'Cash Runway', 'Caixa Ideal', 'Taxa de Poupança em Ativos Financeiros'] },
      { nome: 'Receita e estrutura de custos', itens: ['Taxa de Conversão de Receitas (TCR)', 'Rigidez Operacional', 'Taxa de inadimplência'] },
      { nome: 'Pessoas e inovação', itens: ['Vivência Empresarial', 'Reinvestimento em membros (% de saídas)', 'Taxa de Envolvimento', 'Índice de Satisfação das Inovações'] },
    ],
    url: 'https://docs.google.com/spreadsheets/d/19av-VN8iBAKNJzYpcLMziq_kLOjuy_yRUYYZnFI9Lr0/edit?gid=230818536',
  },

  /**
   * URL do Apps Script (implantação "App da Web") que grava no POT.
   * Vazio = painel somente leitura. Pode ser sobrescrita em Configurações
   * (fica salva no navegador). Ver apps-script/README.md.
   */
  appsScriptUrl: '',

  /**
   * Integração com a plataforma interna (Odin), que exibe o painel dentro de
   * um iframe com `?embed=1&modo=consulta|gestao`.
   *
   * SEGURANCA: só estas origens podem emoldurar o painel. Qualquer outro site
   * que tente abri-lo num iframe recebe uma tela bloqueada, o que impede
   * clickjacking nas telas de gestão (o GitHub Pages não permite configurar o
   * cabeçalho frame-ancestors, por isso a checagem é feita em JS).
   * Formatos aceitos: origem exata ('https://app.exemplo.org') ou curinga de
   * subdomínio ('https://*.exemplo.org', sempre HTTPS).
   */
  embed: {
    origensPermitidas: [
      'https://empresajunior.org',
      'https://*.empresajunior.org',
      'http://localhost:3000', // NOTA: ambiente de desenvolvimento da plataforma (next dev)
    ],
  },

  /** Intervalo de atualização automática, em minutos (5 = equilíbrio entre frescor e carga). */
  refreshMinutes: 5,

  /**
   * Nome do centro na planilha → id e nome exibido no painel.
   * "Pessoas" é exibido como Cultural, nome usado no planejamento do painel.
   */
  centros: [
    { sheet: 'Vendas', id: 'vendas', name: 'Vendas' },
    { sheet: 'Institucional', id: 'institucional', name: 'Institucional' },
    { sheet: 'Pessoas', id: 'cultural', name: 'Cultural' },
    { sheet: 'Operação', id: 'operacao', name: 'Operação' },
    { sheet: 'Inovação', id: 'inovacao', name: 'Inovação' },
    { sheet: 'Projetos', id: 'projetos', name: 'Projetos' },
  ],
};
