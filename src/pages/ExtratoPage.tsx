import { format, parseISO } from 'date-fns'
import { ptBR } from 'date-fns/locale'
import { AlertCircle, Plus, Search, SlidersHorizontal, Trash2, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { ListSkeleton } from '@/components/ui/skeleton'
import { MonthSwitcher } from '@/components/ui/month-switcher'
import { useAuth } from '@/contexts/AuthContext'
import { useMonthData } from '@/hooks/useMonthData'
import { usePeriods } from '@/hooks/usePeriods'
import { addDaysIso } from '@/lib/period'
import { parseBRLToCents } from '@/lib/budgets'
import { formatBRLFromCents } from '@/lib/currency'
import { normalizeTransactionLogicalDescription, transactionDedupCandidates } from '@/lib/dedupKey'
import { markHouseTx } from '@/lib/house'
import { readAccounts } from '@/lib/accounts'
import { PENDING_TAG } from '@/lib/openFinance'
import { countModeOf, setCountMode, type CountMode } from '@/lib/countOverride'
import { learnRules } from '@/lib/learnRules'
import { createCategory, findSimilar, moveToCategory, type SimilarTx } from '@/lib/categoryLearning'
import { identifyMerchant, pickCategoryId } from '@/lib/merchantIdentify'
import { issueId, shiftMonth, type ExcludedReason } from '@/lib/monthConsolidation'
import { suggestCategoryId } from '@/lib/rulesEngine'
import { supabase } from '@/lib/supabase'
import { paymentMethodOf, type CardInfo } from '@/lib/paymentMethod'
import { cn } from '@/lib/utils'
import { tileColors } from '@/pages/HomePage'
import type { Category, Rule, Transaction } from '@/types/database'

type Chip = 'all' | 'out' | 'in' | 'none' | 'dup'
type Form = { date: string; description: string; amount: string; kind: 'debit' | 'credit'; categoryId: string; account: string; count: CountMode }

const EXCLUDED_LABEL: Record<ExcludedReason, string> = {
  duplicada: 'repetida? — só conta se você confirmar',
  pagamento_fatura: 'pagamento de fatura — não conta',
  transferencia_interna: 'entre suas contas — não conta',
  investimento: 'aplicação — não conta',
  estorno: 'estornado — não conta',
  linha_invalida: 'não é lançamento (saldo/cabeçalho) — apague',
  casa: 'da casa — não conta no seu',
  valor_improvavel: 'valor improvável — confira',
  manual: 'você marcou: não conta',
  parcela_outro_mes: 'parcela de outro mês',
}

const norm = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

function dayLabel(iso: string, today: string): string {
  if (iso === today) return 'Hoje'
  const diff = (Date.parse(`${today}T12:00:00Z`) - Date.parse(`${iso}T12:00:00Z`)) / 86_400_000
  if (diff === 1) return 'Ontem'
  const s = format(parseISO(iso), "EEE, d MMM", { locale: ptBR })
  return s.charAt(0).toUpperCase() + s.slice(1)
}

export function ExtratoPage() {
  const { user } = useAuth()
  const [params, setParams] = useSearchParams()
  const periods = usePeriods()
  const today = periods.today
  const [month, setMonth] = useState(() => params.get('month') ?? periods.current)
  const [touched, setTouched] = useState(() => Boolean(params.get('month')))
  useEffect(() => {
    if (!touched) setMonth(periods.current)
  }, [periods.current, touched])
  const range = useMemo(() => periods.rangeOf(month), [periods, month])
  const [chip, setChip] = useState<Chip>(() => {
    const k = params.get('kind')
    if (params.get('filtro') === 'dup') return 'dup'
    return k === 'credit' ? 'in' : k === 'debit' ? 'out' : params.get('category') === 'none' ? 'none' : 'all'
  })
  const [methodKey, setMethodKey] = useState<string>('')
  const [cards, setCards] = useState<Map<string, CardInfo>>(new Map())
  const [q, setQ] = useState(() => {
    const c = params.get('category')
    return params.get('q') ?? (c && c !== 'none' ? c : '')
  })
  const [txs, setTxs] = useState<Transaction[]>([])
  const [categories, setCategories] = useState<Category[]>([])
  const [rules, setRules] = useState<Rule[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const [edit, setEdit] = useState<Form | null>(null)
  const [confirmDel, setConfirmDel] = useState(false)
  const [adding, setAdding] = useState(() => params.get('new') === '1')
  const [newForm, setNewForm] = useState<Form>({ date: today, description: '', amount: '', kind: 'debit', categoryId: '', account: '', count: 'auto' })
  const [learn, setLearn] = useState(true)
  const [busy, setBusy] = useState(false)

  const cons = useMonthData(month)
  const excludedById = useMemo(() => new Map(cons.result.excluded.map((e) => [e.tx.id, e])), [cons.result])

  const load = useCallback(async () => {
    if (!user || !periods.ready) return
    setLoading(true)
    // mês financeiro: do salário do fim do mês anterior até a véspera do próximo
    const from = range.start
    const to = addDaysIso(range.end, 1)
    const [t, c, r, cc] = await Promise.all([
      supabase.from('transactions').select('*').eq('user_id', user.id).gte('date', from).lt('date', to).order('date', { ascending: false }).order('created_at', { ascending: false }),
      supabase.from('categories').select('*').eq('user_id', user.id).order('sort_order'),
      supabase.from('rules').select('*').eq('user_id', user.id).eq('enabled', true),
      supabase.from('credit_cards').select('id, name, last4').eq('user_id', user.id),
    ])
    setCards(new Map(((cc.data ?? []) as CardInfo[]).map((c) => [c.id, c])))
    if (t.error) setError(t.error.message)
    setTxs((t.data ?? []) as Transaction[])
    setCategories((c.data ?? []) as Category[])
    setRules((r.data ?? []) as Rule[])
    setLoading(false)
  }, [user, periods.ready, range.start, range.end])

  const consReload = cons.reload
  const reloadAll = useCallback(() => {
    void load()
    void consReload()
  }, [load, consReload])

  useEffect(() => {
    void load()
  }, [load])

  // Open Finance salvou ou confirmou lançamentos sozinho
  useEffect(() => {
    const on = () => void load()
    window.addEventListener('finance:of-synced', on)
    return () => window.removeEventListener('finance:of-synced', on)
  }, [load])

  useEffect(() => {
    if (params.get('new') === '1') {
      params.delete('new')
      setParams(params, { replace: true })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const catName = useMemo(() => new Map(categories.map((c) => [c.id, c.name])), [categories])
  const methodOf = useCallback(
    (t: Transaction) => paymentMethodOf({ description: t.description_raw, account: t.account, cardId: t.credit_card_id }, cards),
    [cards],
  )
  const methodOptions = useMemo(() => {
    const m = new Map<string, { label: string; n: number }>()
    for (const t of txs) {
      const pm = methodOf(t)
      const cur = m.get(pm.key)
      m.set(pm.key, { label: pm.label.replace(/^Tarifas e juros · .*/, 'Tarifas e juros'), n: (cur?.n ?? 0) + 1 })
    }
    return [...m.entries()].sort((a, b) => b[1].n - a[1].n)
  }, [txs, methodOf])
  const merchantOf = useCallback((t: Transaction) => identifyMerchant(t.description_raw).name, [])

  // totais sem repetição: pagamento de fatura, transferências entre contas e duplicadas não contam
  const counts = (t: Transaction) => !excludedById.has(t.id)
  // aluguel da casa: só a sua parte conta (total pago − Pix dos moradores)
  const rentById = useMemo(() => new Map(cons.result.rentShares.map((r) => [r.txId, r])), [cons.result])
  // pagamento de fatura com só parte das compras importadas: conta a diferença
  const faturaById = useMemo(() => new Map(cons.result.faturaChecks.map((f) => [f.txId, f])), [cons.result])
  const forcedSet = useMemo(() => new Set(cons.result.forcedIds), [cons.result])
  const countedCents = (t: Transaction) => {
    if (forcedSet.has(t.id)) return t.amount_cents
    const r = rentById.get(t.id)
    if (r && r.shareCents > 0) return r.shareCents
    const f = faturaById.get(t.id)
    if (f && f.countedCents > 0) return f.countedCents
    return t.amount_cents
  }
  const consReady = !cons.loading && !cons.error
  const income = consReady
    ? cons.result.totals.incomeCents
    : txs.filter((t) => t.kind === 'credit').reduce((s, t) => s + t.amount_cents, 0)
  const expense = consReady
    ? cons.result.totals.expenseCents
    : txs.filter((t) => t.kind === 'debit').reduce((s, t) => s + t.amount_cents, 0)
  const uncategorized = txs.filter((t) => !t.category_id && t.kind === 'debit' && counts(t))

  const filtered = useMemo(() => {
    const nq = norm(q.trim())
    return txs.filter((t) => {
      if (chip === 'out' && t.kind !== 'debit') return false
      if (chip === 'in' && t.kind !== 'credit') return false
      if (chip === 'none' && (t.category_id || t.kind !== 'debit' || !counts(t))) return false
      if (chip === 'dup' && excludedById.get(t.id)?.reason !== 'duplicada') return false
      if (methodKey && methodOf(t).key !== methodKey) return false
      if (!nq) return true
      const hay = norm(`${merchantOf(t)} ${t.description_raw} ${catName.get(t.category_id ?? '') ?? ''} ${t.account ?? ''} ${methodOf(t).label} ${(t.amount_cents / 100).toFixed(2).replace('.', ',')}`)
      return hay.includes(nq)
    })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [txs, chip, q, catName, merchantOf, excludedById, methodKey, methodOf])

  const days = useMemo(() => {
    const m = new Map<string, Transaction[]>()
    for (const t of filtered) m.set(t.date, [...(m.get(t.date) ?? []), t])
    return [...m.entries()]
  }, [filtered])

  const suggestFor = (t: Transaction): string | null =>
    suggestCategoryId(t.description_raw, rules) ?? pickCategoryId(identifyMerchant(t.description_raw).categories, categories)

  const setCategory = async (t: Transaction, categoryId: string | null, withRule: boolean) => {
    const { error: e } = await supabase.from('transactions').update({ category_id: categoryId }).eq('id', t.id)
    if (e) {
      setError(e.message)
      return
    }
    setTxs((list) => list.map((x) => (x.id === t.id ? { ...x, category_id: categoryId } : x)))
    if (categoryId) void offerSimilar(t.description_raw, categoryId, t.id)
    if (categoryId && withRule && user) {
      const key = identifyMerchant(t.description_raw).ruleKey
      const n = await learnRules(user.id, [{ key, categoryId }])
      setNotice(n > 0 ? `Categoria salva. Aprendi: “${key}” → ${catName.get(categoryId)}.` : 'Categoria salva.')
      if (n > 0) {
        const { data } = await supabase.from('rules').select('*').eq('user_id', user.id).eq('enabled', true)
        setRules((data ?? []) as Rule[])
      }
    }
  }

  const openRow = (t: Transaction) => {
    if (openId === t.id) {
      setOpenId(null)
      return
    }
    setOpenId(t.id)
    setConfirmDel(false)
    setEdit({
      date: t.date,
      description: t.description_raw,
      amount: (t.amount_cents / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2 }),
      kind: t.kind,
      categoryId: t.category_id ?? '',
      account: t.account ?? '',
      count: countModeOf(user, t.id),
    })
  }

  const saveEdit = async (t: Transaction) => {
    if (!edit) return
    const cents = parseBRLToCents(edit.amount)
    if (!cents) {
      setError('Valor inválido.')
      return
    }
    setBusy(true)
    const changedDesc = edit.description !== t.description_raw
    const { error: e } = await supabase
      .from('transactions')
      .update({
        date: edit.date,
        amount_cents: cents,
        kind: edit.kind,
        description_raw: edit.description,
        ...(changedDesc ? { description_normalized: edit.description.toLowerCase() } : {}),
        category_id: edit.categoryId || null,
        account: edit.account || null,
      })
      .eq('id', t.id)
    setBusy(false)
    if (e) {
      setError(/duplicate|unique/i.test(e.message) ? 'Já existe um lançamento igual (mesma data, valor e descrição).' : e.message)
      return
    }
    if (edit.categoryId && edit.categoryId !== t.category_id && learn && user) {
      await learnRules(user.id, [{ key: identifyMerchant(edit.description).ruleKey, categoryId: edit.categoryId }])
    }
    if (edit.categoryId && edit.categoryId !== t.category_id) void offerSimilar(edit.description, edit.categoryId, t.id)
    if (user && edit.count !== countModeOf(user, t.id)) {
      try {
        await setCountMode(user, t.id, edit.count)
      } catch (err) {
        setError(`Não consegui salvar se conta ou não: ${(err as Error).message}`)
      }
    }
    setOpenId(null)
    setNotice('Lançamento atualizado.')
    reloadAll()
  }

  /** Da casa (república) × meu: marcação à mão, vale para sempre para este lançamento */
  const setHouse = async (t: Transaction, value: 'casa' | 'meu') => {
    if (!user) return
    try {
      await markHouseTx(user, t.id, value)
      setNotice(value === 'casa' ? `${merchantOf(t)}: marcado como da casa (sai dos seus totais).` : `${merchantOf(t)}: marcado como seu.`)
    } catch (e) {
      setError(`Não consegui salvar: ${(e as Error).message}`)
    }
  }

  /** "Não é repetida": passa a contar (mesma marcação do Mês consolidado). */
  const confirmNotDuplicate = (t: Transaction, keepId: string) => confirmCounts(t, issueId('duplicada', [keepId, t.id]))

  /** marca o alerta como resolvido pelo usuário: o lançamento passa a contar */
  const confirmCounts = (t: Transaction, alertId: string) => {
    if (!user) return
    const key = `finance:dismissed:${user.id}`
    try {
      const cur = new Set(JSON.parse(localStorage.getItem(key) ?? '[]') as string[])
      cur.add(alertId)
      localStorage.setItem(key, JSON.stringify([...cur]))
    } catch {
      setError('Não consegui guardar a confirmação neste navegador.')
      return
    }
    setOpenId(null)
    setNotice(`${merchantOf(t)} agora conta nos totais.`)
    void consReload()
  }

  const remove = async (t: Transaction) => {
    const { error: e } = await supabase.from('transactions').delete().eq('id', t.id)
    if (e) setError(e.message)
    else {
      setTxs((l) => l.filter((x) => x.id !== t.id))
      setOpenId(null)
      void consReload()
      setNotice('Lançamento apagado.')
    }
  }

  const addNew = async () => {
    if (!user) return
    const cents = parseBRLToCents(newForm.amount)
    if (!cents || !newForm.description.trim()) {
      setError('Preencha descrição e valor.')
      return
    }
    setBusy(true)
    setError(null)
    const desc = newForm.description.trim()
    const normStored = desc.toLowerCase()
    const logical = normalizeTransactionLogicalDescription(normStored, desc)
    const { data: same } = await supabase
      .from('transactions')
      .select('description_normalized, description_raw')
      .eq('user_id', user.id)
      .eq('date', newForm.date)
      .eq('amount_cents', cents)
      .eq('kind', newForm.kind)
    if (same?.some((r) => normalizeTransactionLogicalDescription(r.description_normalized, r.description_raw) === logical)) {
      setBusy(false)
      setError('Este lançamento já existe (mesma data, valor, tipo e descrição).')
      return
    }
    const [dedup_key] = await transactionDedupCandidates(user.id, newForm.date, cents, newForm.kind, desc, null)
    const autoCat = suggestCategoryId(desc, rules) ?? pickCategoryId(identifyMerchant(desc).categories, categories)
    const { error: e } = await supabase.from('transactions').insert({
      user_id: user.id,
      date: newForm.date,
      amount_cents: cents,
      description_raw: desc,
      description_normalized: normStored,
      kind: newForm.kind,
      category_id: newForm.categoryId || autoCat || null,
      account: newForm.account.trim() || null,
      dedup_key: dedup_key!,
    })
    setBusy(false)
    if (e) {
      setError(e.message)
      return
    }
    setNotice(`Adicionado: ${identifyMerchant(desc).name}.`)
    setAdding(false)
    setNewForm({ date: today, description: '', amount: '', kind: 'debit', categoryId: '', account: '', count: 'auto' })
    if (periods.periodOf(newForm.date) !== month) {
      setTouched(true)
      setMonth(periods.periodOf(newForm.date))
    }
    else reloadAll()
  }

  const dupCount = cons.result.excluded.filter((e) => e.reason === 'duplicada').length
  const pending = uncategorized[0]
  const pendingSuggestion = pending ? suggestFor(pending) : null

  const chips: { id: Chip; label: string }[] = [
    { id: 'all', label: 'Tudo' },
    { id: 'out', label: 'Saídas' },
    { id: 'in', label: 'Entradas' },
    { id: 'none', label: `Sem categoria${uncategorized.length ? ` · ${uncategorized.length}` : ''}` },
    ...(dupCount > 0 || chip === 'dup' ? [{ id: 'dup' as const, label: `Repetidas? · ${dupCount}` }] : []),
  ]

  const [newCat, setNewCat] = useState<{ name: string; parentId: string; apply: (id: string) => void } | null>(null)
  const createInline = async () => {
    if (!user || !newCat?.name.trim()) return
    try {
      const c = await createCategory(user.id, newCat.name, newCat.parentId || null)
      setCategories((list) => [...list, c])
      newCat.apply(c.id)
      setNewCat(null)
    } catch (e) {
      setError((e as Error).message)
    }
  }
  // mudou a categoria: oferece levar junto os outros gastos da mesma loja
  const [similarOffer, setSimilarOffer] = useState<{ categoryId: string; rows: SimilarTx[]; merchant: string } | null>(null)
  const offerSimilar = async (description: string, categoryId: string, excludeId: string) => {
    if (!user) return
    const rows = await findSimilar(user.id, { description, categoryId, excludeId }).catch(() => [])
    if (rows.length) setSimilarOffer({ categoryId, rows, merchant: identifyMerchant(description).name })
  }
  const applySimilar = async () => {
    if (!similarOffer) return
    const n = await moveToCategory(similarOffer.rows.map((r) => r.id), similarOffer.categoryId)
    setNotice(`${n} gasto(s) de ${similarOffer.merchant} movido(s) para ${catName.get(similarOffer.categoryId) ?? 'a categoria'}.`)
    setSimilarOffer(null)
    reloadAll()
  }

  const accountOptions = useMemo(
    () => [...new Set([...readAccounts(user).map((a) => a.name), ...txs.map((t) => t.account).filter((a): a is string => Boolean(a))])].sort((a, b) => a.localeCompare(b, 'pt-BR')),
    [user, txs],
  )
  const lbl = 'mb-1 block text-[11px] font-medium text-muted'
  const inp = 'h-11 w-full rounded-xl border border-border bg-background px-3'
  const catLabel = (c: Category) => {
    const parent = c.parent_id ? categories.find((p) => p.id === c.parent_id) : null
    return parent ? `${parent.name} › ${c.name}` : c.name
  }
  const formFields = (f: Form, set: (f: Form) => void, ex?: { reason: ExcludedReason; note: string } | null, showCount = false) => (
    <div className="space-y-2.5">
      <label className="block">
        <span className={lbl}>Descrição</span>
        <input value={f.description} onChange={(e) => set({ ...f, description: e.target.value })} placeholder="Ex.: Padaria Real" className={inp} />
      </label>
      <div className="grid grid-cols-2 gap-2.5">
        <label className="block">
          <span className={lbl}>Valor (R$)</span>
          <input inputMode="decimal" value={f.amount} onChange={(e) => set({ ...f, amount: e.target.value })} placeholder="0,00" className={cn(inp, 'text-right tabular-nums')} />
        </label>
        <label className="block">
          <span className={lbl}>Data</span>
          <input type="date" value={f.date} onChange={(e) => set({ ...f, date: e.target.value })} className={inp} />
        </label>
      </div>
      <div className="grid grid-cols-2 gap-2.5">
        <div>
          <span className={lbl}>Tipo</span>
          <div className="grid h-11 grid-cols-2 gap-1 rounded-xl bg-background p-1 text-sm" role="radiogroup" aria-label="Tipo">
            {(['debit', 'credit'] as const).map((k) => (
              <button key={k} type="button" role="radio" aria-checked={f.kind === k} onClick={() => set({ ...f, kind: k })} className={cn('rounded-lg font-semibold', f.kind === k ? 'bg-surface shadow-sm' : 'text-muted')}>
                {k === 'debit' ? 'Saída' : 'Entrada'}
              </button>
            ))}
          </div>
        </div>
        <label className="block">
          <span className={lbl}>Conta ou cartão</span>
          <input list="finance-accounts" value={f.account} onChange={(e) => set({ ...f, account: e.target.value })} placeholder="Ex.: Itaú, Cartão PicPay" className={inp} />
        </label>
      </div>
      <datalist id="finance-accounts">
        {accountOptions.map((a) => (
          <option key={a} value={a} />
        ))}
      </datalist>
      <label className="block">
        <span className={lbl}>Categoria</span>
        <select
          value={f.categoryId}
          onChange={(e) => {
            if (e.target.value === '__nova__') {
              setNewCat({ name: '', parentId: '', apply: (id) => set({ ...f, categoryId: id }) })
              return
            }
            set({ ...f, categoryId: e.target.value })
          }}
          className={inp}
        >
          <option value="">Categoria automática</option>
          <option value="__nova__">+ Nova categoria…</option>
          {[...categories].sort((x, y) => catLabel(x).localeCompare(catLabel(y), 'pt-BR')).map((c) => (
            <option key={c.id} value={c.id}>
              {catLabel(c)}
            </option>
          ))}
        </select>
      </label>
      {newCat ? (
        <div className="space-y-2 rounded-xl border border-dashed border-border p-2.5">
          <input
            autoFocus
            value={newCat.name}
            onChange={(e) => setNewCat({ ...newCat, name: e.target.value })}
            placeholder="Nome da nova categoria"
            className={inp}
          />
          <select value={newCat.parentId} onChange={(e) => setNewCat({ ...newCat, parentId: e.target.value })} className={inp}>
            <option value="">Categoria principal</option>
            {categories
              .filter((c) => !c.parent_id)
              .map((c) => (
                <option key={c.id} value={c.id}>
                  Subcategoria de {c.name}
                </option>
              ))}
          </select>
          <div className="flex gap-2">
            <Button type="button" size="sm" onClick={() => void createInline()}>
              Criar e usar
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setNewCat(null)}>
              Cancelar
            </Button>
          </div>
        </div>
      ) : null}
      {showCount ? (
      <div>
        <span className={lbl}>Nos totais do mês</span>
        <div className="grid grid-cols-3 gap-1 rounded-xl bg-background p-1 text-sm" role="radiogroup" aria-label="Nos totais do mês">
          {([
            ['auto', 'Automático'],
            ['conta', 'Conta'],
            ['nao_conta', 'Não conta'],
          ] as [CountMode, string][]).map(([k, l]) => (
            <button key={k} type="button" role="radio" aria-checked={f.count === k} onClick={() => set({ ...f, count: k })} className={cn('rounded-lg py-2 font-semibold', f.count === k ? 'bg-surface shadow-sm' : 'text-muted')}>
              {l}
            </button>
          ))}
        </div>
        <p className="mt-1 text-[11px] text-muted">
          {f.count === 'conta'
            ? 'Vai contar com o valor cheio, mesmo que o app ache que é fatura, transferência, aplicação, repetida ou da casa.'
            : f.count === 'nao_conta'
              ? 'Não entra nos seus totais (fica no extrato, riscado).'
              : ex && ex.reason !== 'manual'
                ? `Hoje o app não conta: ${ex.note}. Escolha “Conta” para contar mesmo assim.`
                : 'O app decide pelas regras (fatura, transferência, casa, repetida…).'}
        </p>
      </div>
      ) : null}
    </div>
  )

  return (
    <div className="space-y-3.5 pb-24">
      <header className="space-y-3.5">
        <div className="flex items-center justify-between">
          <h1 className="text-[30px] font-bold tracking-tight">Extrato</h1>
          <div className="flex gap-2">
            <Link to="/transactions/avancado" aria-label="Modo avançado (IA, exportar)" title="Modo avançado (IA, exportar)" className="flex size-11 items-center justify-center rounded-[14px] border border-border bg-surface">
              <SlidersHorizontal className="size-5" strokeWidth={1.8} />
            </Link>
            <button
              type="button"
              onClick={() => setAdding((a) => !a)}
              aria-expanded={adding}
              className="flex h-11 items-center gap-1.5 rounded-[14px] bg-primary px-3.5 text-sm font-semibold text-primary-fg"
            >
              {adding ? <X className="size-4" /> : <Plus className="size-4" />}
              {adding ? 'Fechar' : 'Lançar'}
            </button>
          </div>
        </div>
        <MonthSwitcher
          month={month}
          range={range}
          onChange={(d) => {
            setTouched(true)
            setMonth((m) => shiftMonth(m, d))
          }}
        />
        <label className="flex h-12 items-center gap-2.5 rounded-2xl border border-border bg-surface px-3.5 text-muted">
          <Search className="size-[18px]" strokeWidth={1.8} aria-hidden />
          <span className="sr-only">Buscar transação</span>
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar por descrição, valor ou categoria" className="flex-1 bg-transparent text-sm text-foreground outline-none" />
        </label>
        <div className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none] [&>*]:shrink-0">
          {chips.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => setChip(c.id)}
              className={cn(
                'min-h-9 rounded-full px-3.5 text-[13px]',
                chip === c.id ? 'bg-primary font-semibold text-primary-fg' : 'border border-border bg-surface font-medium',
              )}
            >
              {c.label}
            </button>
          ))}
          {methodOptions.length > 1 ? (
            <select
              aria-label="Forma de pagamento"
              value={methodKey}
              onChange={(e) => setMethodKey(e.target.value)}
              className={cn(
                'min-h-9 rounded-full px-3 text-[13px]',
                methodKey ? 'bg-primary font-semibold text-primary-fg' : 'border border-border bg-surface font-medium',
              )}
            >
              <option value="">Qualquer forma de pagamento</option>
              {methodOptions.map(([k, o]) => (
                <option key={k} value={k}>
                  {o.label} · {o.n}
                </option>
              ))}
            </select>
          ) : null}
        </div>
      </header>

      {error ? (
        <p className="flex items-start gap-2 rounded-2xl border border-danger/40 bg-danger/10 p-3 text-sm text-danger">
          <span className="flex-1">{error}</span>
          <button type="button" aria-label="Fechar" onClick={() => setError(null)}><X className="size-4" /></button>
        </p>
      ) : null}
      {notice ? (
        <p className="flex items-start gap-2 rounded-2xl bg-accent-muted p-3 text-sm" role="status">
          <span className="flex-1">{notice}</span>
          <button type="button" aria-label="Fechar" onClick={() => setNotice(null)}><X className="size-4" /></button>
        </p>
      ) : null}

      {similarOffer ? (
        <section className="space-y-2 rounded-2xl border border-border bg-surface p-3 text-sm" role="status">
          <p>
            Tem mais <b>{similarOffer.rows.length}</b> gasto(s) de <b>{similarOffer.merchant}</b> em outra categoria. Mover para{' '}
            <b>{catName.get(similarOffer.categoryId) ?? 'a nova categoria'}</b> também?
          </p>
          <div className="flex gap-2">
            <Button size="sm" onClick={() => void applySimilar()}>
              Mover {similarOffer.rows.length}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setSimilarOffer(null)}>
              Só este
            </Button>
          </div>
        </section>
      ) : null}

      {adding ? (
        <section className="space-y-3 rounded-3xl border border-border bg-surface p-[18px]">
          <h2 className="text-lg font-semibold">Novo lançamento</h2>
          {formFields(newForm, setNewForm)}
          <Button className="h-12 w-full text-base" onClick={() => void addNew()} disabled={busy}>
            {busy ? 'Salvando…' : 'Adicionar'}
          </Button>
        </section>
      ) : null}

      <div className="grid grid-cols-2 gap-2.5">
        <div className="space-y-0.5 rounded-[18px] border border-border bg-surface px-3.5 py-3">
          <p className="text-xs text-muted">Entradas</p>
          <p className="truncate text-[17px] font-semibold tabular-nums text-positive">+{formatBRLFromCents(income)}</p>
        </div>
        <div className="space-y-0.5 rounded-[18px] border border-border bg-surface px-3.5 py-3">
          <p className="text-xs text-muted">Saídas</p>
          <p className="truncate text-[17px] font-semibold tabular-nums">−{formatBRLFromCents(expense)}</p>
        </div>
      </div>

      {pending && chip !== 'in' ? (
        <section className="space-y-3 rounded-[22px] border border-[#f6d3bb] bg-[#fff4ec] p-4 text-[#7c2d12] dark:border-[#5a3622] dark:bg-[#2a1d15] dark:text-[#ffd9c2]">
          <div className="flex items-center gap-3">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-white/80 text-[#9a3412] dark:bg-black/20 dark:text-[#ffb38a]">
              <AlertCircle className="size-5" strokeWidth={1.8} />
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-semibold">{merchantOf(pending)}</p>
              <p className="truncate text-xs opacity-80">
                Sem categoria · −{formatBRLFromCents(pending.amount_cents)} · {dayLabel(pending.date, today)}
                {uncategorized.length > 1 ? ` · mais ${uncategorized.length - 1}` : ''}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {pendingSuggestion ? (
              <button type="button" onClick={() => void setCategory(pending, pendingSuggestion, learn)} className="min-h-9 rounded-full bg-ink px-3.5 text-[13px] font-semibold text-white">
                {catName.get(pendingSuggestion)}
              </button>
            ) : null}
            <select
              aria-label="Escolher categoria"
              value=""
              onChange={(e) => e.target.value && void setCategory(pending, e.target.value, learn)}
              className="min-h-9 rounded-full border border-[#f0c3a3] bg-white px-3 text-[13px] text-[#7c2d12] dark:border-[#5a3622] dark:bg-black/20 dark:text-[#ffd9c2]"
            >
              <option value="">{pendingSuggestion ? 'Outra…' : 'Escolher categoria…'}</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
            <label className="flex items-center gap-1.5 text-xs">
              <input type="checkbox" checked={learn} onChange={(e) => setLearn(e.target.checked)} className="size-4" />
              criar regra “{identifyMerchant(pending.description_raw).ruleKey ?? merchantOf(pending)}”
            </label>
          </div>
        </section>
      ) : null}

      {cons.result.plannedRent && (chip === 'all' || chip === 'out') && !q ? (
        <Link
          to="/casa"
          className="flex items-center gap-3 rounded-[22px] border border-dashed border-border bg-surface px-4 py-3"
        >
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium">Aluguel {cons.result.plannedRent.label} · previsto</span>
            <span className="block text-xs text-muted">
              {cons.result.plannedRent.manual ? "Valor que você digitou" : "Da planilha"}: aluguel {formatBRLFromCents(cons.result.plannedRent.aluguelCents)}. Já conta nas saídas; vira o pagamento real quando ele entrar no extrato.
            </span>
          </span>
          <span className="shrink-0 text-sm font-semibold tabular-nums">−{formatBRLFromCents(cons.result.plannedRent.cents)}</span>
        </Link>
      ) : null}
      {cons.result.installments.length && (chip === 'all' || chip === 'out') && !q ? (
        <section className="space-y-2 rounded-[22px] border border-dashed border-border bg-surface px-4 py-3">
          <div className="flex items-baseline justify-between gap-2">
            <h3 className="text-sm font-semibold">Parcelas deste mês · compras anteriores</h3>
            <span className="text-sm font-semibold tabular-nums">−{formatBRLFromCents(cons.result.installments.reduce((s, i) => s + i.cents, 0))}</span>
          </div>
          <ul className="space-y-1 text-xs">
            {cons.result.installments.map((i) => (
              <li key={i.id} className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate">
                  {i.date.slice(8, 10)}/{i.date.slice(5, 7)} · {i.description.replace(/\s*\(parcela.*$/i, '')}{' '}
                  <span className="text-muted">
                    · {i.n}/{i.of} · {i.account ?? 'cartão'}
                  </span>
                  {i.kind === 'prevista' ? (
                    <span className="ml-1 rounded-full bg-[#fff6dc] px-1.5 py-px text-[10px] font-semibold text-[#7a5300] dark:bg-[#2d2612] dark:text-[#f5c451]">prevista</span>
                  ) : null}
                </span>
                <span className="shrink-0 tabular-nums">−{formatBRLFromCents(i.cents)}</span>
              </li>
            ))}
          </ul>
          <p className="text-[11px] text-muted">
            Já contam nas saídas do mês. As previstas viram o lançamento do banco quando a parcela entrar na fatura.
          </p>
        </section>
      ) : null}
      {loading ? <ListSkeleton rows={6} /> : null}
      {!loading && days.length === 0 ? (
        <p className="rounded-3xl border border-dashed border-border p-6 text-center text-sm text-muted">
          {q || chip !== 'all' ? 'Nada encontrado com esse filtro.' : 'Nenhum lançamento neste mês.'}{' '}
          {!q && chip === 'all' ? <Link to="/import" className="font-semibold text-foreground underline">Importar</Link> : null}
        </p>
      ) : null}

      {days.map(([day, list]) => {
        const net = list.filter(counts).reduce((s, t) => s + (t.kind === 'credit' ? countedCents(t) : -countedCents(t)), 0)
        return (
          <section key={day} className="space-y-2">
            <div className="flex justify-between px-1.5 text-[13px] text-muted">
              <span className="font-semibold text-foreground">{dayLabel(day, today)}</span>
              <span className={cn(net > 0 && 'text-positive')}>
                {net > 0 ? '+' : '−'}
                {formatBRLFromCents(Math.abs(net))}
              </span>
            </div>
            <div className="rounded-[22px] border border-border bg-surface px-1.5 py-1">
              {list.map((t, i) => {
                const cat = catName.get(t.category_id ?? '') ?? null
                const open = openId === t.id
                const ex = excludedById.get(t.id)
                const rent = rentById.get(t.id)
                return (
                  <div key={t.id} className={cn(i > 0 && 'border-t border-[#eeefe9] dark:border-[#2b2e34]')}>
                    <button type="button" onClick={() => openRow(t)} aria-expanded={open} className="flex w-full items-center gap-3 px-2.5 py-2.5 text-left">
                      <span className="flex size-10 shrink-0 items-center justify-center rounded-xl font-display text-[15px] font-bold" style={tileColors(cat)}>
                        {(cat ?? merchantOf(t)).charAt(0).toUpperCase()}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{merchantOf(t)}</span>
                        <span className={cn('block truncate text-xs', cat || ex ? 'text-muted' : 'text-warning')}>
                          {t.description_raw.endsWith(PENDING_TAG) ? (
                            <span className="mr-1 rounded-full bg-[#fff6dc] px-1.5 py-px text-[10px] font-semibold text-[#7a5300] dark:bg-[#2d2612] dark:text-[#f5c451]">
                              pendente
                            </span>
                          ) : null}
                          {forcedSet.has(t.id)
                            ? `${cat ?? 'Sem categoria'} · você marcou: conta`
                            : faturaById.get(t.id) && faturaById.get(t.id)!.countedCents > 0
                            ? faturaById.get(t.id)!.detailedCents > 0
                              ? `Fatura · ${formatBRLFromCents(faturaById.get(t.id)!.countedCents)} sem detalhe de ${formatBRLFromCents(t.amount_cents)}`
                              : `Fatura do ${faturaById.get(t.id)!.issuer} · conta inteira (compras não importadas)`
                            : rent
                            ? rent.shareCents > 0
                              ? `Sua parte do aluguel · de ${formatBRLFromCents(rent.paidCents)}`
                              : 'Aluguel da casa · moradores pagaram tudo'
                            : ex
                              ? EXCLUDED_LABEL[ex.reason]
                              : (cat ?? 'Sem categoria')}
                          {(() => {
                            const pm = methodOf(t)
                            return pm.group === 'credito' || pm.label.includes('Cartão')
                              ? ` · ${pm.label}`
                              : ` · ${pm.label}${t.account ? ` · ${t.account}` : ''}`
                          })()}
                        </span>
                      </span>
                      <span
                        className={cn(
                          'shrink-0 text-sm font-semibold tabular-nums',
                          t.kind === 'credit' && !ex && 'text-positive',
                          ex && 'text-muted line-through',
                        )}
                      >
                        {t.kind === 'credit' ? '+' : '−'}
                        {formatBRLFromCents(countedCents(t))}
                      </span>
                    </button>
                    {open && edit ? (
                      <div className="space-y-3 px-2.5 pb-3">
                        <p className="truncate font-mono text-[11px] text-muted">{t.description_raw}</p>
                        {ex ? <p className="text-xs text-muted">{ex.note}</p> : null}
                        {rent ? (
                          <div className="space-y-1 rounded-xl bg-background p-2.5 text-xs">
                            <p className="font-semibold">
                              {rent.sheet
                                ? `Pago ${formatBRLFromCents(rent.paidCents)} à imobiliária · seu aluguel pela planilha ${rent.sheet.label}: ${formatBRLFromCents(rent.shareCents)}`
                                : `Pago ${formatBRLFromCents(rent.paidCents)} · seu aluguel vem da planilha ${rent.sheetTab}, que ainda não foi lida`}
                            </p>
                            {rent.from.length ? (
                              <ul className="text-muted">
                                {rent.from.map((f) => (
                                  <li key={f.txId}>
                                    {f.who.split(' ')[0]} · {formatBRLFromCents(f.cents)} · {f.date.slice(8)}/{f.date.slice(5, 7)}
                                  </li>
                                ))}
                              </ul>
                            ) : (
                              <p className="text-muted">Não achei Pix de moradores perto da data do aluguel.</p>
                            )}
                            {rent.shareCents < 0 ? (
                              <p className="text-muted">Sobrou {formatBRLFromCents(-rent.shareCents)} com a casa (fica no saldo da casa).</p>
                            ) : null}
                          </div>
                        ) : null}
                        <div className="flex flex-wrap items-center gap-2 rounded-xl bg-background p-2.5 text-sm">
                          <span className="text-xs text-muted">Este lançamento é</span>
                          <Button
                            size="sm"
                            variant={ex?.reason === 'casa' ? 'default' : 'secondary'}
                            onClick={() => void setHouse(t, 'casa')}
                            aria-pressed={ex?.reason === 'casa'}
                          >
                            da casa
                          </Button>
                          <Button
                            size="sm"
                            variant={ex?.reason !== 'casa' ? 'default' : 'secondary'}
                            onClick={() => void setHouse(t, 'meu')}
                            aria-pressed={ex?.reason !== 'casa'}
                          >
                            meu
                          </Button>
                        </div>
                        {ex?.reason === 'valor_improvavel' ? (
                          <div className="flex flex-wrap gap-2 rounded-xl bg-background p-2.5">
                            <p className="w-full text-xs text-muted">Corrija o valor acima e salve, ou confirme que está certo.</p>
                            <Button size="sm" variant="secondary" onClick={() => confirmCounts(t, issueId('valor_improvavel', [t.id]))}>
                              O valor está certo — contar
                            </Button>
                          </div>
                        ) : null}
                        {ex?.reason === 'duplicada' && ex.relatedId ? (
                          <div className="flex flex-wrap gap-2 rounded-xl bg-background p-2.5">
                            <Button size="sm" variant="secondary" onClick={() => confirmNotDuplicate(t, ex.relatedId!)}>
                              Não é repetida — contar
                            </Button>
                            <Button size="sm" variant="ghost" className="text-danger" onClick={() => void remove(t)}>
                              <Trash2 className="size-4" /> É repetida — apagar
                            </Button>
                          </div>
                        ) : null}
                        {formFields(edit, setEdit, ex, true)}
                        <div className="flex flex-wrap gap-2">
                          <Button size="sm" onClick={() => void saveEdit(t)} disabled={busy}>
                            Salvar
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => setOpenId(null)}>
                            Cancelar
                          </Button>
                          {confirmDel ? (
                            <Button size="sm" variant="danger" className="ml-auto" onClick={() => void remove(t)}>
                              Confirmar exclusão
                            </Button>
                          ) : (
                            <Button size="sm" variant="ghost" className="ml-auto text-danger" onClick={() => setConfirmDel(true)}>
                              <Trash2 className="size-4" /> Apagar
                            </Button>
                          )}
                        </div>
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          </section>
        )
      })}
    </div>
  )
}
