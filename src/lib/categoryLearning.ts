import { merchantKey } from '@/lib/categorize'
import { supabase } from '@/lib/supabase'
import type { Category, Rule } from '@/types/database'

/** Palavras-chave que você escreveu na categoria: valem mais que qualquer outra regra ou loja conhecida. */
export const KEYWORD_PRIORITY = 200

const clean = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()

export function parseKeywords(text: string): string[] {
  return [...new Set(text.split(/[,;\n]/).map(clean).filter((k) => k.length >= 3))]
}

/** Cria a categoria (e as palavras-chave que identificam os gastos dela). */
export async function createCategory(userId: string, name: string, parentId: string | null, keywords: string[] = []): Promise<Category> {
  const { data: list } = await supabase.from('categories').select('sort_order').eq('user_id', userId)
  const nextOrder = Math.max(-1, ...((list ?? []) as { sort_order: number }[]).map((c) => c.sort_order)) + 1
  const { data, error } = await supabase
    .from('categories')
    .insert({ user_id: userId, name: name.trim(), parent_id: parentId || null, sort_order: nextOrder })
    .select('*')
    .single()
  if (error || !data) throw error ?? new Error('Não consegui criar a categoria.')
  if (keywords.length) await setKeywords(userId, data.id, keywords)
  return data as Category
}

/** Palavras-chave da categoria (substitui as que existiam). */
export async function setKeywords(userId: string, categoryId: string, keywords: string[]): Promise<void> {
  await supabase.from('rules').delete().eq('user_id', userId).eq('category_id', categoryId).eq('priority', KEYWORD_PRIORITY)
  if (!keywords.length) return
  // a mesma palavra não pode apontar para duas categorias: a nova ganha
  await supabase.from('rules').delete().eq('user_id', userId).in('pattern', keywords)
  const { error } = await supabase
    .from('rules')
    .insert(keywords.map((pattern) => ({ user_id: userId, match_type: 'contains' as const, pattern, category_id: categoryId, priority: KEYWORD_PRIORITY, enabled: true })))
  if (error) throw error
}

export function keywordsOf(rules: Rule[], categoryId: string): string[] {
  return rules.filter((r) => r.category_id === categoryId && r.priority >= KEYWORD_PRIORITY).map((r) => r.pattern)
}
export function learnedOf(rules: Rule[], categoryId: string): Rule[] {
  return rules.filter((r) => r.category_id === categoryId && r.priority < KEYWORD_PRIORITY && r.priority >= 150)
}

export type SimilarTx = { id: string; date: string; description_raw: string; amount_cents: number; category_id: string | null }

/**
 * Lançamentos da mesma loja (últimos 12 meses) que estão em outra categoria,
 * ou que contêm alguma das palavras-chave — para mover todos de uma vez.
 */
export async function findSimilar(userId: string, opts: { description?: string; keywords?: string[]; categoryId: string; excludeId?: string }): Promise<SimilarTx[]> {
  const since = new Date(Date.now() - 365 * 86_400_000).toISOString().slice(0, 10)
  const key = opts.description ? merchantKey(opts.description) : null
  const words = opts.keywords ?? []
  if (!key && !words.length) return []
  const out: SimilarTx[] = []
  for (let i = 0; i < 20000; i += 1000) {
    const { data, error } = await supabase
      .from('transactions')
      .select('id, date, description_raw, amount_cents, category_id')
      .eq('user_id', userId)
      .eq('kind', 'debit')
      .gte('date', since)
      .order('date', { ascending: false })
      .range(i, i + 999)
    if (error || !data) break
    for (const t of data as SimilarTx[]) {
      if (t.id === opts.excludeId || t.category_id === opts.categoryId) continue
      const d = clean(t.description_raw)
      if ((key && merchantKey(t.description_raw) === key) || words.some((w) => d.includes(w))) out.push(t)
    }
    if (data.length < 1000) break
  }
  return out
}

export async function moveToCategory(ids: string[], categoryId: string): Promise<number> {
  let n = 0
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100)
    const { error } = await supabase.from('transactions').update({ category_id: categoryId }).in('id', chunk)
    if (!error) n += chunk.length
  }
  if (n) window.dispatchEvent(new CustomEvent('finance:recategorized'))
  return n
}
