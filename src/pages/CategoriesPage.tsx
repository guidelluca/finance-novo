import { ChevronDown, Plus, Sparkles, Tag, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { useAuth } from '@/contexts/AuthContext'
import { createCategory, findSimilar, keywordsOf, learnedOf, moveToCategory, parseKeywords, setKeywords, type SimilarTx } from '@/lib/categoryLearning'
import { formatBRLFromCents } from '@/lib/currency'
import { supabase } from '@/lib/supabase'
import { cn } from '@/lib/utils'
import type { Category, Rule } from '@/types/database'

const inp = 'h-11 w-full rounded-xl border border-border bg-background px-3 text-sm'
const lbl = 'mb-1 block text-[11px] font-medium text-muted'

/** Categorias: criar (com palavras que identificam os gastos), ver o que o app aprendeu e mover gastos parecidos. */
export function CategoriesPage() {
  const { user } = useAuth()
  const [list, setList] = useState<Category[]>([])
  const [rules, setRules] = useState<Rule[]>([])
  const [counts, setCounts] = useState<Map<string, number>>(new Map())
  const [name, setName] = useState('')
  const [parentId, setParentId] = useState('')
  const [kw, setKw] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const [rename, setRename] = useState<{ id: string; name: string } | null>(null)
  const [kwEdit, setKwEdit] = useState<{ id: string; text: string } | null>(null)
  const [similar, setSimilar] = useState<{ categoryId: string; rows: SimilarTx[] } | null>(null)

  const load = useCallback(async () => {
    if (!user) return
    const since = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10)
    const [{ data: c }, { data: r }, { data: t }] = await Promise.all([
      supabase.from('categories').select('*').eq('user_id', user.id).order('sort_order').order('name'),
      supabase.from('rules').select('*').eq('user_id', user.id),
      supabase.from('transactions').select('category_id').eq('user_id', user.id).gte('date', since).limit(5000),
    ])
    setList((c ?? []) as Category[])
    setRules((r ?? []) as Rule[])
    const m = new Map<string, number>()
    for (const x of (t ?? []) as { category_id: string | null }[]) if (x.category_id) m.set(x.category_id, (m.get(x.category_id) ?? 0) + 1)
    setCounts(m)
  }, [user])

  useEffect(() => {
    void load()
  }, [load])

  const roots = useMemo(() => list.filter((c) => !c.parent_id).sort((a, b) => a.name.localeCompare(b.name, 'pt-BR')), [list])
  const childrenOf = (id: string) => list.filter((c) => c.parent_id === id).sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'))

  const offerSimilar = async (categoryId: string, keywords: string[]) => {
    if (!user || !keywords.length) return
    const rows = await findSimilar(user.id, { keywords, categoryId })
    if (rows.length) setSimilar({ categoryId, rows })
  }

  const add = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!user || !name.trim()) return
    setBusy(true)
    setError(null)
    try {
      const words = parseKeywords(kw)
      const c = await createCategory(user.id, name, parentId || null, words)
      setNotice(words.length ? `“${c.name}” criada. Gastos com ${words.map((w) => `“${w}”`).join(', ')} vão cair nela sozinhos.` : `“${c.name}” criada.`)
      setName('')
      setParentId('')
      setKw('')
      await load()
      await offerSimilar(c.id, words)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const saveKeywords = async (categoryId: string, text: string) => {
    if (!user) return
    try {
      const words = parseKeywords(text)
      await setKeywords(user.id, categoryId, words)
      setKwEdit(null)
      await load()
      await offerSimilar(categoryId, words)
    } catch (err) {
      setError((err as Error).message)
    }
  }

  const removeRule = async (id: string) => {
    await supabase.from('rules').delete().eq('id', id)
    await load()
  }

  const saveRename = async () => {
    if (!rename?.name.trim()) return
    await supabase.from('categories').update({ name: rename.name.trim() }).eq('id', rename.id)
    setRename(null)
    await load()
  }

  const remove = async (c: Category) => {
    if (!window.confirm(`Excluir “${c.name}”? Os gastos dela ficam sem categoria.`)) return
    await supabase.from('categories').delete().eq('id', c.id)
    await load()
  }

  const applySimilar = async () => {
    if (!similar) return
    const n = await moveToCategory(similar.rows.map((r) => r.id), similar.categoryId)
    setNotice(`${n} gasto(s) movido(s) para “${list.find((c) => c.id === similar.categoryId)?.name}”.`)
    setSimilar(null)
    await load()
  }

  const row = (c: Category, child = false) => {
    const kws = keywordsOf(rules, c.id)
    const learned = learnedOf(rules, c.id)
    const isOpen = open === c.id
    return (
      <li key={c.id} className={cn('rounded-2xl bg-background', child && 'ml-5')}>
        <button type="button" className="flex w-full items-center gap-2 p-3 text-left" onClick={() => setOpen(isOpen ? null : c.id)} aria-expanded={isOpen}>
          <Tag className="size-4 shrink-0 text-muted" />
          <span className="min-w-0 flex-1 truncate text-sm font-semibold">{c.name}</span>
          {kws.length + learned.length ? (
            <span className="shrink-0 rounded-full bg-surface px-2 py-0.5 text-[11px] text-muted">{kws.length + learned.length} regra(s)</span>
          ) : null}
          <span className="shrink-0 text-[11px] text-muted">{counts.get(c.id) ?? 0} em 90 dias</span>
          <ChevronDown className={cn('size-4 shrink-0 text-muted transition-transform', isOpen && 'rotate-180')} />
        </button>
        {isOpen ? (
          <div className="space-y-3 px-3 pb-3 text-sm">
            <div>
              <p className={lbl}>Palavras que identificam gastos desta categoria</p>
              {kwEdit?.id === c.id ? (
                <form
                  className="flex gap-2"
                  onSubmit={(e) => {
                    e.preventDefault()
                    void saveKeywords(c.id, kwEdit.text)
                  }}
                >
                  <input autoFocus value={kwEdit.text} onChange={(e) => setKwEdit({ id: c.id, text: e.target.value })} placeholder="Ex.: smartfit, gympass, academia" className={inp} />
                  <Button size="sm" type="submit" className="h-11">
                    Salvar
                  </Button>
                </form>
              ) : (
                <div className="flex flex-wrap items-center gap-1.5">
                  {kws.map((k) => (
                    <span key={k} className="rounded-full bg-accent-muted px-2.5 py-1 text-xs font-semibold">
                      {k}
                    </span>
                  ))}
                  <button type="button" className="rounded-full border border-dashed border-border px-2.5 py-1 text-xs font-semibold" onClick={() => setKwEdit({ id: c.id, text: kws.join(', ') })}>
                    {kws.length ? 'editar palavras' : '+ adicionar palavras'}
                  </button>
                </div>
              )}
            </div>
            {learned.length ? (
              <div>
                <p className={lbl}>Aprendido com as suas correções</p>
                <div className="flex flex-wrap gap-1.5">
                  {learned.map((r) => (
                    <span key={r.id} className="inline-flex items-center gap-1 rounded-full bg-surface px-2.5 py-1 text-xs">
                      {r.pattern}
                      <button type="button" aria-label={`Esquecer “${r.pattern}”`} onClick={() => void removeRule(r.id)} className="text-muted hover:text-danger">
                        <X className="size-3" />
                      </button>
                    </span>
                  ))}
                </div>
              </div>
            ) : null}
            <div className="flex flex-wrap gap-2 border-t border-border pt-3">
              {rename?.id === c.id ? (
                <form
                  className="flex w-full gap-2"
                  onSubmit={(e) => {
                    e.preventDefault()
                    void saveRename()
                  }}
                >
                  <input autoFocus value={rename.name} onChange={(e) => setRename({ id: c.id, name: e.target.value })} className={inp} />
                  <Button size="sm" type="submit" className="h-11">
                    Salvar
                  </Button>
                </form>
              ) : (
                <>
                  <Button size="sm" variant="secondary" onClick={() => setRename({ id: c.id, name: c.name })}>
                    Renomear
                  </Button>
                  {kws.length ? (
                    <Button size="sm" variant="secondary" onClick={() => void offerSimilar(c.id, kws).then(() => undefined)}>
                      Procurar gastos antigos
                    </Button>
                  ) : null}
                  <Button size="sm" variant="ghost" onClick={() => void remove(c)}>
                    Excluir
                  </Button>
                </>
              )}
            </div>
          </div>
        ) : null}
      </li>
    )
  }

  return (
    <div className="space-y-4 pb-24">
      <header>
        <h1 className="text-[30px] font-bold tracking-tight">Categorias</h1>
        <p className="text-sm text-muted">Crie as suas, diga quais palavras identificam cada uma e o app passa a classificar sozinho.</p>
      </header>

      {notice ? <p className="rounded-2xl bg-accent-muted p-3 text-sm">{notice}</p> : null}
      {error ? <p className="rounded-2xl border border-danger/40 bg-danger/10 p-3 text-sm text-danger">{error}</p> : null}

      {similar ? (
        <section className="space-y-2 rounded-3xl border border-border bg-surface p-4">
          <p className="flex items-center gap-1.5 text-sm font-semibold">
            <Sparkles className="size-4" /> Achei {similar.rows.length} gasto(s) antigo(s) que combinam
          </p>
          <ul className="max-h-48 space-y-0.5 overflow-y-auto text-xs">
            {similar.rows.slice(0, 50).map((r) => (
              <li key={r.id} className="flex justify-between gap-2">
                <span className="truncate">
                  {r.date.slice(8, 10)}/{r.date.slice(5, 7)} · {r.description_raw}
                </span>
                <span className="shrink-0 tabular-nums">{formatBRLFromCents(r.amount_cents)}</span>
              </li>
            ))}
          </ul>
          <div className="flex gap-2">
            <Button size="sm" onClick={() => void applySimilar()}>
              Mover todos para “{list.find((c) => c.id === similar.categoryId)?.name}”
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setSimilar(null)}>
              Agora não
            </Button>
          </div>
        </section>
      ) : null}

      <section className="space-y-3 rounded-3xl border border-border bg-surface p-4">
        <h2 className="flex items-center gap-1.5 text-sm font-semibold">
          <Plus className="size-4" /> Nova categoria
        </h2>
        <form onSubmit={add} className="space-y-3">
          <label className="block">
            <span className={lbl}>Nome</span>
            <input value={name} onChange={(e) => setName(e.target.value)} required placeholder="Ex.: Academia, Presentes, Faculdade" className={inp} />
          </label>
          <label className="block">
            <span className={lbl}>Dentro de (opcional)</span>
            <select value={parentId} onChange={(e) => setParentId(e.target.value)} className={inp}>
              <option value="">Categoria principal</option>
              {roots.map((c) => (
                <option key={c.id} value={c.id}>
                  Subcategoria de {c.name}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className={lbl}>Palavras que aparecem no extrato (separe por vírgula)</span>
            <input value={kw} onChange={(e) => setKw(e.target.value)} placeholder="Ex.: smartfit, gympass, totalpass" className={inp} />
            <span className="mt-1 block text-[11px] text-muted">
              Opcional. Toda compra com essas palavras cai aqui, inclusive as que vierem do Open Finance. Você também ensina ao mudar a categoria de um
              gasto no Extrato.
            </span>
          </label>
          <Button type="submit" disabled={busy}>
            {busy ? 'Criando…' : 'Criar categoria'}
          </Button>
        </form>
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-semibold">Suas categorias</h2>
        <ul className="space-y-1.5">
          {roots.flatMap((r) => [row(r), ...childrenOf(r.id).map((c) => row(c, true))])}
        </ul>
        {!list.length ? <p className="text-sm text-muted">Nenhuma categoria ainda.</p> : null}
      </section>
    </div>
  )
}
